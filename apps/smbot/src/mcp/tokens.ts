/**
 * MCP 接入令牌：后台账号为自己签发，供 MCP 客户端以 Bearer 方式调用 /mcp。
 * 与管理会话同一套存法（admin/auth.ts）：文件只存令牌的 SHA-256，明文只在签发时返回一次。
 * 令牌只代表签发它的后台账号，能做的事仅限该账号绑定工号的即时派发范围，碰不到管理 API。
 */
import { existsSync, readFileSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { atomicWriteJson } from "../config/loader.js"

export const MCP_TOKENS_FILE = "smbot_mcp_tokens.json"
export const MCP_TOKEN_PREFIX = "smbmcp_"
export const MCP_TOKENS_PER_USER = 5
export const MCP_TOKEN_NAME_MAX = 40
/** lastUsedAt 的落盘节流：同一令牌两次写入至少间隔这么久，避免每个请求都写文件。 */
const TOUCH_INTERVAL_MS = 10 * 60 * 1000

interface McpTokenRow {
  id: string
  userId: number
  name: string
  tokenHash: string
  createdAt: string
  lastUsedAt: string | null
}

/** 对外视图：不含哈希。 */
export interface McpTokenView {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

export interface McpTokenIdentity {
  userId: number
  name: string
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

function isRow(value: unknown): value is McpTokenRow {
  if (!value || typeof value !== "object") return false
  const row = value as Partial<McpTokenRow>
  return typeof row.id === "string" && typeof row.userId === "number" && Number.isInteger(row.userId)
    && typeof row.name === "string" && typeof row.tokenHash === "string" && typeof row.createdAt === "string"
    && (row.lastUsedAt === null || typeof row.lastUsedAt === "string")
}

export class McpTokenStore {
  private readonly file: string
  private readonly touched = new Map<string, number>()

  constructor(dir: string, private readonly now: () => number = () => Date.now()) {
    this.file = path.join(dir, MCP_TOKENS_FILE)
  }

  /** 文件缺失或损坏一律按「没有任何令牌」处理（fail-closed：谁都发不了，重新签发即可）。 */
  private load(): McpTokenRow[] {
    if (!existsSync(this.file)) return []
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as { tokens?: unknown }
      return Array.isArray(raw.tokens) ? raw.tokens.filter(isRow) : []
    } catch {
      return []
    }
  }

  private save(rows: McpTokenRow[]): void {
    atomicWriteJson(this.file, { tokens: rows })
  }

  list(userId: number): McpTokenView[] {
    return this.load()
      .filter((row) => row.userId === userId)
      .map((row) => ({ id: row.id, name: row.name, createdAt: row.createdAt, lastUsedAt: row.lastUsedAt }))
  }

  create(userId: number, rawName: string): { view: McpTokenView; token: string } | { error: "name_invalid" | "limit_reached" } {
    const name = String(rawName ?? "").trim()
    if (!name || name.length > MCP_TOKEN_NAME_MAX) return { error: "name_invalid" }
    const rows = this.load()
    if (rows.filter((row) => row.userId === userId).length >= MCP_TOKENS_PER_USER) return { error: "limit_reached" }
    const token = `${MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`
    const createdAt = new Date(this.now()).toISOString()
    const row: McpTokenRow = { id: randomBytes(6).toString("hex"), userId, name, tokenHash: sha256(token), createdAt, lastUsedAt: null }
    this.save([...rows, row])
    return { view: { id: row.id, name, createdAt, lastUsedAt: null }, token }
  }

  /** 令牌 → 身份；不存在或已撤销返回 null。 */
  verify(token: string): McpTokenIdentity | null {
    if (!token.startsWith(MCP_TOKEN_PREFIX)) return null
    const hash = sha256(token)
    const row = this.load().find((item) => item.tokenHash === hash)
    return row ? { userId: row.userId, name: row.name } : null
  }

  /** 记录最近使用时间；节流落盘，调用方每个已鉴权请求调一次即可。 */
  touch(token: string): void {
    const hash = sha256(token)
    const now = this.now()
    if (now - (this.touched.get(hash) ?? 0) < TOUCH_INTERVAL_MS) return
    this.touched.set(hash, now)
    const rows = this.load()
    const row = rows.find((item) => item.tokenHash === hash)
    if (!row) return
    row.lastUsedAt = new Date(now).toISOString()
    this.save(rows)
  }

  /** 撤销本人名下的令牌；不存在或不属于本人返回 false。 */
  revoke(userId: number, id: string): boolean {
    const rows = this.load()
    const next = rows.filter((row) => !(row.id === id && row.userId === userId))
    if (next.length === rows.length) return false
    this.save(next)
    return true
  }
}
