/**
 * 后台「会话记录」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 *
 * 数据只读自已落盘的文件，绝不写库、绝不改表结构、不改 Pi runtime 持久化策略：
 * - smbot_sessions.db（session_map / idle）：node:sqlite DatabaseSync 以 readOnly 打开；
 * - records/chat.jsonl + questions.jsonl：只读尾部（tailLines），补充仅存在于记录中的键；
 * - logs/tool-audit.jsonl：按 conv_key 挂到会话详情（含旧键 p: 等价）。
 *
 * 隔离口径与 dm-history.ts 一致：chatKey 完全等于该会话键（含旧键等价）且 normalizeId(sender)
 * 等于该会话人员，绝不跨人、绝不把群缓冲当该成员会话。所有文本出站前经 sanitizeOutbound 脱敏。
 */
import type { FastifyInstance } from "fastify"
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { AUDIT_NAME } from "../agent/audit.js"
import { sanitizeOutbound } from "../features/outbound-filter.js"
import { LOGS_DIR_NAME, dataMode, recordsDir, runtimeDataPath, type DataMode } from "../paths.js"
import { normalizeId, parseConvKey } from "../session/keys.js"
import type { AdminDeps } from "./routes.js"

/** 只读尾部字节上限：记录/审计文件会越来越大，不整读、不全文件扫描。 */
const TAIL_RECORDS_BYTES = 512 * 1024
const TAIL_AUDIT_BYTES = 256 * 1024
/** 列表补充扫描记录文件时的尾部字节上限（更小，只为找键与时间）。 */
const TAIL_LIST_BYTES = 256 * 1024
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

interface SessionMapRow {
  conv_key: string
  session_id: string
  kind: string
  created_at: number
  updated_at: number
  last_active_at: number
}

interface CanonKey {
  key: string
  kind: "dm" | "group"
  groupId: string
  person: string
  legacy: boolean
}

interface SessionEntry extends CanonKey {
  source: "session_map" | "idle" | "records"
  hasSession: boolean
  sessionId: string
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

interface DetailMessage {
  ts: string
  role: "user" | "bot"
  sender: string
  text: string
  meta: Record<string, string | boolean>
}

interface ToolEvent {
  ts: string
  run_id: string
  tool: string
  data: string
  allowed: boolean
  detail: string
}

/** 与 dm-history.ts 相同的尾部读取：只读文件尾部，控制内存。 */
function tailLines(file: string, maxBytes: number): string[] {
  if (!existsSync(file)) return []
  let fd = -1
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8").split(/\r?\n/)
    if (start > 0) lines.shift() // 首行可能被截断
    return lines.filter((l) => l.trim())
  } catch {
    return []
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch { /* 已关闭 */ }
  }
}

function parseJsonl(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const l of lines) {
    try {
      const v = JSON.parse(l) as unknown
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch { /* 跳过坏行 */ }
  }
  return out
}

function tsMs(ts: unknown): number {
  const v = Date.parse(String(ts ?? "").replace(" ", "T"))
  return Number.isFinite(v) ? v : 0
}

/** 会话键规范化：dm_{工号} / group_{群}_{工号}；旧键 p:{工号} 归并到 dm_{工号}。 */
function canonicalKey(key: string): CanonKey | null {
  const info = parseConvKey(key)
  if (info.kind === "unknown") return null
  if (info.kind === "group" && !info.person) return null // 旧键 g:{群} 无人员归属，不做成员详情
  const person = normalizeId(info.person)
  if (!person) return null
  if (info.kind === "dm") return { key: `dm_${person}`, kind: "dm", groupId: "", person, legacy: info.legacy }
  return { key: `group_${info.groupId}_${person}`, kind: "group", groupId: info.groupId, person, legacy: info.legacy }
}

/** 详情匹配的键集合：现行键 + 旧键等价（dm 兼容 p:{工号}）。 */
function equivalentKeys(c: CanonKey): string[] {
  return c.kind === "dm" ? [c.key, `p:${c.person}`] : [c.key]
}

