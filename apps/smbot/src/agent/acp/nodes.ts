/**
 * Daemon 节点登记：每个已配对的主机一条记录，保存节点令牌的 SHA-256（明文令牌只在配对成功那一刻发给 Daemon）。
 * 配对代次随重新配对与撤销递增，并计入助手指纹，旧会话随之失效。
 * 平台的升级包签名私钥与节点记录同文件保存，私钥按主密钥同样的方式保护（Windows 上 DPAPI CurrentUser）。
 */
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { log } from "../../logger.js"
import { dpapiProtector, type KeyProtector } from "./secrets.js"

export const ACP_NODES_FILE = "acp-nodes.json"
const NODES_MAX_BYTES = 256 * 1024
const TOKEN_BYTES = 32
/** rename 重试窗口：Windows 上杀毒 / 索引器可能短暂锁住目标，只短等重试，绝不删除旧目标。 */
const RENAME_RETRY_WINDOW_MS = 500
const RENAME_RETRY_DELAY_MS = 20
const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"])
const waitArray = new Int32Array(new SharedArrayBuffer(4))
const NODES_CORRUPT = "节点登记文件（acp-nodes.json）已损坏"

export interface AcpNodeRecord {
  /** Only the enrollment that the owner explicitly authorized. */
  assistantControl?: true
  nodeId: string
  ownerId: number
  hostId: string
  /** 配对代次：重新配对或撤销时 +1。 */
  generation: number
  tokenHash: string
  revoked: boolean
  createdAt: string
  /** 最近一次在线时间；从未上线为空。 */
  lastSeenAt?: string
  /** 节点最近一次 hello 上报的事实：离线后页面仍按这些显示；从未上报为空。 */
  computerName?: string
  daemonVersion?: string
  os?: string
}

interface SigningRecord { publicKey: string; protectedPrivateKey: string }
interface NodesFile { version: 1; nodes: AcpNodeRecord[]; signing?: SigningRecord }

export interface DaemonSigning {
  /** SPKI DER 的 base64，原样写进 welcome.updateKey。 */
  publicKey: string
  sign(data: Buffer): Buffer
}

const plainProtector: KeyProtector = { protect: key => key, unprotect: blob => blob }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function short(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
}

function parseNode(value: unknown): AcpNodeRecord {
  if (!isRecord(value)) throw new Error("节点记录无效")
  if (value.assistantControl !== undefined && value.assistantControl !== true) throw new Error("节点授权无效")
  if (!short(value.nodeId, 64) || !short(value.hostId, 64) || !/^[0-9a-f]{64}$/.test(String(value.tokenHash))) throw new Error("节点记录无效")
  if (!Number.isSafeInteger(value.ownerId) || (value.ownerId as number) < 1) throw new Error("节点记录无效")
  if (!Number.isSafeInteger(value.generation) || (value.generation as number) < 1 || typeof value.revoked !== "boolean") throw new Error("节点记录无效")
  if (typeof value.createdAt !== "string") throw new Error("节点记录无效")
  if (value.lastSeenAt !== undefined && typeof value.lastSeenAt !== "string") throw new Error("节点记录无效")
  if (value.computerName !== undefined && !short(value.computerName, 64)) throw new Error("节点记录无效")
  if (value.daemonVersion !== undefined && !short(value.daemonVersion, 32)) throw new Error("节点记录无效")
  if (value.os !== undefined && !short(value.os, 64)) throw new Error("节点记录无效")
  return value as unknown as AcpNodeRecord
}

export class AcpNodeStore {
  private doc: NodesFile
  private counters = 0
  /** 加载失败的原因；非 null 时登记表处于损坏状态：无节点、不能签名、拒绝写入，也不覆盖原文件。 */
  private broken: string | null = null
  /** 解开后的签名私钥：Windows 上解一次 DPAPI 要起 PowerShell（约 1 秒），进程内只解一次。 */
  private signingCache: { publicKey: string; protectedPrivateKey: string; key: KeyObject } | null = null

