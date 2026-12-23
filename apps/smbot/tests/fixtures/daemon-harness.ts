/**
 * 测试用的 Daemon 接入环境：在 127.0.0.1 的空闲端口上启动真实接入监听（明文，仅自测口径），
 * 造一个假安装包，并把注册表、凭据存储与接入服务接在一起。全部落在调用方给的临时目录里，
 * 证书由 Node 原生签发，密钥保护用注入的明文保护器。
 */
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { startDaemonListener } from "../../src/agent/acp/daemon-listener.js"
import { DAEMON_EXE_NAME, DAEMON_RELEASE_FILE } from "../../src/agent/acp/daemon-release.js"
import type { AcpDaemonService } from "../../src/agent/acp/daemon-service.js"
import { loadDaemonTls, type DaemonTlsMaterial, type DaemonTlsOptions } from "../../src/agent/acp/daemon-tls.js"
import { AcpRegistry } from "../../src/agent/acp/registry.js"
import { AcpSecretStore, type KeyProtector } from "../../src/agent/acp/secrets.js"
import { commitWorkspace } from "../../src/agent/acp/workspace-commit.js"
import { parseWorkspace, type WorkspaceData } from "../../src/agent/acp/workspace.js"

/** 测试用的明文保护器：不调用 DPAPI，不产生任何受保护文件。 */
export const plainProtector: KeyProtector = { protect: (key) => key, unprotect: (blob) => blob }
export const TEST_MASTER_KEY = Buffer.alloc(32, 7)

export interface DaemonHarnessOptions {
  /** 配置目录（eabot_config），由调用方的临时目录提供。 */
  configDir: string
  /**
   * 复用调用方已有的注册表（预览夹具里应用与接入服务必须共用同一份工作区与节点代次）。
   * 缺省时按 configDir 自建一个。
   */
  registry?: AcpRegistry
  /** 安装包；缺省造一个 600 KiB 的假 EXE（跨两个以上分块），传 null 表示没有安装包。 */
  release?: { version: string; bytes: Buffer } | null
  /** 安装命令里下载安装包的来源；缺省 http://127.0.0.1:3111。 */
  proxy?: import("../../src/agent/acp/daemon-proxy.js").DaemonProxy
  downloadOrigin?: string
  now?: () => Date
  /**
   * 以 TLS 启动接入监听。注入 tls 时直接用固定材料；不注入时由监听自己签发（Node 原生，不触发任何外部命令）。
   * 测试不得依赖 PowerShell：接入证书的实现已经全部是 Node 原生代码。
   */
  secure?: boolean
  /** secure 时注入的证书材料（见 tests/fixtures/tls）。 */
  tls?: DaemonTlsMaterial
  /** secure 且不注入 tls 时传给签发逻辑的参数（密钥生成、有效期、续期窗口）。 */
  tlsOptions?: DaemonTlsOptions
  /** 测试注入：自动续期的检查间隔。 */
  renewCheckMs?: number
}

export interface DaemonHarness {
  service: AcpDaemonService
  registry: AcpRegistry
  secrets: AcpSecretStore
  /** 接入地址：ws://127.0.0.1:<端口>/api/daemon/ws（TLS 时是 wss://）。 */
  url: string
  port: number
  /** 实际使用的 TLS 材料；明文监听为 null。 */
  tls: DaemonTlsMaterial | null
  releaseDir: string
  release: { version: string; sha256: string; size: number } | null
  close(): Promise<void>
}

/** 取一个当前空闲的回环端口。 */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error("未取得空闲端口"))))
    })
  })
}

/** 写入一份现行格式的工作区（不经管理接口）。 */
export function writeWorkspace(configDir: string, data: WorkspaceData): void {
  const result = commitWorkspace(configDir, parseWorkspace(data), undefined, new AcpSecretStore(configDir, { key: TEST_MASTER_KEY }))
  if (!result.ok) throw new Error(`写入测试工作区失败: ${JSON.stringify(result)}`)
}

export async function startDaemonHarness(options: DaemonHarnessOptions): Promise<DaemonHarness> {
  const secure = options.secure === true
  const port = await freeLoopbackPort()
  const registry = options.registry ?? new AcpRegistry(options.configDir)
  const secrets = new AcpSecretStore(options.configDir, { key: TEST_MASTER_KEY })
  const releaseDir = path.join(path.dirname(options.configDir), "daemon-release")
  let release: DaemonHarness["release"] = null
  const pack = options.release === undefined ? { version: "0.1.0", bytes: randomBytes(600 * 1024) } : options.release
  if (pack !== null) {
    mkdirSync(releaseDir, { recursive: true })
    writeFileSync(path.join(releaseDir, DAEMON_EXE_NAME), pack.bytes)
    release = { version: pack.version, sha256: createHash("sha256").update(pack.bytes).digest("hex"), size: pack.bytes.length }
    writeFileSync(path.join(releaseDir, DAEMON_RELEASE_FILE), `${JSON.stringify(release, null, 2)}\n`)
  }
  const publicUrl = `${secure ? "wss" : "ws"}://127.0.0.1:${port}`
  const listener = await startDaemonListener({
    listen: { host: "127.0.0.1", port, publicUrl, secure, releaseDir },
    ...(options.proxy ? { proxy: options.proxy } : {}),
    registry, secrets, downloadOrigin: options.downloadOrigin ?? "http://127.0.0.1:3111",
    protector: plainProtector, ...(options.now ? { now: options.now } : {}),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    ...(options.tlsOptions === undefined ? {} : { tlsOptions: options.tlsOptions }),
    ...(options.renewCheckMs === undefined ? {} : { renewCheckMs: options.renewCheckMs }),
  })
  // 自动签发的材料从记录里读回：调用方需要当前证书时（例如握手时要信任它）拿到的就是真正在用的那份。
  const tls = secure ? options.tls ?? loadDaemonTls(options.configDir, { protector: plainProtector }) : null
  return {
    service: listener.service, registry, secrets, url: `${publicUrl}/api/daemon/ws`, port, tls,
    releaseDir, release, close: () => listener.close(),
  }
}
