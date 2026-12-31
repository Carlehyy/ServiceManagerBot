/**
 * Daemon 通道的业务编排：配对码、节点登记与工作区主机记录三者保持一致，
 * 并向注册表提供「打开 agent 连接」的唯一入口。管理接口只跟这里打交道，不直接碰接入层。
 */
import { needsSessionGuards, sessionPolicy } from "./presets.js"
import { DaemonHttpUpdates } from "./daemon-http-update.js"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { Duplex } from "node:stream"
import { daemonProxyClient, type DaemonProxy } from "./daemon-proxy.js"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { log } from "../../logger.js"
import type { DaemonListen } from "../../config/daemon.js"
import {
  DAEMON_MAX_FRAME_BYTES, DAEMON_CLOSE, DAEMON_RPC_ERROR, DAEMON_WS_PATH, type OpenBotRequest, type OpenBotResult, DAEMON_LIST_DIRS_PAGE, DAEMON_PAIRING_CODE_RE,
  type DaemonAgentConfigResult, type DaemonInspectResult, type DaemonInstallResult, type DaemonListDirsResult,
} from "./daemon-protocol.js"
import { DaemonHub, DaemonHubError, newerRelease, type DaemonUpgradeOutcome } from "./daemon-hub.js"
import { readDaemonExe, readDaemonRelease, type DaemonRelease } from "./daemon-release.js"
import { ACP_NODES_FILE, AcpNodeStore, AcpPairings, type AcpNodeRecord, type AcpPairing } from "./nodes.js"
import { AcpSecretStore, type KeyProtector } from "./secrets.js"
import { AcpConnection, AcpError, ACP_ERROR, type AcpSessionOptions } from "./stdio.js"
import type { AcpDaemonChannel, AcpRegistry, ManagedAgent } from "./registry.js"
import { commitWorkspace } from "./workspace-commit.js"
import { isAcpPresetId, parseWorkspace, WORKSPACE_VERSION, type AcpHost, type WorkspaceData } from "./workspace.js"

/**
 * 下面几句是给普通成员看的。开通接入、构建安装包、检查证书都是平台所在主机的部署事项，
 * 要找的是平台部署负责人；后台的「管理员」账号只管平台账号和用户反馈，改不了这些。
 */
const DISABLED = "平台尚未开通电脑接入，需由平台部署负责人配置 Daemon 接入并重启服务"
const NO_RELEASE = "平台缺少 Daemon 安装包，需由平台部署负责人先构建安装包"
const NO_HOST = "电脑不存在或无权访问"
const HOST_NAME_MAX = 40
/** 节点登记文件损坏时的固定说明：给出可执行的处置办法，不把解析异常原文交给页面。 */
const NODES_CORRUPT = "节点登记文件（acp-nodes.json）已损坏，Daemon 功能暂不可用。请从备份恢复该文件，或删除它后让各电脑重新配对"
/** 安装包下载：全局并发上限与按来源的频率上限，慢速客户端不能各占一份完整 Buffer。 */
const DOWNLOAD_MAX_ACTIVE = 8
const DOWNLOAD_RATE_MAX = 10
const DOWNLOAD_RATE_WINDOW_MS = 60_000
const DOWNLOAD_RATE_MAX_SOURCES = 512
const DOWNLOAD_BUSY = "正在下载 Daemon 安装包的请求过多，请稍后再试"
const DOWNLOAD_TOO_FREQUENT = "下载 Daemon 安装包过于频繁，请稍后再试"
export const DAEMON_DOWNLOAD_UNAVAILABLE = "Daemon 安装包不可用，请联系平台部署负责人"
/** 电脑的并发名额已满或本机负载过高。 */
export const ACP_HOST_BUSY = ACP_ERROR.HOST_BUSY
export const ACP_HOST_BUSY_MESSAGE = "这台电脑正忙，请稍后重试"
/** 环境检测与安装的超时：安装要下载 npm 包，给足时间。 */
export const DAEMON_INSPECT_TIMEOUT_MS = 60_000
export const DAEMON_INSTALL_TIMEOUT_MS = 600_000
/** 列目录的超时：比 Daemon 侧的 10 秒长，留出排队与回传的余量。 */
export const DAEMON_LIST_DIRS_TIMEOUT_MS = 15_000
/** 读 Agent 配置的超时：比 Daemon 侧的 15 秒长，留出排队与回传的余量。 */
export const DAEMON_AGENT_CONFIG_TIMEOUT_MS = 25_000

/** 管理接口可直接回给页面的错误：status 是 HTTP 状态码，error 是机器可读的原因码。 */
export class AcpDaemonError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 503, readonly code: string, message: string) {
    super(message)
  }
}

export interface AcpNodeView {
  load?: { running: number; queued: number }
  transport?: "websocket" | "http"
  state: "online" | "offline" | "revoked"
  lastSeenAt: number | null
  latestVersion?: string | null
  upgradeSupported?: boolean
  upgradeAvailable?: boolean
  daemonVersion: string | null
  computerName: string | null
  os: string | null
  update: { state: string; version: string; reason?: string; received?: number; total?: number } | null
  /** 该电脑最近一次升级的结果（以新连接上报的版本为准）；从未升级过为 null。 */
  upgrade: DaemonUpgradeOutcome | null
}

