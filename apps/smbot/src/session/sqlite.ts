/**
 * 本地 SQLite 会话库（Node 22+ 内置 node:sqlite，同步 API，无需原生编译）。
 * 存 conv_key → session_id 映射与空闲时间；不写 Python 的 data/state.json。
 */
import { existsSync, statSync } from "node:fs"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export interface SessionRow {
  convKey: string
  sessionId: string
  kind: string
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_map (
  conv_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'chat',
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  last_active_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS topics (
  slot_id TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS idle (
  conv_key TEXT PRIMARY KEY,
  last_active_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

export class SessionSqlite {
  readonly db: DatabaseSync
  private closed = false

  constructor(private readonly file: string | null, private readonly now: () => number) {
    if (file && file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true })
      this.db = new DatabaseSync(file)
    } else {
      this.db = new DatabaseSync(":memory:")
    }
    this.db.exec(SCHEMA)
  }

  get filePath(): string | null {
    return this.file && this.file !== ":memory:" ? this.file : null
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.db.close() } catch { /* 已关闭 */ }
  }

  metaGet(key: string): string {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined
    return row?.value ?? ""
  }

  metaSet(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
  }

  markHeartbeat(ts?: number): void {
    this.metaSet("heartbeat", String(ts ?? this.now()))
  }

  /** 清掉一次性（once）会话行：它们只用于单次调用，留着只会无限增长。返回删除行数。 */
  purgeOnce(): number {
    const info = this.db.prepare("DELETE FROM session_map WHERE kind = 'once'").run()
    return Number(info.changes)
  }

  /**
   * 停机时间不计入空闲：把 last_active 往后挪 (now - heartbeat)。
   * 无心跳时用库文件 mtime 近似停机点。
   */
  applyStartupDowntime(): number {
    const now = this.now()
    let hb = Number(this.metaGet("heartbeat") || 0)
    if (!hb && this.filePath && existsSync(this.filePath)) {
      hb = statSync(this.filePath).mtimeMs / 1000
    }
    const delta = hb > 0 ? Math.max(0, now - hb) : 0
    if (delta > 0) {
      this.db.prepare("UPDATE session_map SET last_active_at = last_active_at + ?").run(delta)
      this.db.prepare("UPDATE idle SET last_active_at = last_active_at + ?").run(delta)
    }
    this.markHeartbeat(now)
    return delta
  }

  get(key: string): SessionRow | null {
    const r = this.db.prepare("SELECT conv_key, session_id, kind, created_at, updated_at, last_active_at FROM session_map WHERE conv_key = ?").get(key) as
      | { conv_key: string; session_id: string; kind: string; created_at: number; updated_at: number; last_active_at: number }
      | undefined
    if (!r) return null
    return { convKey: r.conv_key, sessionId: r.session_id, kind: r.kind, createdAt: r.created_at, updatedAt: r.updated_at, lastActiveAt: r.last_active_at }
  }

  set(key: string, sessionId: string, kind: string, ts?: number): void {
    const t = ts ?? this.now()
    const prev = this.get(key)
    const created = prev?.createdAt ?? t
    this.db.prepare(`
      INSERT INTO session_map(conv_key, session_id, kind, created_at, updated_at, last_active_at)
      VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(conv_key) DO UPDATE SET
        session_id = excluded.session_id,
        kind = excluded.kind,
        updated_at = excluded.updated_at,
        last_active_at = excluded.last_active_at
    `).run(key, sessionId, kind, created, t, t)
    this.markHeartbeat(t)
  }

  touch(key: string, ts?: number): void {
    const t = ts ?? this.now()
    const info = this.db.prepare("UPDATE session_map SET updated_at = ?, last_active_at = ? WHERE conv_key = ?").run(t, t, key)
    if (!info.changes) return
    this.markHeartbeat(t)
  }

  drop(key: string): void {
    this.db.prepare("DELETE FROM session_map WHERE conv_key = ?").run(key)
    this.markHeartbeat()
  }

  allMeta(): Record<string, { kind?: string; created_at?: number; updated_at?: number }> {
    const rows = this.db.prepare("SELECT conv_key, kind, created_at, updated_at FROM session_map").all() as Array<{
      conv_key: string; kind: string; created_at: number; updated_at: number
    }>
    const out: Record<string, { kind?: string; created_at?: number; updated_at?: number }> = {}
    for (const r of rows) out[r.conv_key] = { kind: r.kind, created_at: r.created_at, updated_at: r.updated_at }
    return out
  }

  getTopics(): Record<string, number> {
    const rows = this.db.prepare("SELECT slot_id, n FROM topics").all() as Array<{ slot_id: string; n: number }>
    const out: Record<string, number> = {}
    for (const r of rows) out[r.slot_id] = r.n
    return out
  }

  setTopic(slotId: string, n: number): void {
    this.db.prepare("INSERT INTO topics(slot_id, n) VALUES(?, ?) ON CONFLICT(slot_id) DO UPDATE SET n = excluded.n").run(slotId, n)
    this.markHeartbeat()
  }

  getLastActive(key: string): number {
    const r = this.db.prepare("SELECT last_active_at FROM idle WHERE conv_key = ?").get(key) as { last_active_at?: number } | undefined
    return Number(r?.last_active_at ?? 0)
  }

  markActive(key: string, ts: number): void {
    this.db.prepare("INSERT INTO idle(conv_key, last_active_at) VALUES(?, ?) ON CONFLICT(conv_key) DO UPDATE SET last_active_at = excluded.last_active_at").run(key, ts)
    this.markHeartbeat(ts)
  }

  clearActive(key: string): void {
    this.db.prepare("DELETE FROM idle WHERE conv_key = ?").run(key)
    this.markHeartbeat()
  }

  /** 已有行不覆盖（SQLite 优先）。 */
  importFromJson(state: { sessions?: Record<string, string>; session_meta?: Record<string, { kind?: string; created_at?: number; updated_at?: number }>; topics?: Record<string, number> }): number {
    const sessions = state.sessions ?? {}
    const meta = state.session_meta ?? {}
    let n = 0
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO session_map(conv_key, session_id, kind, created_at, updated_at, last_active_at)
      VALUES(?, ?, ?, ?, ?, ?)
    `)
    for (const [key, sid] of Object.entries(sessions)) {
      if (!sid) continue
      const m = meta[key] ?? {}
      const created = Number(m.created_at ?? this.now())
      const updated = Number(m.updated_at ?? created)
      const info = insert.run(key, String(sid), m.kind ?? "chat", created, updated, updated)
      if (info.changes) n += 1
    }
    const insTopic = this.db.prepare("INSERT OR IGNORE INTO topics(slot_id, n) VALUES(?, ?)")
    for (const [slot, val] of Object.entries(state.topics ?? {})) {
      insTopic.run(slot, Number(val) || 0)
    }
    if (n) this.markHeartbeat()
    return n
  }
}

export function sessionsDbPathFromStateFile(stateFile: string): string {
  return path.join(path.dirname(stateFile), "smbot_sessions.db")
}