/** 只读打开会话库；文件不存在或表缺失都返回空，绝不写库、绝不建表。 */
function readSessionsDb(file: string): { rows: SessionMapRow[]; idle: Map<string, number> } {
  if (!existsSync(file)) return { rows: [], idle: new Map() }
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const rows = db.prepare(
      "SELECT conv_key, session_id, kind, created_at, updated_at, last_active_at FROM session_map",
    ).all() as unknown as SessionMapRow[]
    const idleRows = db.prepare("SELECT conv_key, last_active_at FROM idle").all() as unknown as Array<{
      conv_key: string
      last_active_at: number
    }>
    const idle = new Map<string, number>()
    for (const r of idleRows) idle.set(r.conv_key, Math.round(Number(r.last_active_at) * 1000))
    return { rows, idle }
  } catch {
    return { rows: [], idle: new Map() }
  } finally {
    try { db?.close() } catch { /* 已关闭 */ }
  }
}

/** recordsDir 的对外标签：相对位置（区分开发副本/现网），绝不返回绝对路径。 */
function recordsDirLabel(mode: DataMode, configured: string): string {
  if (mode === "isolated") return "data/smbot-dev/records（开发隔离副本）"
  const rel = String(configured || "records").replace(/\\/g, "/").trim()
  if (!rel) return "records（现网）"
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith("/") || rel.startsWith("//")) {
    return "records_dir 已配置为绝对目录（已隐藏）（现网）"
  }
  return `${rel}（现网）`
}

/** 密钥/token 形态打码（sanitizeOutbound 只拦路径与措辞，这里补上凭据形态）：sk-…、AKIA…、Bearer 后的 JWT 三段、长十六进制/Base64 随机串、password/secret/token/api_key=… 的值。 */
const SECRET_PLACEHOLDER = "（敏感内容已打码）"
const SECRET_SHAPES: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gi,
  /\b[0-9a-fA-F]{32,}\b/g,
  /\b[A-Za-z0-9+/]{40,}={0,2}/g,
]