export interface AcpDaemonInfo {
  enabled: boolean
  pairingEnabled: boolean
  serverUrl: string | null
  release: { version: string; sha256: string; size: number } | null
  disabledReason: string | null
}

/** 未接线（隔离预览、测试）时回给页面的固定信息。 */
export const DAEMON_UNAVAILABLE_INFO: AcpDaemonInfo = {
  enabled: false, pairingEnabled: false, serverUrl: null, release: null, disabledReason: DISABLED,
}

/** 公开下载的准入结果：放行时带上字节与释放函数（响应结束后必须调用）。 */
export type DaemonDownloadAdmission =
  | { ok: true; bytes: Buffer; release: () => void }
  | { ok: false; status: 429 | 503; error: string }

export interface AcpPairingView {
  pairingCode: string
  expiresAt: number
  hostId: string
  installCommand: string
  posixCommand?: string
  serverUrl: string
  pin: string | null
  releaseVersion: string | null
}

export type DaemonCommitOutcome =
  | { ok: true; revision: string; hosts: AcpHost[] }
  | { ok: false; status: 400 | 404 | 409 | 500 | 503; code: string; message: string }

export interface AcpDaemonServiceOptions {
  registry: AcpRegistry
  /** null 表示本实例不启用 Daemon 接入（自测实例、迁移工具）。 */
  listen: DaemonListen | null
  /** 后台页面对外访问地址（协议 + 主机 + 端口），安装命令从这里下载安装包。 */
  downloadOrigin: string
  proxy?: DaemonProxy | null
  /** 接入监听的证书指纹与到期时间；明文回环监听没有证书。 */
  tls?: { fingerprint: string; notAfter: string } | null
  /** 接入监听启动失败等原因的说明：服务照常运行，只是 Daemon 功能不可用，页面如实显示。 */
  disabledReason?: string
  secrets: AcpSecretStore
  protector?: KeyProtector
  now?: () => Date
}

function hostName(value: unknown): string {
  if (typeof value !== "string") throw new AcpDaemonError(400, "invalid_host_name", "请填写电脑名称")
  const name = value.trim()
  if (name.length === 0 || name.length > HOST_NAME_MAX || /[\x00-\x1f\x7f]/.test(name)) {
    throw new AcpDaemonError(400, "invalid_host_name", `电脑名称不能为空，不能含控制字符，最长 ${HOST_NAME_MAX} 个字符`)
  }
  return name
}

/**
 * Windows 的 os.release() 在 Windows 10 与 11 上都是「10.0.<内部版本号>」，按内部版本号区分：
 * 22000 起是 Windows 11，10240 起不足 22000 是 Windows 10；其余取值认不出，返回 null。
 */
function windowsProductName(release: string): "Windows 10" | "Windows 11" | null {
  const build = /^10\.0\.(\d{1,6})$/.exec(release)?.[1]
  if (build === undefined) return null
  return Number(build) >= 22000 ? "Windows 11" : Number(build) >= 10240 ? "Windows 10" : null
}

/**
 * 节点上报的系统写成页面显示的一行。Windows 带上产品名并保留原始版本号，例如「Windows 11（10.0.22631）」；
 * 其它系统原样拼接，例如「linux 5.15.0-91-generic」。Windows Server 与桌面版共用内部版本号，这里不单独区分。
 */
export function osText(os: { name: string; release: string }): string {
  const product = os.name === "windows" ? windowsProductName(os.release) : null
  if (product !== null) return `${product}（${os.release}）`
  return `${os.name === "windows" ? "Windows" : os.name === "macos" ? "macOS" : "Linux"} ${os.release}`.trim()
}

// One FIFO per pairing. Two readers can share the head on V2. Once a
// writer reaches the head, later readers wait even if one slot is idle.
class WorkspaceQueue {
  private active = 0
  private writing = false
  private waiting: Array<{ read: boolean; start: () => void }> = []
  get size() { return this.waiting.length + this.active }

  run<T>(read: boolean, work: () => Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push({ read, start: () => {
        this.active++
        this.writing = !read
        void work().finally(() => {
          this.active--
          this.writing = false
          this.drain()
        }).then(resolve, reject)
      } })
      this.drain()
    })
  }

  private drain() {
    while (!this.writing && this.waiting.length && this.active < 2) {
      if (this.active && !this.waiting[0]!.read) return
      this.waiting.shift()!.start()
    }
  }
}

export class AcpDaemonService implements AcpDaemonChannel {
  readonly nodes: AcpNodeStore
  readonly pairings: AcpPairings
  /** null：本实例不监听，所有主机都按离线处理。 */
  readonly hub: DaemonHub | null
  private readonly listen: DaemonListen | null
  private readonly tls: { fingerprint: string; notAfter: string } | null
  private readonly now: () => Date
  /** 校验通过的安装包字节：键是发布身份（目录 + 哈希 + 大小），同键即同内容。 */
  private releaseCache: { key: string; bytes: Buffer } | null = null
  private activeDownloads = 0
  /** 公开下载按来源记最近一分钟的次数；超限清理窗口外来源，条数也有上限。 */
  private readonly downloads = new Map<string, number[]>()

