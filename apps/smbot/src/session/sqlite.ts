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

export interface AcpSessionWrite {
  key: string
  person: string
  agentId: string
  grantFingerprint: string
  configFingerprint: string
}

export interface AcpSessionMetadata {
  conv_key: string
  person: string
  agent_id: string
  created_at: number
  updated_at: number
  last_active_at: number
}

/** 兼容早期会话库。此读模型只提供列表元数据。 */
export function readAcpSessionMetadata(db: DatabaseSync): AcpSessionMetadata[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'acp_sessions'").get()) return []
  return db.prepare(`
    SELECT conv_key, person, agent_id, created_at, updated_at, last_active_at FROM acp_sessions
  `).all() as unknown as AcpSessionMetadata[]
}

/** 入站治理：获准会话记录（复用 writableConvKey；不动 Agent session_map）。 */
export interface ApprovedSessionRow {
  convKey: string
  person: string
  groupId: string
  roleId: string
  source: string
  /** accessGrantFingerprint（政策版本）：变更即视作新认证会话，隔离旧历史。 */
  fingerprint: string
  /** 当前指纹生效时刻（epoch 秒）。 */
  grantedAt: number
  createdAt: number
  updatedAt: number
  lastActiveAt: number
}

/** 入站治理：消息来源记录（按 conv_key×人×来源分组，重启保留，不自动补发）。 */
export interface InboundSourceRow {
  convKey: string
  person: string
  groupId: string
  kind: string
  firstSeenAt: number
  lastSeenAt: number
  msgs: number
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
CREATE TABLE IF NOT EXISTS approved_sessions (
  conv_key TEXT PRIMARY KEY,
  person TEXT NOT NULL,
  group_id TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  granted_at REAL NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  last_active_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_sources (
  conv_key TEXT NOT NULL,
  person TEXT NOT NULL,
  group_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  first_seen_at REAL NOT NULL,
  last_seen_at REAL NOT NULL,
  msgs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conv_key, person, kind)
);
CREATE TABLE IF NOT EXISTS acp_sessions (
  conv_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  person TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  grant_fingerprint TEXT NOT NULL,
  config_fingerprint TEXT NOT NULL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  last_active_at REAL NOT NULL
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

  /** ACP 的会话 ID 只在进程内使用；旧库的非空列为兼容保留，写入固定空值。 */
  setAcpSession(session: AcpSessionWrite): void {
    const t = this.now()
    this.db.prepare(`
      INSERT INTO acp_sessions(conv_key, session_id, person, agent_id, grant_fingerprint, config_fingerprint, created_at, updated_at, last_active_at)
      VALUES(?, '', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conv_key) DO UPDATE SET
        session_id = '', person = excluded.person, agent_id = excluded.agent_id,
        grant_fingerprint = excluded.grant_fingerprint, config_fingerprint = excluded.config_fingerprint,
        created_at = excluded.created_at, updated_at = excluded.updated_at, last_active_at = excluded.last_active_at
    `).run(session.key, session.person, session.agentId, session.grantFingerprint, session.configFingerprint, t, t, t)
  }

  touchAcpSession(key: string): void {
    const t = this.now()
    this.db.prepare("UPDATE acp_sessions SET updated_at = ?, last_active_at = ? WHERE conv_key = ?").run(t, t, key)
  }

  dropAcpSession(key: string): void {
    this.db.prepare("DELETE FROM acp_sessions WHERE conv_key = ?").run(key)
  }

  dropAcpConversation(convKey: string): void {
    // 字段是场景槽，不使用 LIKE（来源键包含下划线）。完整分隔符保证不会前缀匹配到其他会话。
    if (!convKey || convKey.includes("|")) return
    this.db.prepare("DELETE FROM acp_sessions WHERE instr(conv_key, ?) > 0").run(`|${convKey}|`)
  }

  acpSessionMetadata(): AcpSessionMetadata[] {
    return readAcpSessionMetadata(this.db)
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

  // ── 入站治理：获准会话 / 来源（独立表，不覆盖 session_map，不自动补发）──

  getApprovedSession(convKey: string): ApprovedSessionRow | null {
    const r = this.db.prepare(
      "SELECT conv_key, person, group_id, role_id, source, fingerprint, granted_at, created_at, updated_at, last_active_at FROM approved_sessions WHERE conv_key = ?",
    ).get(convKey) as
      | {
        conv_key: string; person: string; group_id: string; role_id: string; source: string
        fingerprint: string; granted_at: number; created_at: number; updated_at: number; last_active_at: number
      }
      | undefined
    if (!r) return null
    return {
      convKey: r.conv_key, person: r.person, groupId: r.group_id, roleId: r.role_id, source: r.source,
      fingerprint: r.fingerprint, grantedAt: Number(r.granted_at) || 0,
      createdAt: r.created_at, updatedAt: r.updated_at, lastActiveAt: r.last_active_at,
    }
  }

  /**
   * 记录获准会话。指纹（政策版本）与既有行一致时沿用 granted_at（同一授权版本的连续会话）；
   * 不一致（首次获准 / 政策改版 / 换角色）视作新认证会话：granted_at 重置为本次时间。
   * 返回重置后的行（含 granted_at 与 fingerprintChanged 供编排隔离旧历史）。
   */
  upsertApprovedSession(
    convKey: string,
    info: { person: string; groupId: string; roleId: string; source: string; fingerprint: string },
    ts?: number,
  ): { row: ApprovedSessionRow; fingerprintChanged: boolean } {
    const t = ts ?? this.now()
    const prev = this.getApprovedSession(convKey)
    const changed = !prev || prev.fingerprint !== info.fingerprint
    const grantedAt = changed ? t : prev!.grantedAt
    const created = prev?.createdAt ?? t
    this.db.prepare(`
      INSERT INTO approved_sessions(conv_key, person, group_id, role_id, source, fingerprint, granted_at, created_at, updated_at, last_active_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conv_key) DO UPDATE SET
        person = excluded.person,
        group_id = excluded.group_id,
        role_id = excluded.role_id,
        source = excluded.source,
        fingerprint = excluded.fingerprint,
        granted_at = excluded.granted_at,
        updated_at = excluded.updated_at,
        last_active_at = excluded.last_active_at
    `).run(convKey, info.person, info.groupId, info.roleId, info.source, info.fingerprint, grantedAt, created, t, t)
    this.markHeartbeat(t)
    return {
      row: { convKey, person: info.person, groupId: info.groupId, roleId: info.roleId, source: info.source, fingerprint: info.fingerprint, grantedAt, createdAt: created, updatedAt: t, lastActiveAt: t },
      fingerprintChanged: changed,
    }
  }

  listApprovedSessions(): ApprovedSessionRow[] {
    const rows = this.db.prepare(
      "SELECT conv_key, person, group_id, role_id, source, fingerprint, granted_at, created_at, updated_at, last_active_at FROM approved_sessions ORDER BY conv_key",
    ).all() as Array<{
      conv_key: string; person: string; group_id: string; role_id: string; source: string
      fingerprint: string; granted_at: number; created_at: number; updated_at: number; last_active_at: number
    }>
    return rows.map((r) => ({
      convKey: r.conv_key, person: r.person, groupId: r.group_id, roleId: r.role_id, source: r.source,
      fingerprint: r.fingerprint, grantedAt: Number(r.granted_at) || 0,
      createdAt: r.created_at, updatedAt: r.updated_at, lastActiveAt: r.last_active_at,
    }))
  }

  /** 记录消息来源（按 conv_key×人×来源分组；重启保留，不触发任何补发）。 */
  recordInboundSource(convKey: string, person: string, groupId: string, kind: string, ts?: number): void {
    const t = ts ?? this.now()
    this.db.prepare(`
      INSERT INTO inbound_sources(conv_key, person, group_id, kind, first_seen_at, last_seen_at, msgs)
      VALUES(?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(conv_key, person, kind) DO UPDATE SET
        last_seen_at = excluded.last_seen_at,
        msgs = msgs + 1
    `).run(convKey, person, groupId, kind, t, t)
    this.markHeartbeat(t)
  }

  listInboundSources(): InboundSourceRow[] {
    const rows = this.db.prepare(
      "SELECT conv_key, person, group_id, kind, first_seen_at, last_seen_at, msgs FROM inbound_sources ORDER BY conv_key, person, kind",
    ).all() as Array<{
      conv_key: string; person: string; group_id: string; kind: string
      first_seen_at: number; last_seen_at: number; msgs: number
    }>
    return rows.map((r) => ({
      convKey: r.conv_key, person: r.person, groupId: r.group_id, kind: r.kind,
      firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at, msgs: r.msgs,
    }))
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