  constructor(readonly file: string, private readonly options: { protector?: KeyProtector; now?: () => Date } = {}) {
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      this.doc = this.load()
    } catch (error) {
      // fail-closed 但不拖垮平台：节点登记文件损坏只让 Daemon 功能不可用，服务照常启动。
      this.doc = { version: 1, nodes: [] }
      this.broken = error instanceof Error ? error.message : NODES_CORRUPT
      log("daemon", `节点登记文件无法读取，Daemon 功能按不可用处理: ${this.broken}`)
    }
  }

  /** 每次落盘递增；调用方用它判断缓存是否过期。 */
  get version(): number { return this.counters }

  /** 加载失败的原因；null 表示登记表可用。 */
  get corruptReason(): string | null { return this.broken }

  private load(): NodesFile {
    if (!existsSync(this.file)) return { version: 1, nodes: [] }
    const raw = readFileSync(this.file)
    if (raw.length > NODES_MAX_BYTES) throw new Error("节点登记文件超过大小上限")
    const doc: unknown = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""))
    if (!isRecord(doc) || doc.version !== 1 || !Array.isArray(doc.nodes) || doc.nodes.length > 200) throw new Error("节点登记文件无效")
    const signing = doc.signing === undefined ? undefined : parseSigningRecord(doc.signing)
    // 先整体校验再替换：任何一条记录无效都不能带着半份登记继续。
    const nodes = doc.nodes.map(parseNode)
    return { version: 1, nodes, ...(signing ? { signing } : {}) }
  }

  private save(): void {
    const text = `${JSON.stringify(this.doc, null, 2)}\n`
    if (Buffer.byteLength(text) > NODES_MAX_BYTES) throw new Error("节点登记超过大小上限")
    // 损坏状态下绝不写入：否则会用空登记覆盖掉可恢复的文件。
    this.assertWritable()
    if (this.write(text)) this.counters++
  }

  /** 原子写入：临时文件以 0600 创建后再替换目标，权限与原来一致；写不了只记日志、保留内存状态，下一次保存会再写。 */
  private write(text: string): boolean {
    const tmp = `${this.file}.tmp`
    try {
      writeFileSync(tmp, text, { mode: 0o600 })
      const deadline = Date.now() + RENAME_RETRY_WINDOW_MS
      for (;;) {
        try {
          renameSync(tmp, this.file)
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code
          if (!RETRYABLE_RENAME_ERRORS.has(code ?? "") || Date.now() >= deadline) throw error
          Atomics.wait(waitArray, 0, 0, RENAME_RETRY_DELAY_MS)
        }
      }
      return true
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* 临时文件尽力清理 */ }
      // 平台没有 uncaughtException 处理器：写盘失败（杀软 / 索引器短暂占用）只能记日志，不能抛出。
      const code = (error as NodeJS.ErrnoException | null)?.code ?? "unknown"
      log("daemon", `节点登记写入失败，已保留内存状态（${code}）`)
      return false
    }
  }

  private assertWritable(): void {
    if (this.broken !== null) throw new Error(`${NODES_CORRUPT}，拒绝写入。请从备份恢复该文件，或删除后让各电脑重新配对`)
  }

  list(): readonly AcpNodeRecord[] { return this.doc.nodes }

  byHost(hostId: string): AcpNodeRecord | undefined {
    return this.doc.nodes.find(node => node.hostId === hostId)
  }

  /** 令牌只以哈希形式比对；已撤销的节点视为不存在。 */
  byToken(token: string): AcpNodeRecord | null {
    if (typeof token !== "string" || token.length === 0 || token.length > 256) return null
    const hash = createHash("sha256").update(token, "utf8").digest("hex")
    const node = this.doc.nodes.find(item => item.tokenHash === hash)
    return node && !node.revoked ? node : null
  }

  /** 首次配对：新节点、代次 1。 */
  create(input: { ownerId: number; hostId: string; assistantControl?: true }): { node: AcpNodeRecord; token: string } {
    this.assertWritable()
    if (this.doc.nodes.some(node => node.hostId === input.hostId)) throw new Error("该主机已有节点登记")
    const token = randomBytes(TOKEN_BYTES).toString("base64url")
    const node: AcpNodeRecord = {
      ...(input.assistantControl === true ? { assistantControl: true as const } : {}),
      nodeId: randomBytes(9).toString("base64url"), ownerId: input.ownerId, hostId: input.hostId, generation: 1,
      tokenHash: createHash("sha256").update(token, "utf8").digest("hex"), revoked: false,
      createdAt: (this.options.now?.() ?? new Date()).toISOString(),
    }
    this.doc.nodes.push(node)
    this.save()
    return { node, token }
  }

  /** 重新配对：代次 +1、令牌轮换、撤销标记清除。 */
  repair(node: AcpNodeRecord): { node: AcpNodeRecord; token: string } {
    this.assertWritable()
    const index = this.doc.nodes.findIndex(item => item.nodeId === node.nodeId)
    if (index === -1) throw new Error("节点不存在")
    const token = randomBytes(TOKEN_BYTES).toString("base64url")
    const next: AcpNodeRecord = {
      ...this.doc.nodes[index]!, generation: this.doc.nodes[index]!.generation + 1,
      tokenHash: createHash("sha256").update(token, "utf8").digest("hex"), revoked: false,
    }
    delete next.assistantControl
    this.doc.nodes[index] = next
    this.save()
    return { node: next, token }
  }

  /** 撤销后令牌立即失效；主机记录保留，可重新配对。 */
  revoke(nodeId: string): AcpNodeRecord | null {
    this.assertWritable()
    const index = this.doc.nodes.findIndex(item => item.nodeId === nodeId)
    const current = this.doc.nodes[index]
    if (index === -1 || current === undefined) return null
    const next: AcpNodeRecord = { ...current, revoked: true, generation: current.generation + 1 }
    this.doc.nodes[index] = next
    this.save()
    return next
  }

  /** 节点断开时记录最近在线时间；节点已删除时什么都不做。 */
  touch(nodeId: string): void {
    this.assertWritable()
    const index = this.doc.nodes.findIndex(item => item.nodeId === nodeId)
    const current = this.doc.nodes[index]
    if (index === -1 || current === undefined) return
    this.doc.nodes[index] = { ...current, lastSeenAt: (this.options.now?.() ?? new Date()).toISOString() }
    this.save()
  }

  /** 节点每次 hello：记下在线时间与它上报的计算机名、Daemon 版本、系统，离线后页面仍能显示；节点已删除时什么都不做。 */
  observe(nodeId: string, facts: { computerName: string; daemonVersion: string; os: string }): void {
    this.assertWritable()
    const index = this.doc.nodes.findIndex(item => item.nodeId === nodeId)
    const current = this.doc.nodes[index]
    if (index === -1 || current === undefined) return
    this.doc.nodes[index] = { ...current, lastSeenAt: (this.options.now?.() ?? new Date()).toISOString(), ...facts }
    this.save()
  }

  /** HTTPS 升级只更新版本，保留最近一次 WebSocket 在线时间。 */
  recordUpgrade(nodeId: string, daemonVersion: string): void {
    this.assertWritable()
    const node = this.doc.nodes.find(item => item.nodeId === nodeId)
    if (!node || node.revoked || node.daemonVersion === daemonVersion) return
    node.daemonVersion = daemonVersion
    this.save()
  }

  /** 主机从工作区删除后同步删除节点；返回被删除的节点 ID。登记表损坏时不做任何改动。 */
  removeWhereHost(keep: (hostId: string) => boolean): string[] {
    if (this.broken !== null) return []
    const removed = this.doc.nodes.filter(node => !keep(node.hostId))
    if (removed.length === 0) return []
    this.doc.nodes = this.doc.nodes.filter(node => keep(node.hostId))
    this.save()
    return removed.map(node => node.nodeId)
  }

  /** 升级包签名密钥：首次使用时生成，私钥受保护落盘；解开后的 KeyObject 进程内缓存。 */
  signing(): DaemonSigning {
    const protector = this.options.protector ?? (process.platform === "win32" ? dpapiProtector() : plainProtector)
    let record = this.doc.signing
    if (record === undefined) {
      this.assertWritable()
      const { publicKey, privateKey } = generateKeyPairSync("ed25519")
      record = {
        publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        protectedPrivateKey: protector.protect(privateKey.export({ type: "pkcs8", format: "der" })).toString("base64"),
      }
      this.doc.signing = record
      this.save()
    }
    const stored = record
    // 每次握手都解一次 DPAPI 会让平台重启后的集中重连连续卡顿：按记录内容缓存，密钥轮换后自然失效。
    let cached = this.signingCache
    if (cached === null || cached.publicKey !== stored.publicKey || cached.protectedPrivateKey !== stored.protectedPrivateKey) {
      cached = {
        publicKey: stored.publicKey, protectedPrivateKey: stored.protectedPrivateKey,
        key: createPrivateKey({ key: protector.unprotect(Buffer.from(stored.protectedPrivateKey, "base64")), format: "der", type: "pkcs8" }),
      }
      this.signingCache = cached
    }
    const key = cached.key
    return {
      publicKey: stored.publicKey,
      sign: data => sign(null, data, key),
    }
  }

  /** 只读检查签名私钥能否解开：启动自检用，不返回任何密钥材料。 */
  signingAvailable(): boolean {
    try {
      this.signing()
      return true
    } catch {
      return false
    }
  }
}