  constructor(private readonly options: AcpDaemonServiceOptions) {
    this.listen = options.listen
    this.tls = options.tls ?? null
    this.now = options.now ?? (() => new Date())
    this.nodes = new AcpNodeStore(path.join(options.registry.configDir, ACP_NODES_FILE), { protector: options.protector, now: this.now })
    this.pairings = new AcpPairings({ now: () => this.now().getTime() })
    this.hub = options.listen === null ? null : new DaemonHub({
      journalFile: path.join(options.registry.configDir, "acp-commands.sqlite"),
      matchesOs: (hostId, os) => options.registry.workspace.read().hosts.some(host => host.id === hostId && host.os === os),
      pair: (code, os) => this.completePairing(code, os),
      nodes: {
        byId: nodeId => this.nodes.list().find(node => node.nodeId === nodeId) ?? null,
        byToken: token => this.nodes.byToken(token),
        signing: () => this.nodes.signing(),
      },
      automatic: hostId => {
        const workspace = options.registry.workspace.read()
        return workspace.status === "ready" && workspace.hosts.some(host => host.id === hostId && host.autoUpgrade !== false)
      },
      posixRelease: () => this.release(true),
      posixReleaseBytes: () => this.releaseBytes(true),
      release: () => this.release(),
      releaseBytes: () => this.releaseBytes(),
      onOffline: nodeId => this.nodes.touch(nodeId),
      onHello: (nodeId, hello) => {
        this.httpUpdates.clear(nodeId)
        this.nodes.observe(nodeId, {
          computerName: hello.computerName, daemonVersion: hello.daemonVersion, os: osText(hello.os),
        })
      },
    })
    // 工作区里已经没有的主机，节点登记一并清掉；工作区读不出来时不动，等管理员处理。
    const workspace = options.registry.workspace.read()
    if (workspace.status === "ready") this.pruneHosts(workspace.hosts.map(host => host.id))
    options.registry.daemon = this
  }

