/**
 * MCP 密钥持久化（eabot_config/smbot_push_mcp_keys.json，gitignored）。
 *
 * 安全口径：
 * - 明文密钥只在签发响应里返回一次；落盘只存 SHA256 与元数据（名称/范围/签发账号/时间）。
 * - 文件带 version 字段；解析失败或结构非法一律进入「损坏」状态：鉴权一律拒绝（fail closed），
 *   管理变更一律报错且绝不覆写原文件，待人工处理后再恢复。
 * - 写入走 atomicWriteJson（先写 .tmp 再 rename），并把文件权限收紧到 0600（尽力而为）。
 * - 每次读写都重读磁盘：管理面改范围/删密钥立即反映到 MCP 侧的每次授权重查。
 * - 按签发账号作用域管理：list/update/remove 只作用于本人密钥，他人 ID 与不存在同样返回 404。
 * - 读回校验：收件人必须是已归一的员工账号形态；出现重复 token 哈希按损坏处理（同一明文不得命中多把密钥）。
 * - 写前限长：序列化后超过读取上限的写入直接拒绝（400），绝不写出读取即损坏、又无法经管理面修复的文件。
 */
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs"
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import path from "node:path"
import { atomicWriteJson } from "../config/loader.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import { normalizePersonId } from "../validators.js"
import { PushError } from "../message-push/errors.js"

export const MCP_TOKENS_FILE = "smbot_push_mcp_keys.json"
/** 每个签发账号建议最多 5 把（超限拒绝，UI 提示同步）。 */
export const MAX_KEYS_PER_ACCOUNT = 5
/** whitelist 范围收件人上限（写入时逐个经员工目录确认生效）。 */
export const MAX_WHITELIST_RECIPIENTS = 100
/** 损坏判定上限：超出按损坏处理，避免异常大文件拖垮请求。 */
const MAX_FILE_BYTES = 512 * 1024
const NAME_MAX = 64
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

export type McpKeyScope = "all" | "whitelist"

/** 落盘记录：含哈希与签发账号，绝不落明文。 */
export interface McpKeyRecord {
  id: string
  name: string
  scope: McpKeyScope
  recipients: string[]
  tokenHash: string
  createdBy: number
  createdAt: string
  updatedAt: string
}

/** UI 契约视图：不含哈希与签发账号信息。 */
export interface McpKeyView {
  id: string
  name: string
  scope: McpKeyScope
  recipients: string[]
  createdAt: string
}

type Loaded = { kind: "ok"; keys: McpKeyRecord[] } | { kind: "corrupt" }