function parseSigningRecord(value: unknown): SigningRecord {
  if (!isRecord(value) || !short(value.publicKey, 256) || !short(value.protectedPrivateKey, 1024)) throw new Error("升级签名密钥记录无效")
  return { publicKey: value.publicKey, protectedPrivateKey: value.protectedPrivateKey }
}

export interface AcpPairing {
  code: string
  ownerId: number
  /** 主机记录的 ID：新电脑在生成配对码时就分配，配对成功后才写进工作区。 */
  hostId: string
  assistantControl?: true
  /** 新电脑的名称；重新配对时为 null。 */
  name: string | null
  expiresAt: number
  state: "pending" | "claimed" | "paired" | "expired"
}

/** 30 个无歧义字符、分两组的 12 位配对码；足够在 15 分钟内抵御穷举，另有按来源的失败限速。 */
function pairingCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ234567"
  const bytes = randomBytes(12)
  return Array.from(bytes, (byte, index) => alphabet[byte % 30] + (index === 5 ? "-" : "")).join("")
}

/** 新主机记录的 ID：满足工作区的 ID 规则（小写字母开头）。 */
export function newHostId(): string {
  return `h${randomBytes(6).toString("hex")}`
}

/**
 * 配对码：短时、单次有效，只存在于内存中（平台重启后未完成的配对作废，用户重新生成即可）。
 */