  /** 只在 UI 端口注册。浏览器和不经过指定 TLS 代理的请求不能进入节点协议。 */
  readonly proxyUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const client = daemonProxyClient(this.options.proxy, req)
    if (!this.hub || !client || req.url !== DAEMON_WS_PATH || req.headers.origin !== undefined ||
        req.headers.cookie !== undefined || !req.headers.authorization) {
      socket.destroy()
      return
    }
    this.hub.acceptUpgrade(req, socket, head, client)
  }

  downloadClient(req: IncomingMessage): string {
    return daemonProxyClient(this.options.proxy, req) ?? req.socket.remoteAddress ?? "-"
  }

  private get serverUrl(): string | null {
    if (!this.listen) return null
    return this.options.proxy ? "wss://" + this.options.proxy.host : this.listen.publicUrl
  }

  private get downloadOrigin(): string {
    return this.options.proxy?.origin ?? this.options.downloadOrigin
  }

  private get trustArgs(): string {
    if (this.options.proxy) return " --public-tls"
    return this.listen?.secure ? " --pin '" + this.tls!.fingerprint + "'" : ""
  }

  readonly httpUpdates = new DaemonHttpUpdates()

  updateHost(id: string) {
    const snapshot = this.options.registry.workspace.read()
    return snapshot.status === "ready" ? snapshot.hosts.find(h => h.id === id) : undefined
  }

  async httpPoll(req: IncomingMessage, res: ServerResponse, direct = false) {
    const remote = direct ? req.socket.remoteAddress : daemonProxyClient(this.options.proxy, req)
    res.setHeader("cache-control", "no-store")
    const size = Number(req.headers["content-length"])
    if (!remote || !this.hub || req.method !== "POST" || req.headers.origin !== undefined ||
        req.headers.cookie !== undefined || req.headers["transfer-encoding"] || req.headers["content-encoding"] ||
        req.headers["content-type"] !== "application/x-ndjson" || !Number.isSafeInteger(size) || size < 0 ||
        size > DAEMON_MAX_FRAME_BYTES || (req.headers["x-smbot-phase"] === "open" && size > 8192)) {
      res.writeHead(403).end()
      return
    }
    const timeout = setTimeout(() => req.destroy(), 15_000).unref()
    try {
      const chunks: Buffer[] = []
      let received = 0
      for await (const chunk of req) {
        received += chunk.length
        if (received > size) throw Error()
        chunks.push(chunk)
      }
      if (received !== size || res.destroyed) throw Error()
      this.hub.acceptPoll(req, res, remote, new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    } finally { clearTimeout(timeout) }
  }

  httpUpdate(req: IncomingMessage, res: ServerResponse, direct = false) {
    const remote = direct ? req.socket.remoteAddress : daemonProxyClient(this.options.proxy, req)
    if (!remote || req.method !== "POST" || req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) {
      res.writeHead(403).end()
      return
    }
    try { this.httpUpdates.respond(this, req, res, remote) }
    catch { if (!res.headersSent) res.writeHead(503); res.end() }
  }

  release(posix = false): DaemonRelease | null {
    return this.listen === null ? null : readDaemonRelease(this.listen.releaseDir, posix)
  }

  private posixBytes(): Buffer | null {
    if (!this.listen) return null
    try {
      const bytes = readFileSync(path.join(this.listen.releaseDir, "smbot-daemon.cjs"))
      return bytes.length ? bytes : null
    } catch { return null }
  }

  info(): AcpDaemonInfo {
    const release = this.release()
    const corrupt = this.nodes.corruptReason
    const available = release !== null || this.posixBytes() !== null
    const enabled = this.hub !== null && corrupt === null
    return {
      enabled,
      pairingEnabled: enabled && available,
      serverUrl: this.serverUrl,
      release: release === null ? null : { version: release.version, sha256: release.sha256, size: release.size },
      disabledReason: this.hub === null ? this.options.disabledReason ?? DISABLED
        : corrupt !== null ? NODES_CORRUPT
        : !available ? NO_RELEASE : null,
    }
  }

  /**
   * 接入监听使用的安装包字节；下载接口与升级分块共用。
   * 校验通过的字节按发布身份缓存，同一版本反复下载不再整包读盘；安装包被替换后 release 变化，缓存自动失效。
   */
  releaseBytes(posix = false): Buffer | null {
    const release = this.release(posix)
    if (release === null) return null
    const key = `${release.dir}|${release.sha256}|${release.size}`
    if (this.releaseCache?.key === key) return this.releaseCache.bytes
    const bytes = readDaemonExe(release, posix)
    if (bytes === null) return null
    this.releaseCache = { key, bytes }
    return bytes
  }

  /**
   * 公开下载的准入：同时下载数与来源频率都设上限，慢速客户端不会各占一份完整 Buffer。
   * 放行时调用方必须在响应结束后调用 release()。
   */
  beginDownload(remote: string, posix = false, verified = false): DaemonDownloadAdmission {
    const bytes = posix && !verified ? this.posixBytes() : this.releaseBytes(posix)
    if (bytes === null) return { ok: false, status: 503, error: DAEMON_DOWNLOAD_UNAVAILABLE }
    if (this.activeDownloads >= DOWNLOAD_MAX_ACTIVE) return { ok: false, status: 429, error: DOWNLOAD_BUSY }
    if (!this.takeDownload(remote)) return { ok: false, status: 429, error: DOWNLOAD_TOO_FREQUENT }
    this.activeDownloads += 1
    let released = false
    return {
      ok: true,
      bytes,
      release: () => {
        if (released) return
        released = true
        this.activeDownloads = Math.max(0, this.activeDownloads - 1)
      },
    }
  }

  /** 按来源记一次下载；窗口外的记录顺手清掉，来源数超限时淘汰最旧的来源（表不会无限增长）。 */
  private takeDownload(remote: string): boolean {
    const now = this.now().getTime()
    if (this.downloads.size >= DOWNLOAD_RATE_MAX_SOURCES) {
      for (const [key, hits] of this.downloads) {
        if (hits.every((at) => now - at >= DOWNLOAD_RATE_WINDOW_MS)) this.downloads.delete(key)
      }
      while (this.downloads.size >= DOWNLOAD_RATE_MAX_SOURCES) {
        const oldest = this.downloads.keys().next().value
        if (oldest === undefined) break
        this.downloads.delete(oldest)
      }
    }
    const recent = (this.downloads.get(remote) ?? []).filter((at) => now - at < DOWNLOAD_RATE_WINDOW_MS)
    if (recent.length >= DOWNLOAD_RATE_MAX) {
      this.downloads.set(remote, recent)
      return false
    }
    recent.push(now)
    this.downloads.set(remote, recent)
    return true
  }

  // ----- 配对 -----------------------------------------------------------------

  createPairing(ownerId: number, input: { name?: unknown; hostId?: unknown; assistantControl?: unknown }): AcpPairingView {
    if (this.hub === null || this.listen === null) throw new AcpDaemonError(503, "daemon_disabled", DISABLED)
    // 节点登记文件损坏时无法登记新节点：明确不可用，不生成一条注定配对失败的命令。
    if (this.nodes.corruptReason !== null) throw new AcpDaemonError(503, "daemon_disabled", NODES_CORRUPT)
    const release = this.release()
    const posix = this.posixBytes()
    if (release === null && !posix) throw new AcpDaemonError(503, "daemon_release_unavailable", NO_RELEASE)
    if (this.listen.secure && this.tls === null) throw new AcpDaemonError(503, "daemon_tls_unavailable", "接入证书不可用，需由平台部署负责人检查平台配置目录")
    let pairing: AcpPairing
    try {
      if (typeof input.hostId === "string") {
        pairing = this.pairings.create(ownerId, { hostId: input.hostId })
      } else {
        pairing = this.pairings.create(ownerId, { name: hostName(input.name) })
        if (input.assistantControl === true) pairing.assistantControl = true
      }
    } catch (error) {
      if (error instanceof AcpDaemonError) throw error
      throw new AcpDaemonError(429, "daemon_pairing_busy", error instanceof Error ? error.message : "待配对请求过多，请稍后再试")
    }
    const serverUrl = this.serverUrl!
    return {
      pairingCode: pairing.code, expiresAt: pairing.expiresAt, hostId: pairing.hostId,
      installCommand: release ? this.installCommand(pairing.code, release) : "",
      ...(posix ? { posixCommand: this.posixCommand(pairing.code, posix) } : {}),
      serverUrl, pin: !this.options.proxy && this.listen.secure ? this.tls?.fingerprint ?? null : null,
      releaseVersion: release?.version ?? null,
    }
  }

  private posixCommand(code: string, bytes: Buffer): string {
    const digest = createHash("sha256").update(bytes).digest("hex")
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
    const url = quote(this.downloadOrigin + "/api/daemon/download?platform=posix")
    const verify = 'const fs=require("node:fs");if(!process.getBuiltinModule?.("node:sqlite") || require("node:crypto").createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex")!==process.argv[2])process.exit(1)'
    return [
      '(umask 077', 'if [ "$(uname -s)" = Darwin ] && [ -x /Applications/ChatGPT.app/Contents/Resources/node ]; then export PATH="/Applications/ChatGPT.app/Contents/Resources:$PATH"; fi',
      'd="$HOME/ServiceManagerBot/daemon"', 'mkdir -p "$d"', 'f=$(mktemp "$d/download.XXXXXX")',
      'curl -fsS ' + url + ' -o "$f"', 'node -e ' + quote(verify) + ' "$f" ' + digest,
      'mv "$f" "$d/smbot-daemon.cjs"', 'node "$d/smbot-daemon.cjs" install --server ' + quote(this.serverUrl!) + " --pair " + quote(code) + this.trustArgs,
      'if [ "$(uname -s)" != Darwin ]; then exec node "$d/smbot-daemon.cjs" run; fi)',
    ].join(" && ")
  }

  /** 给目标机 PowerShell 粘贴执行的一条命令：下载安装包、核对哈希、配对并启动。 */
  private installCommand(code: string, release: DaemonRelease): string {
    const steps = [
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
      "$d=Join-Path $env:LOCALAPPDATA 'ServiceManagerBot\\daemon'; New-Item -ItemType Directory -Force $d | Out-Null",
      `$f=Join-Path $d 'smbot-daemon.exe'; Invoke-WebRequest -UseBasicParsing '${this.downloadOrigin}/api/daemon/download' -OutFile $f`,
      `if ((Get-FileHash $f -Algorithm SHA256).Hash -ne '${release.sha256.toUpperCase()}') { Remove-Item $f -Force; throw '安装包校验失败，请在平台重新生成安装命令' }`,
      `& $f install --server '${this.serverUrl}' --pair '${code}'${this.trustArgs}`,
    ]
    return steps.join("; ")
  }

  pairingStatus(code: string): { state: "pending" | "paired" | "expired" | "unknown"; hostId: string | null; expiresAt: number } {
    if (!DAEMON_PAIRING_CODE_RE.test(code)) return { state: "unknown", hostId: null, expiresAt: 0 }
    const pairing = this.pairings.get(code)
    if (pairing === null) return { state: "unknown", hostId: null, expiresAt: 0 }
    const state = pairing.state === "paired" ? "paired" : pairing.state === "pending" || pairing.state === "claimed" ? "pending" : "expired"
    return { state, hostId: pairing.hostId, expiresAt: pairing.expiresAt }
  }

  /** 接入层回调：Daemon 拿配对码来配对。占用配对码后一次完成工作区提交与节点登记，任何一步失败都返回 null。 */
  private completePairing(code: string, os: AcpHost["os"]): { nodeId: string; token: string; generation: number } | null {
    const pairing = this.pairings.claim(code)
    if (pairing === null) return null
    try {
      const current = this.options.registry.workspace.read()
      if (current.status === "invalid") throw new Error("工作区无效")
      let record: AcpNodeRecord
      let token: string
      if (pairing.name === null) {
        // 重新配对：主机必须仍在工作区且归属未变。
        const host = current.hosts.find(item => item.id === pairing.hostId)
        if (current.status !== "ready" || host === undefined || host.os !== os || host.ownerId !== pairing.ownerId) throw new Error("主机不存在或归属已变更")
        const existing = this.nodes.byHost(host.id)
        ;({ node: record, token } = existing === undefined ? this.nodes.create({ ownerId: host.ownerId, hostId: host.id }) : this.nodes.repair(existing))
      } else {
        if (current.hosts.some(host => host.id === pairing.hostId)) throw new Error("主机已存在")
        const base: WorkspaceData = current.status === "ready"
          ? { version: WORKSPACE_VERSION, hosts: current.hosts, profiles: current.profiles, ...(current.offlineAgentIds.length ? { offlineAgentIds: current.offlineAgentIds } : {}) }
          : { version: WORKSPACE_VERSION, hosts: [], profiles: [] }
        const next = parseWorkspace({
          ...base, hosts: [...base.hosts, { id: pairing.hostId, ownerId: pairing.ownerId, name: pairing.name, kind: "daemon", os }],
        })
        const result = commitWorkspace(this.options.registry.configDir, next, undefined, this.options.secrets)
        if (!result.ok) throw new Error(`工作区提交失败 ${result.error}`)
        ;({ node: record, token } = this.nodes.create({ ownerId: pairing.ownerId, hostId: pairing.hostId, assistantControl: pairing.assistantControl }))
      }
      this.pairings.finish(code)
      this.options.registry.catalog()
      return { nodeId: record.nodeId, token, generation: record.generation }
    } catch (error) {
      this.pairings.fail(code)
      log("daemon", `配对未完成: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  // ----- 主机管理 -------------------------------------------------------------

  nodeViews(hosts: readonly AcpHost[]): Record<string, AcpNodeView> {
    const views: Record<string, AcpNodeView> = {}
    const releases = new Map<boolean, string | null>()
    for (const host of hosts) {
      const record = this.nodes.byHost(host.id)
      if (record === undefined || record.revoked) {
        views[host.id] = { state: "revoked", lastSeenAt: record?.lastSeenAt ? Date.parse(record.lastSeenAt) || null : null, daemonVersion: null, computerName: null, os: null, update: null, upgrade: null }
        continue
      }
      const status = this.hub?.nodeStatus(record.nodeId)
      // 只有完成 hello 的连接才算在线：握手还没走完的连接不提供计算机名等事实。
      const online = status?.online === true
      const hello = online ? status?.hello ?? null : null
      const posix = host.os !== "windows"
      if (!releases.has(posix)) releases.set(posix, this.release(posix)?.version ?? null)
      const latestVersion = releases.get(posix) ?? null
      const fallback = online ? null : this.httpUpdates.view(record)
      views[host.id] = {
        ...(online ? { transport: status?.transport, load: status?.load } : {}),
        state: online ? "online" : "offline",
        // 在线时是这条连接最近一次有活动的时间（pong 与帧都会刷新）；离线后是登记里记下的最后在线时刻。
        lastSeenAt: online
          ? status?.lastSeenAt ?? null
          : record.lastSeenAt ? Date.parse(record.lastSeenAt) || null : null,
        // 离线后沿用最近一次 hello 上报的事实；从未上报过才是 null。
        latestVersion,
        upgradeAvailable: !!hello && !!latestVersion && newerRelease(latestVersion, hello.daemonVersion),
        upgradeSupported: host.os === "windows" || !!hello?.posixUpdate,
        daemonVersion: hello?.daemonVersion ?? record.daemonVersion ?? null,
        computerName: hello?.computerName ?? record.computerName ?? null,
        os: hello ? osText(hello.os) : record.os ?? null,
        update: fallback ? fallback.update : status?.update ?? null,
        upgrade: fallback ? fallback.upgrade : this.hub?.upgradeOutcome(record.nodeId) ?? null,
      }
    }
    return views
  }

  /** 撤销：令牌立即失效、连接断开；主机记录保留，可重新配对。 */
  revoke(hostId: string): void {
    const record = this.nodes.byHost(hostId)
    if (record === undefined) return
    this.nodes.revoke(record.nodeId)
    this.httpUpdates.clear(record.nodeId)
    this.hub?.disconnect(record.nodeId, DAEMON_CLOSE.UNAUTHORIZED, "revoked")
  }

  /** 工作区里已删除的主机：节点登记一并删除，连接断开。 */
  pruneHosts(keepHostIds: readonly string[]): void {
    const keep = new Set(keepHostIds)
    for (const nodeId of this.nodes.removeWhereHost(hostId => keep.has(hostId))) {
      this.httpUpdates.clear(nodeId)
      this.hub?.disconnect(nodeId, DAEMON_CLOSE.UNAUTHORIZED, "host removed")
    }
  }

  /** 每人至多一台默认主机：设置时清掉同一用户其它主机上的标记。 */
  setDefault(hostId: string, value: boolean, revision: string): DaemonCommitOutcome {
    return this.setPreference(hostId, value, revision, "default")
  }

  setPreference(hostId: string, value: boolean, revision: string, key: "default" | "autoUpgrade"): DaemonCommitOutcome {
    const { registry } = this.options
    const current = registry.workspace.read()
    if (current.status !== "ready") return { ok: false, status: 409, code: "acp_workspace_stale", message: "助手配置无效或仍是旧版本，请先运行助手工作区迁移" }
    if (current.revision !== revision) return { ok: false, status: 409, code: "acp_workspace_changed", message: "助手或主机配置已更新，请核对最新配置后重试" }
    const target = current.hosts.find(host => host.id === hostId)
    if (target === undefined) return { ok: false, status: 404, code: "acp_host_not_found", message: NO_HOST }
    const hosts = current.hosts.map((host): AcpHost => {
      if (key === "autoUpgrade") return host.id === hostId ? { ...host, autoUpgrade: value ? undefined : false } : host
      if (host.id === hostId) return value ? { ...host, default: true } : { ...host, default: undefined }
      return value && host.ownerId === target.ownerId ? { ...host, default: undefined } : host
    })
    let next: WorkspaceData
    try {
      next = parseWorkspace({ version: WORKSPACE_VERSION, hosts, profiles: current.profiles, ...(current.offlineAgentIds.length ? { offlineAgentIds: current.offlineAgentIds } : {}) })
    } catch (error) {
      return { ok: false, status: 400, code: "acp_workspace_invalid", message: error instanceof Error ? error.message : "助手配置无效" }
    }
    const result = commitWorkspace(registry.configDir, next, undefined, this.options.secrets)
    if (!result.ok) return { ok: false, status: result.status, code: result.error, message: "保存失败，未保存任何改动" }
    registry.catalog()
    return { ok: true, revision: registry.workspace.read().revision, hosts: next.hosts }
  }

  /** 让在线节点升级到平台当前的安装包版本；推送在后台进行。 */
  upgrade(hostId: string): void {
    if (this.nodes.corruptReason !== null) throw new AcpDaemonError(503, "daemon_disabled", NODES_CORRUPT)
    const record = this.nodes.byHost(hostId)
    if (record === undefined || record.revoked || this.hub === null) throw new AcpDaemonError(409, "daemon_host_offline", "这台电脑未连接，请确认 Daemon 正在运行")
    try {
      this.hub.startUpdate(record.nodeId)
    } catch (error) {
      const code = error instanceof DaemonHubError ? error.code : "daemon_upgrade_failed"
      const message = code === "daemon_offline" ? "这台电脑未连接，请确认 Daemon 正在运行"
        : code === "daemon_up_to_date" ? "这台电脑上的 Daemon 已是最新版本"
        : code === "daemon_release_unavailable" ? NO_RELEASE
        : code === "daemon_busy" ? "这台电脑正忙（有助手在运行或正在升级），请稍后再试"
        : "无法发起升级，请稍后重试"
      throw new AcpDaemonError(409, code, message)
    }
  }

  // ----- 环境检测与安装 ---------------------------------------------------------

  private nodeFor(hostId: string): AcpNodeRecord {
    const record = this.nodes.byHost(hostId)
    if (record === undefined || record.revoked || this.hub === null || !this.hub.isOnline(record.nodeId)) {
      throw new AcpDaemonError(409, "daemon_host_offline", "这台电脑未连接，请确认 Daemon 正在运行")
    }
    return record
  }

  telemetry(hostId: string) {
    const record = this.nodes.byHost(hostId)
    if (!record || record.revoked || !this.hub) return { state: "offline" as const, commands: [], gaps: 0 }
    return this.hub.overview(record.nodeId, record.generation)
  }

  async refreshTelemetry(hostId: string) {
    const { nodeId, generation } = this.nodeFor(hostId)
    try {
      await this.hub!.rpc(nodeId, "refreshTelemetry", {}, 8000)
    } catch (error) {
      const code = error instanceof DaemonHubError ? error.code : ""
      if (code === DAEMON_RPC_ERROR.BUSY || code === DAEMON_RPC_ERROR.HOST_BUSY)
        throw new AcpDaemonError(429, "daemon_busy", "电脑正忙或采样过于频繁，请稍后重试")
      if (code === DAEMON_RPC_ERROR.NOT_SUPPORTED)
        throw new AcpDaemonError(409, "daemon_not_supported", "请先升级电脑上的 Daemon")
      throw new AcpDaemonError(503, "daemon_failed", "未取得新的采样，请检查电脑连接后重试")
    }
    const current = this.nodeFor(hostId)
    if (nodeId !== current.nodeId || generation !== current.generation)
      throw new AcpDaemonError(409, "daemon_changed", "电脑已重新配对，请刷新后重试")
  }

  async openbot(hostId: string, params: OpenBotRequest): Promise<OpenBotResult> {
    const { nodeId, generation } = this.nodeFor(hostId)
    // 多会话只在平台尚未发帧时等待写入名额，绝不重发写请求。
    for (let attempt = 0; ; attempt++) {
      const current = this.nodeFor(hostId)
      if (current.nodeId !== nodeId || current.generation !== generation) throw new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE)
      try {
        return await this.hub!.rpc(nodeId, "openbot", params, 20_000)
      } catch (error) {
        if (!(error instanceof DaemonHubError) || error.code !== DAEMON_RPC_ERROR.BUSY || attempt >= 50) throw error
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  }

  async inspect(hostId: string): Promise<DaemonInspectResult> {
    const record = this.nodeFor(hostId)
    return this.hub!.rpc(record.nodeId, "inspect", {}, DAEMON_INSPECT_TIMEOUT_MS)
  }

  async install(hostId: string, preset: string): Promise<DaemonInstallResult> {
    if (!isAcpPresetId(preset)) throw new AcpDaemonError(400, "invalid_preset", "请选择受支持的 ACP 预设")
    const record = this.nodeFor(hostId)
    return this.hub!.rpc(record.nodeId, "install", { preset }, DAEMON_INSTALL_TIMEOUT_MS)
  }

  // Keep chunk order within a pairing. A replacement must never inherit its predecessor’s queue.
  private readonly workspaceQueues = new Map<string, WorkspaceQueue>()

  personalComputers(owner: number) {
    const current = this.options.registry.workspace.read()
    if (current.status !== "ready") return []
    return current.hosts.filter(h => h.ownerId === owner).map(h => {
      const node = this.nodes.byHost(h.id)
      const valid = node && !node.revoked && node.ownerId === owner
      const status = valid ? this.hub?.nodeStatus(node.nodeId) : undefined
      return { id: h.id, name: h.name, os: h.os, generation: valid ? node.generation : 0,
        ...(valid && node.generation === 1 && node.assistantControl ? { assistantControl: true as const } : {}),
        pairing: valid ? createHash("sha256").update(node.nodeId).digest("hex") : "",
        state: !valid ? "revoked" : !status?.online ? "offline" : status.hello?.computersV1 ? "online" : "upgrade" }
    })
  }

  async computer(owner: number, host: string, generation: number, request: import("./computer.js").ComputerRequest) {
    const node = this.nodeFor(host)
    const verify = () => {
      const current = this.nodeFor(host)
      if (node.nodeId !== current.nodeId || current.generation !== generation || current.ownerId !== owner ||
        !this.personalComputers(owner).some(h => h.id === host && h.state === "online" && h.generation === generation))
        throw new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE)
    }
    verify()
    const result = await this.hub!.rpc(node.nodeId, "computer", request, 20000)
    verify()
    return result
  }

  async workspace(hostId: string, params: import("./daemon-protocol.js").WorkspaceRequest, expectedGeneration?: number) {
    const { nodeId, generation, ownerId } = this.nodeFor(hostId)
    const verify = () => {
      const current = this.nodeFor(hostId)
      if (current.nodeId !== nodeId || current.ownerId !== ownerId || current.generation !== generation ||
          (expectedGeneration !== undefined && generation !== expectedGeneration))
        throw new DaemonHubError(DAEMON_RPC_ERROR.OFFLINE)
    }
    verify()
    const key = nodeId + ":" + generation
    const queue = this.workspaceQueues.get(key) ?? new WorkspaceQueue()
    if (queue.size >= 64) throw new DaemonHubError(DAEMON_RPC_ERROR.BUSY)
    const deadline = Date.now() + 20000
    const read = (params.action === "read" || params.action === "list") &&
      this.hub!.nodeStatus(nodeId).hello?.controlV2 === true
    this.workspaceQueues.set(key, queue)
    try {
      return await queue.run(read, async () => {
        verify()
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new DaemonHubError(DAEMON_RPC_ERROR.TIMEOUT)
        const result = await this.hub!.rpc(nodeId, "workspace", params, remaining)
        verify()
        return result
      })
    } finally {
      if (!queue.size && this.workspaceQueues.get(key) === queue) this.workspaceQueues.delete(key)
    }
  }

  /** 列出这台电脑上一个目录的下一级文件夹；页大小由平台固定，请求不能改。 */
  async listDirs(hostId: string, params: { path: string | null; offset: number }): Promise<DaemonListDirsResult> {
    const record = this.nodeFor(hostId)
    return this.hub!.rpc(
      record.nodeId, "listDirs",
      { path: params.path, offset: params.offset, limit: DAEMON_LIST_DIRS_PAGE },
      DAEMON_LIST_DIRS_TIMEOUT_MS,
    )
  }

  /**
   * 读取这台电脑上某个预设的用户级 MCP 与 Skill 配置。
   * 只传预设名：候选文件由 Daemon 按预设自己决定，平台无法指定要读哪个文件。
   */
  async agentConfig(hostId: string, preset: string): Promise<DaemonAgentConfigResult> {
    if (!isAcpPresetId(preset)) throw new AcpDaemonError(400, "invalid_preset", "请选择受支持的 ACP 预设")
    const record = this.nodeFor(hostId)
    return this.hub!.rpc(record.nodeId, "agentConfig", { preset }, DAEMON_AGENT_CONFIG_TIMEOUT_MS)
  }

  // ----- 注册表入口 -----------------------------------------------------------

  open(agent: ManagedAgent, options: AcpSessionOptions): AcpConnection | null {
    const record = this.nodes.byHost(agent.host.id)
    if (record === undefined || record.revoked) {
      // 登记文件损坏时无从判断历史配对：按离线处理，不冒充“已撤销”。
      if (this.nodes.corruptReason !== null) throw new AcpError(ACP_ERROR.HOST_OFFLINE)
      throw new AcpError(ACP_ERROR.HOST_REVOKED)
    }
    const hub = this.hub
    if (hub === null || !hub.isOnline(record.nodeId)) throw new AcpError(ACP_ERROR.HOST_OFFLINE)
    // 流数已满与离线区分开：路由层会回收同一台电脑上最旧的空闲会话后重试。
    const { hello, update } = hub.nodeStatus(record.nodeId)
    // 模型探测不能在升级协商后抢占空闲窗口。旧客户端可能无法在协议帧中标识探测。
    if (options.probe && (update?.state === "offering" || update?.state === "transferring" || update?.state === "applying"))
      throw new AcpError(ACP_HOST_BUSY)
    const probe = options.probe && (needsSessionGuards(agent.profile.preset) ||
      (agent.profile.preset === "codex" && (hello?.taskPriority || hello?.modelChanges)))
    if (hub.isFull(record.nodeId, !probe)) throw new AcpError(ACP_HOST_BUSY)
    if (probe && sessionPolicy(agent.profile.preset)?.probe === "temporary-storage" && !hub.nodeStatus(record.nodeId).hello?.sessionGuards)
      throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
    if (agent.profile.preset === "deepseek" && (options.model || probe) && !hub.nodeStatus(record.nodeId).hello?.isolatedSelection)
      throw new AcpError(ACP_ERROR.SELECTION_UNSUPPORTED)
    return new AcpConnection((sink) => {
      const transport = hub.openStream(record.nodeId, { preset: agent.profile.preset, cwd: options.sessionCwd, ...(probe ? { probe: true } : {}) }, sink)
      if (transport === null) throw new Error("stream unavailable")
      return transport
    }, {
      ...options, preset: agent.profile.preset,
      isolatedZcodeProbe: !!probe && hub.nodeStatus(record.nodeId).hello?.isolatedZcodeProbe === true,
    })
  }

  generation(hostId: string): number {
    return this.nodes.byHost(hostId)?.generation ?? 0
  }

  version(): number {
    return this.nodes.version
  }
}