export function tokenHashOf(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

export function mcpTokensPath(baseDir: string): string {
  return path.join(baseDir, CONFIG_DIR_NAME, MCP_TOKENS_FILE)
}

function isCorrupt(): PushError {
  // 不回显文件路径或内容细节，只提示联系维护人员。
  return new PushError(500, "token_store_corrupt", "MCP 密钥存储异常，请先核对 eabot_config 下的密钥文件后再操作")
}

function validRecord(row: unknown): row is McpKeyRecord {
  if (row === null || typeof row !== "object") return false
  const r = row as Record<string, unknown>
  return typeof r.id === "string" && UUID_RE.test(r.id)
    && typeof r.name === "string" && r.name.length >= 1 && r.name.length <= NAME_MAX
    && (r.scope === "all" || r.scope === "whitelist")
    && Array.isArray(r.recipients)
    && r.recipients.length <= MAX_WHITELIST_RECIPIENTS
    // 落盘账号必须是已归一的完整员工账号（与写入路径 directory.find 的归一口径一致）。
    && r.recipients.every((x) => typeof x === "string" && normalizePersonId(x) === x)
    && new Set(r.recipients).size === r.recipients.length
    && (r.scope === "all" ? r.recipients.length === 0 : r.recipients.length >= 1)
    && typeof r.tokenHash === "string" && /^[0-9a-f]{64}$/.test(r.tokenHash)
    && typeof r.createdBy === "number" && Number.isInteger(r.createdBy) && r.createdBy >= 1
    && typeof r.createdAt === "string" && ISO_RE.test(r.createdAt)
    && typeof r.updatedAt === "string" && ISO_RE.test(r.updatedAt)
}

export class McpTokenStore {
  private readonly file: string

  constructor(file: string) {
    this.file = file
  }

  /** 每次重读磁盘；文件缺失视为空库（首次签发时创建）。 */
  private load(): Loaded {
    if (!existsSync(this.file)) return { kind: "ok", keys: [] }
    try {
      const stat = statSync(this.file)
      if (!stat.isFile() || stat.size < 2 || stat.size > MAX_FILE_BYTES) return { kind: "corrupt" }
      const raw: unknown = JSON.parse(readFileSync(this.file, "utf8"))
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { kind: "corrupt" }
      const obj = raw as Record<string, unknown>
      if (obj.version !== 1 || !Array.isArray(obj.keys)) return { kind: "corrupt" }
      const keys = obj.keys as unknown[]
      if (!keys.every(validRecord)) return { kind: "corrupt" }
      const ids = new Set(keys.map((k) => (k as McpKeyRecord).id))
      if (ids.size !== keys.length) return { kind: "corrupt" }
      // 同一哈希出现多把：同一明文可命中多把密钥，按损坏处理（fail closed）。
      const hashes = new Set(keys.map((k) => (k as McpKeyRecord).tokenHash))
      if (hashes.size !== keys.length) return { kind: "corrupt" }
      return { kind: "ok", keys }
    } catch {
      return { kind: "corrupt" }
    }
  }

  private save(keys: McpKeyRecord[]): void {
    // 写前限长：超过读取上限的文件读回即「损坏」，管理面再也无法修复；直接拒绝保持现状。
    const text = JSON.stringify({ version: 1, keys }, null, 2) + "\n"
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
      throw new PushError(400, "token_store_full", "MCP 密钥存储已达上限，请先删除不需要的密钥后再操作")
    }
    atomicWriteJson(this.file, { version: 1, keys }, MAX_FILE_BYTES)
    try {
      chmodSync(this.file, 0o600)
    } catch {
      // Windows 平台 chmod 仅影响只读位；失败不阻断。
    }
  }

  /** 损坏状态下拒绝所有管理操作（也不覆写文件）。 */
  private require(): McpKeyRecord[] {
    const loaded = this.load()
    if (loaded.kind === "corrupt") throw isCorrupt()
    return loaded.keys
  }

  findByToken(token: string): McpKeyRecord | null {
    const loaded = this.load()
    if (loaded.kind === "corrupt") return null // fail closed：鉴权一律失败
    const digest = createHash("sha256").update(token, "utf8").digest()
    return loaded.keys.find((k) => {
      const stored = Buffer.from(k.tokenHash, "hex")
      return stored.length === digest.length && timingSafeEqual(stored, digest)
    }) ?? null
  }

  /** 按 ID 查找；给定 owner 时仅命中该账号自己的密钥（他人密钥与不存在同形）。 */
  findById(id: unknown, owner?: number): McpKeyRecord | null {
    if (typeof id !== "string") return null
    const loaded = this.load()
    if (loaded.kind === "corrupt") return null
    return loaded.keys.find((k) => k.id === id && (owner === undefined || k.createdBy === owner)) ?? null
  }

  /** 管理视图：每个账号只看自己的密钥。 */
  list(owner: number): McpKeyView[] {
    return this.require()
      .filter((k) => k.createdBy === owner)
      .map((k) => ({ id: k.id, name: k.name, scope: k.scope, recipients: [...k.recipients], createdAt: k.createdAt }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  /** 签发新密钥：明文只在这里生成并随返回值出去一次。 */
  create(input: { name: string; scope: McpKeyScope; recipients: string[]; createdBy: number }, now = () => new Date()): { record: McpKeyRecord; token: string } {
    const keys = this.require()
    if (keys.filter((k) => k.createdBy === input.createdBy).length >= MAX_KEYS_PER_ACCOUNT) {
      throw new PushError(400, "too_many_keys", `每个管理账号最多保留 ${MAX_KEYS_PER_ACCOUNT} 把 MCP 密钥，请先删除旧密钥`)
    }
    const ts = now().toISOString()
    const record: McpKeyRecord = {
      id: randomUUID(),
      name: input.name,
      scope: input.scope,
      recipients: [...input.recipients],
      tokenHash: "",
      createdBy: input.createdBy,
      createdAt: ts,
      updatedAt: ts,
    }
    // 32 字节随机（base64url 43 字符），带前缀便于扫描识别；任何字符都不进日志/审计。
    const token = `smcp_${randomBytes(32).toString("base64url")}`
    record.tokenHash = tokenHashOf(token)
    this.save([...keys, record])
    return { record, token }
  }

  /** 更新只作用于本人密钥；他人/未知 ID 一律 404（同形响应，不泄露存在性）。 */
  update(id: string, patch: { scope: McpKeyScope; recipients: string[] }, owner: number, now = () => new Date()): McpKeyRecord {
    const keys = this.require()
    const idx = keys.findIndex((k) => k.id === id && k.createdBy === owner)
    if (idx < 0) throw new PushError(404, "key_not_found", "密钥不存在或已被删除")
    const next: McpKeyRecord = {
      ...keys[idx]!,
      scope: patch.scope,
      recipients: [...patch.recipients],
      updatedAt: now().toISOString(),
    }
    keys[idx] = next
    this.save(keys)
    return next
  }

  /** 删除只作用于本人密钥；他人/未知 ID 一律 404。 */
  remove(id: string, owner: number): boolean {
    const keys = this.require()
    if (!keys.some((k) => k.id === id && k.createdBy === owner)) throw new PushError(404, "key_not_found", "密钥不存在或已被删除")
    this.save(keys.filter((k) => k.id !== id))
    return true
  }
}

export function keyViewOf(record: McpKeyRecord): McpKeyView {
  return { id: record.id, name: record.name, scope: record.scope, recipients: [...record.recipients], createdAt: record.createdAt }
}