export class AcpPairings {
  private items = new Map<string, AcpPairing>()
  private readonly ttl: number
  private readonly maxPerOwner = 3
  private readonly maxTotal = 20

  constructor(private readonly options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttl = options.ttlMs ?? 15 * 60_000
  }

  /** 添加新电脑带名称；为已有电脑重新配对只带主机 ID。待配对请求过多时抛错。 */
  create(ownerId: number, input: { name: string } | { hostId: string }): AcpPairing {
    this.prune()
    // 上限只约束“待配对”：已占用、已出结果的条目还会保留一段时间供页面查询，不能占掉新请求的名额。
    const pending = [...this.items.values()].filter(item => item.state === "pending")
    const mine = pending.filter(item => item.ownerId === ownerId).length
    if (mine >= this.maxPerOwner || pending.length >= this.maxTotal) throw new Error("待配对请求过多，请稍后再试")
    const pairing: AcpPairing = {
      code: pairingCode(), ownerId, hostId: "hostId" in input ? input.hostId : newHostId(),
      name: "name" in input ? input.name : null, expiresAt: this.now() + this.ttl, state: "pending",
    }
    this.items.set(pairing.code, pairing)
    return pairing
  }

  /** 查询状态；过期条目返回 state=expired 且不保留。 */
  get(code: string): AcpPairing | null {
    this.prune()
    const item = this.items.get(code)
    return item === undefined ? null : item
  }

  /** Daemon 拿配对码来配对：只接受未过期、未使用的码；取出即占用，防止并发重复使用。 */
  claim(code: string): AcpPairing | null {
    this.prune()
    const item = this.items.get(code)
    if (item === undefined || item.state !== "pending") return null
    item.state = "claimed"
    return item
  }

  finish(code: string): void {
    const item = this.items.get(code)
    if (item !== undefined) item.state = "paired"
  }

  fail(code: string): void {
    const item = this.items.get(code)
    if (item !== undefined) item.state = "expired"
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  private prune(): void {
    const now = this.now()
    for (const [code, item] of this.items) {
      if (item.state === "pending" && item.expiresAt <= now) item.state = "expired"
      // 已出结果的条目保留一小段时间供页面查询，之后清理。
      if (item.state !== "pending" && item.expiresAt + 60_000 <= now) this.items.delete(code)
    }
  }
}
