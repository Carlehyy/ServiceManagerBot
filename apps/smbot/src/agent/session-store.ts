/**
 * Agent 会话持久化：映射与空闲时间存 SQLite；其它分区仍写 data/smbot_state.json。
 * 绝不写现网 Python 的 data/state.json。
 */
import { existsSync, readFileSync } from "node:fs"
import { atomicWriteJson } from "../config/loader.js"
import type { SessionStore as TopicStore } from "../session/router.js"
import { SessionSqlite, sessionsDbPathFromStateFile } from "../session/sqlite.js"

export interface SessionMeta {
  kind?: string
  created_at?: number
  updated_at?: number
}

interface StateShape {
  sessions?: Record<string, string>
  session_meta?: Record<string, SessionMeta>
  topics?: Record<string, number>
  [section: string]: unknown
}

export class AgentSessionStore implements TopicStore {
  private data: StateShape = {}
  private readonly sql: SessionSqlite
  private readonly heartbeat: ReturnType<typeof setInterval> | null
  private closed = false

  constructor(
    private readonly file: string | null = null,
    private readonly now = () => Date.now() / 1000,
    dbFile?: string | null,
  ) {
    const dbPath = dbFile === undefined ? (file ? sessionsDbPathFromStateFile(file) : null) : dbFile
    this.sql = new SessionSqlite(dbPath, now)
    if (file && existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StateShape>
        this.data = { ...raw }
        this.sql.importFromJson({
          sessions: raw.sessions ?? {},
          session_meta: raw.session_meta ?? {},
          topics: raw.topics ?? {},
        })
      } catch {
        /* 损坏按空状态处理 */
      }
    }
    this.sql.purgeOnce()
    this.sql.applyStartupDowntime()
    this.heartbeat = setInterval(() => this.sql.markHeartbeat(), 15_000)
    this.heartbeat.unref()
  }

  private saveJson(): void {
    if (!this.file) return
    const { sessions: _s, session_meta: _m, topics: _t, ...rest } = this.data
    atomicWriteJson(this.file, rest, 64 * 1024 * 1024)
  }

  get(key: string): string {
    return this.sql.get(key)?.sessionId ?? ""
  }

  set(key: string, sessionId: string, kind = "chat"): void {
    this.sql.set(key, sessionId, kind)
  }

  touch(key: string): void {
    this.sql.touch(key)
  }

  drop(key: string): void {
    this.sql.drop(key)
  }

  /** 距上次使用秒数；无记录返回 Infinity。 */
  age(key: string): number {
    const row = this.sql.get(key)
    if (!row) return Number.POSITIVE_INFINITY
    return Math.max(0, this.now() - Number(row.lastActiveAt || row.updatedAt || row.createdAt || 0))
  }

  getTopics(): Record<string, number> {
    return this.sql.getTopics()
  }

  setTopic(slotId: string, n: number): void {
    this.sql.setTopic(slotId, n)
  }

  allSessionMeta(): Record<string, SessionMeta> {
    const raw = this.sql.allMeta()
    const out: Record<string, SessionMeta> = {}
    for (const [k, v] of Object.entries(raw)) {
      out[k.replace(/^(print|sdk|http|fake|pi):/, "")] = v
    }
    return out
  }

  getLastActive(convKey: string): number {
    return this.sql.getLastActive(convKey)
  }

  markActive(convKey: string, ts: number): void {
    this.sql.markActive(convKey, ts)
  }

  clearActive(convKey: string): void {
    this.sql.clearActive(convKey)
  }

  section<T>(name: string, fallback: T): T {
    return (this.data[name] as T | undefined) ?? fallback
  }

  update<T>(name: string, fn: (cur: T | undefined) => T): T {
    const next = fn(this.data[name] as T | undefined)
    this.data[name] = next
    this.saveJson()
    return next
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    try { this.sql.markHeartbeat() } catch { /* 库已关 */ }
    this.sql.close()
  }
}