function redactSecrets(text: string): string {
  let out = text
  for (const re of SECRET_SHAPES) out = out.replace(re, SECRET_PLACEHOLDER)
  return out.replace(
    /((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi,
    `$1${SECRET_PLACEHOLDER}`,
  )
}


export async function registerSessionsRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const env = deps.env ?? process.env
  const mode = dataMode(env)
  const dbFile = runtimeDataPath(deps.baseDir, "sessions_db", mode)
  const recsDir = recordsDir(deps.baseDir, mode, String(deps.loader.get("records_dir", "records") || "records"))
  const auditFile = path.join(deps.baseDir, LOGS_DIR_NAME, AUDIT_NAME)
  const recordsLabel = recordsDirLabel(mode, String(deps.loader.get("records_dir", "records") || "records"))

  /** 所有文本字段出站前脱敏：先抹 Windows 绝对路径/泄露措辞（roots 至少含 baseDir），再打码密钥/token 形态。 */
  const clean = (t: unknown): string => redactSecrets(sanitizeOutbound(String(t ?? ""), { roots: [deps.baseDir] }).text)

  const listNote =
    "会话列表来自 smbot_sessions.db 的 session_map/idle（只读），并以 chat/questions jsonl 尾部扫描补充仅存在于记录中的会话（source 标注来源）。" +
    "Pi 会话内容只在进程内存，重启即丢；此处时间与状态以落盘数据为准，不代表完整对话轨迹。"

  const limitations = [
    "Pi 会话内容只在进程内存（SessionManager.inMemory），重启即丢；此处展示的是落盘记录，不是完整 Pi 会话轨迹。",
    "tool-audit 往往只有工具名与是否允许，data 可能为空；没有 DSH 级完整 trajectory。",
    `消息与工具事件仅读取 jsonl 尾部（chat/questions 各 ${Math.round(TAIL_RECORDS_BYTES / 1024)} KB、tool-audit ${Math.round(TAIL_AUDIT_BYTES / 1024)} KB），更早记录不在详情中。`,
  ]

  /** 汇总全部已知会话键：session_map → idle → records 尾部补充。 */
  const collectEntries = (): Map<string, SessionEntry> => {
    const out = new Map<string, SessionEntry>()
    const db = readSessionsDb(dbFile)
    const merge = (c: CanonKey, patch: Partial<SessionEntry>): void => {
      const prev = out.get(c.key)
      if (!prev) {
        out.set(c.key, { ...c, source: "session_map", hasSession: false, sessionId: "", createdAt: 0, updatedAt: 0, lastActiveAt: 0, ...patch })
        return
      }
      const hasSession = prev.hasSession || Boolean(patch.hasSession)
      out.set(c.key, {
        ...prev,
        legacy: prev.legacy || c.legacy,
        hasSession,
        sessionId: patch.sessionId || prev.sessionId,
        createdAt: [prev.createdAt, patch.createdAt ?? 0].filter((x) => x > 0).reduce((a, b) => Math.min(a, b), Number.MAX_SAFE_INTEGER) || 0,
        updatedAt: Math.max(prev.updatedAt, patch.updatedAt ?? 0),
        lastActiveAt: Math.max(prev.lastActiveAt, patch.lastActiveAt ?? 0),
      })
    }
    for (const row of db.rows) {
      const c = canonicalKey(row.conv_key)
      if (!c) continue
      merge(c, {
        source: "session_map",
        hasSession: Boolean(row.session_id),
        sessionId: String(row.session_id ?? ""),
        createdAt: Math.round(Number(row.created_at) * 1000),
        updatedAt: Math.round(Number(row.updated_at) * 1000),
        lastActiveAt: Math.round(Number(row.last_active_at) * 1000),
      })
    }
    for (const [key, lastActive] of db.idle) {
      const c = canonicalKey(key)
      if (!c) continue
      const prev = out.get(c.key)
      if (!prev) {
        out.set(c.key, { ...c, source: "idle", hasSession: false, sessionId: "", createdAt: 0, updatedAt: 0, lastActiveAt: lastActive })
      } else if (lastActive > prev.lastActiveAt) {
        prev.lastActiveAt = lastActive
        if (!prev.hasSession) prev.updatedAt = Math.max(prev.updatedAt, lastActive)
      }
    }
    // 仅存在于记录中的键：尾部扫描 chat/questions，标注 source=records（禁止全文件扫描）。
    const lastSeen = new Map<string, number>()
    for (const file of [path.join(recsDir, "chat.jsonl"), path.join(recsDir, "questions.jsonl")]) {
      for (const r of parseJsonl(tailLines(file, TAIL_LIST_BYTES))) {
        const c = canonicalKey(String(r.chatKey ?? ""))
        if (!c) continue
        const t = tsMs(r.ts)
        if (t > (lastSeen.get(c.key) ?? 0)) lastSeen.set(c.key, t)
      }
    }
    for (const [key, t] of lastSeen) {
      if (out.has(key)) continue
      const c = canonicalKey(key)
      if (!c) continue
      out.set(key, { ...c, source: "records", hasSession: false, sessionId: "", createdAt: 0, updatedAt: t, lastActiveAt: t })
    }
    return out
  }

  app.get("/api/admin/sessions", async (req, reply) => {
    const q = req.query as { page?: string; pageSize?: string; kind?: string; person?: string }
    const page = Math.max(1, Math.trunc(Number(q.page) || 1))
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(q.pageSize) || DEFAULT_PAGE_SIZE)))
    const kind = String(q.kind ?? "").trim()
    if (kind && kind !== "dm" && kind !== "group") {
      return reply.code(400).send({ ok: false, error: "kind 只支持 dm / group" })
    }
    const person = normalizeId(q.person)
    const entries = [...collectEntries().values()]
      .filter((e) => (!kind || e.kind === kind) && (!person || e.person.includes(person)))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    const total = entries.length
    const start = (page - 1) * pageSize
    const sessions = entries.slice(start, start + pageSize).map((e) => ({
      key: clean(e.key),
      kind: e.kind,
      groupId: clean(e.groupId),
      person: clean(e.person),
      legacy: e.legacy,
      hasSession: e.hasSession,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      lastActiveAt: e.lastActiveAt,
      source: e.source,
    }))
    return { ok: true, total, page, pageSize, recordsDir: recordsLabel, note: clean(listNote), sessions }
  })

  app.get("/api/admin/sessions/detail", async (req, reply) => {
    const key = String((req.query as { key?: string }).key ?? "").trim()
    const c = canonicalKey(key)
    if (!c) {
      return reply.code(400).send({
        ok: false,
        error: "无效的会话键：支持 dm_{工号} / group_{群}_{工号}，旧键 p:{工号} 亦可；旧群键 g:{群} 无人员归属，不支持按成员查看",
      })
    }
    const eq = equivalentKeys(c)
    const entry = collectEntries().get(c.key) ?? null

    // 消息合并：口径对齐 dm-history.ts —— chatKey 完全等于该会话键（含旧键等价）且 normalizeId(sender) 等于该会话人员。
    const mine = (r: Record<string, unknown>): boolean =>
      eq.includes(String(r.chatKey ?? "")) && normalizeId(String(r.sender ?? "")) === c.person

    const messages: DetailMessage[] = []
    for (const r of parseJsonl(tailLines(path.join(recsDir, "chat.jsonl"), TAIL_RECORDS_BYTES))) {
      if (!mine(r)) continue
      const content = String(r.content ?? "").trim()
      if (!content) continue
      const meta: Record<string, string | boolean> = { role: "user" }
      if (r.msgId) meta.msgId = clean(r.msgId)
      if (r.quoted) meta.quoted = clean(r.quoted)
      if (r.answered !== undefined) meta.answered = Boolean(r.answered)
      messages.push({ ts: clean(r.ts), role: "user", sender: clean(r.sender), text: clean(content), meta })
    }
    for (const r of parseJsonl(tailLines(path.join(recsDir, "questions.jsonl"), TAIL_RECORDS_BYTES))) {
      if (!mine(r)) continue
      const answer = String(r.answer ?? "").trim()
      const question = String(r.question ?? "").trim()
      if (!answer && !question) continue
      messages.push({
        ts: clean(r.ts),
        role: "bot",
        sender: clean(r.sender),
        text: clean(answer || question),
        meta: { role: "bot", question: clean(question), answer: clean(answer), fromKb: Boolean(r.from_kb) },
      })
    }
    // 同一秒内用户消息排在机器人回复前；Array.sort 稳定（与 dm-history 一致）。
    messages.sort((a, b) =>
      a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.role === b.role ? 0 : a.role === "user" ? -1 : 1,
    )

    // 工具执行过程：conv_key 匹配（含旧键等价）且 requester_id 归属该成员，双匹配才挂入，绝不串人（口径对齐消息过滤）。
    const toolEvents: ToolEvent[] = []
    for (const r of parseJsonl(tailLines(auditFile, TAIL_AUDIT_BYTES))) {
      const convKey = String(r.conv_key ?? "")
      const rid = normalizeId(String(r.requester_id ?? ""))
      const legacyGroup = c.kind === "group" && convKey === `g:${c.groupId}` // 旧群键无人员归属，只能靠 requester_id 认领
      if (!(eq.includes(convKey) || legacyGroup) || rid !== c.person) continue
      toolEvents.push({
        ts: clean(r.ts),
        run_id: clean(r.run_id),
        tool: clean(r.tool),
        data: clean(r.data),
        allowed: Boolean(r.allowed),
        detail: clean(r.detail),
      })
    }
    toolEvents.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))

    const session = entry
      ? {
          key: clean(entry.key),
          sessionId: clean(entry.sessionId),
          hasSession: entry.hasSession,
          source: entry.source,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          lastActiveAt: entry.lastActiveAt,
        }
      : null

    return {
      ok: true,
      key: clean(c.key),
      kind: c.kind,
      groupId: clean(c.groupId),
      person: clean(c.person),
      legacy: c.legacy || Boolean(entry?.legacy),
      session,
      recordsDir: recordsLabel,
      messages,
      toolEvents,
      limitations: limitations.map(clean),
    }
  })
}
