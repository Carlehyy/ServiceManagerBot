/**
 * 智能路由的运行库：用户设置、规则、Webhook 密钥、事件、投递记录与注意力事项。
 *
 * 不变量：
 * - 一切读写都带 ownerId：他人与不存在同形，规则、密钥、执行记录、待办互不可见；
 * - 规则整组保存并带 revision（规范化规则 JSON 的 SHA-256），并发保存返回 409，不做静默覆盖；
 * - 事件按 (owner, source, event_id) 唯一：摘要相同只受理一次，摘要不同返回 409；
 * - 已经送出的运行不自动重试：重启后 running 收敛为 interrupted，accepted 才重新排队；
 * - 库损坏或版本高于当前服务时初始化失败，由装配处降级为「智能路由不可用」，而不是放行。
 */
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync } from "node:fs"
import path from "node:path"
import {
  MAX_KEYS, PAGE_SIZE, QUEUE_TTL_MS, RETENTION_MS, RoutingError, eventSchema, hashText, reasonText,
  type AttentionPolicy, type AttentionStatus, type RoutingEvent, type RoutingRule, type RoutingSettings, type RunStatus,
} from "./models.js"
import { createWebhookToken, hashToken } from "./keys.js"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS smart_routing_settings (
  owner_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
  rules_json TEXT NOT NULL DEFAULT '[]', revision TEXT NOT NULL, updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS smart_routing_keys (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  credentials_version INTEGER NOT NULL, created_at REAL NOT NULL, last_used_at REAL
);
CREATE INDEX IF NOT EXISTS idx_sr_keys_owner ON smart_routing_keys(owner_id);
CREATE TABLE IF NOT EXISTS smart_routing_events (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL,
  digest TEXT NOT NULL, payload_json TEXT NOT NULL, received_at REAL NOT NULL,
  UNIQUE(owner_id, source, event_id)
);
CREATE INDEX IF NOT EXISTS idx_sr_events_received ON smart_routing_events(received_at);
CREATE TABLE IF NOT EXISTS smart_routing_runs (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, event_ref TEXT NOT NULL REFERENCES smart_routing_events(id) ON DELETE CASCADE,
  rule_id TEXT, rule_name TEXT, rule_revision TEXT, rule_json TEXT, agent_id TEXT, agent_name TEXT, agent_fingerprint TEXT,
  attention TEXT NOT NULL DEFAULT 'needed', status TEXT NOT NULL, reason TEXT, result TEXT,
  received_at REAL NOT NULL, started_at REAL, finished_at REAL
);
CREATE INDEX IF NOT EXISTS idx_sr_runs_owner ON smart_routing_runs(owner_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_sr_runs_status ON smart_routing_runs(status, received_at);
CREATE TABLE IF NOT EXISTS smart_routing_attention (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES smart_routing_runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL, summary TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending', created_at REAL NOT NULL, updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sr_attention_owner ON smart_routing_attention(owner_id, status, created_at DESC);
`

export interface RunView {
  id: string
  source: string
  eventId: string
  eventType: string
  title: string
  summary: string | null
  body?: string
  url: string | null
  rule: RoutingRule | null
  ruleRevision: string | null
  agentName: string | null
  status: RunStatus
  reason: string | null
  result: string | null
  receivedAt: number
  startedAt: number | null
  finishedAt: number | null
}
export interface KeyView { id: string; name: string; createdAt: number; lastUsedAt: number | null; active: boolean }
export interface AttentionView { id: string; runId: string; title: string; summary: string; options: string[]; createdAt: number }
export interface PendingRun { id: string; ownerId: number; agentId: string; attention: AttentionPolicy; ruleName: string; ruleRevision: string | null; event: RoutingEvent }
export interface ExpiredRun { id: string; ownerId: number; attention: AttentionPolicy; ruleName: string | null; title: string }
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number }

const EMPTY_REVISION = hashText("[]")
const TOUCH_INTERVAL_MS = 10 * 60_000

function parseEvent(payload: string): RoutingEvent | null {
  try {
    const result = eventSchema.safeParse(JSON.parse(payload))
    return result.success ? result.data : null
  } catch { return null }
}

function parseRule(ruleJson: string | null): RoutingRule | null {
  if (!ruleJson) return null
  try {
    const value = JSON.parse(ruleJson) as RoutingRule
    return typeof value?.id === "string" ? value : null
  } catch { return null }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

export class SmartRoutingStore {
  readonly db: DatabaseSync
  private closed = false
  /** 磁盘库的独占锁：相邻锁库上的写事务，从构造保持到 close()，用来判断能否做启动收敛。 */
  private lock: DatabaseSync | null = null
  private readonly touched = new Map<string, number>()

  constructor(file: string | null = null, private readonly now: () => number = () => Date.now()) {
    if (file && file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      this.db = new DatabaseSync(file)
      try { chmodSync(file, 0o600) } catch { /* Windows 由运行账号的 ACL 控制 */ }
    } else this.db = new DatabaseSync(":memory:")
    try {
      this.db.exec("PRAGMA foreign_keys=ON")
      this.db.exec("PRAGMA busy_timeout=5000")
      this.db.exec("PRAGMA journal_mode=WAL")
      const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0)
      if (version > 1) throw new Error("智能路由数据库版本高于当前服务支持版本")
      let recover = true
      if (file && file !== ":memory:") {
        try {
          this.lock = new DatabaseSync(`${file}.lock`)
          this.lock.exec("PRAGMA journal_mode=MEMORY")
          this.lock.exec("PRAGMA busy_timeout=1000")
          this.lock.exec("BEGIN IMMEDIATE")
        } catch (error) {
          this.lock?.close()
          this.lock = null
          const code = (error as { errcode?: unknown }).errcode
          if (typeof code === "number" && (code & 0xff) === 5) recover = false
          else throw new Error("智能路由锁库不可用", { cause: error })
        }
      }
      this.db.exec("BEGIN IMMEDIATE")
      try {
        this.db.exec(SCHEMA)
        this.db.exec("PRAGMA user_version=1")
        // 只有确认没有别的进程在用这个库时才收敛：上次进程留下的 running 确实没人接着跑。
        if (recover) {
          this.db.prepare("UPDATE smart_routing_runs SET status='interrupted', reason='service_restarted', finished_at=? WHERE status='running'").run(this.now())
        }
        this.db.exec("COMMIT")
      } catch (error) {
        this.db.exec("ROLLBACK")
        throw error
      }
    } catch (error) {
      try { this.close() } catch { /* 收尾失败不覆盖最初的初始化错误 */ }
      throw error
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch { /* 连接已失效时回滚也会失败 */ }
      throw error
    }
  }

  // ── 设置与规则 ──────────────────────────────────────────────────────────

  settings(ownerId: number): RoutingSettings {
    const row = this.db.prepare("SELECT enabled, rules_json, revision FROM smart_routing_settings WHERE owner_id=?").get(ownerId) as
      { enabled: number; rules_json: string; revision: string } | undefined
    if (!row) return { enabled: false, revision: EMPTY_REVISION, rules: [] }
    let rules: RoutingRule[] = []
    try { rules = JSON.parse(row.rules_json) as RoutingRule[] } catch { rules = [] }
    return { enabled: row.enabled === 1, revision: row.revision, rules }
  }

  private requireRevision(ownerId: number, revision: string): RoutingSettings {
    const current = this.settings(ownerId)
    if (current.revision !== revision) throw new RoutingError(409, "revision_conflict", "规则已被更新，请刷新后重新保存")
    return current
  }

  private writeSettings(ownerId: number, settings: RoutingSettings): void {
    this.db.prepare(`INSERT INTO smart_routing_settings(owner_id,enabled,rules_json,revision,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled, rules_json=excluded.rules_json, revision=excluded.revision, updated_at=excluded.updated_at`)
      .run(ownerId, settings.enabled ? 1 : 0, JSON.stringify(settings.rules), settings.revision, this.now())
  }

  saveEnabled(ownerId: number, enabled: boolean, revision: string): RoutingSettings {
    return this.transaction(() => {
      const current = this.requireRevision(ownerId, revision)
      const next = { ...current, enabled }
      this.writeSettings(ownerId, next)
      return next
    })
  }

  saveRules(ownerId: number, rules: RoutingRule[], revision: string): RoutingSettings {
    return this.transaction(() => {
      const current = this.requireRevision(ownerId, revision)
      const next: RoutingSettings = { enabled: current.enabled, rules, revision: hashText(JSON.stringify(rules)) }
      this.writeSettings(ownerId, next)
      return next
    })
  }

  // ── Webhook 密钥 ────────────────────────────────────────────────────────

  listKeys(ownerId: number): KeyView[] {
    const rows = this.db.prepare("SELECT id, name, created_at, last_used_at FROM smart_routing_keys WHERE owner_id=? ORDER BY created_at DESC, id DESC").all(ownerId) as Array<Record<string, unknown>>
    return rows.map(row => ({
      id: String(row.id), name: String(row.name), createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at), active: true,
    }))
  }

  createKey(ownerId: number, name: string, credentialsVersion: number): { key: KeyView; token: string } {
    return this.transaction(() => {
      const count = Number((this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_keys WHERE owner_id=?").get(ownerId) as { n: number }).n)
      if (count >= MAX_KEYS) throw new RoutingError(400, "too_many_keys", `每个账号最多保留 ${MAX_KEYS} 把 Webhook 密钥，请先撤销不用的密钥`)
      const token = createWebhookToken()
      const id = randomUUID()
      const createdAt = this.now()
      this.db.prepare("INSERT INTO smart_routing_keys(id,owner_id,name,token_hash,credentials_version,created_at,last_used_at) VALUES(?,?,?,?,?,?,NULL)")
        .run(id, ownerId, name, hashToken(token), credentialsVersion, createdAt)
      return { key: { id, name, createdAt, lastUsedAt: null, active: true }, token }
    })
  }

  /** 按哈希查密钥：只给入站鉴权用，调用方必须再复核账号与凭据版本。 */
  findKey(hash: string): { id: string; ownerId: number; version: number; hash: string } | null {
    const row = this.db.prepare("SELECT id, owner_id, credentials_version, token_hash FROM smart_routing_keys WHERE token_hash=?").get(hash) as
      { id: string; owner_id: number; credentials_version: number; token_hash: string } | undefined
    return row ? { id: row.id, ownerId: row.owner_id, version: row.credentials_version, hash: row.token_hash } : null
  }

  touchKey(id: string): void {
    const now = this.now()
    if (now - (this.touched.get(id) ?? 0) < TOUCH_INTERVAL_MS) return
    this.touched.set(id, now)
    this.db.prepare("UPDATE smart_routing_keys SET last_used_at=? WHERE id=?").run(now, id)
  }

  deleteKey(ownerId: number, id: string): boolean {
    return Number(this.db.prepare("DELETE FROM smart_routing_keys WHERE id=? AND owner_id=?").run(id, ownerId).changes) > 0
  }

  // ── 事件与投递 ──────────────────────────────────────────────────────────

  accept(input: { ownerId: number; event: RoutingEvent; digest: string; enabled: boolean; rule: RoutingRule | null; revision: string; agentName: string | null }):
    { id: string; status: RunStatus; replayed: boolean } {
    return this.transaction(() => {
      const now = this.now()
      // 保留期外的事件连同它们的投递与待办一起清掉，库里只留最近一周。
      this.db.prepare("DELETE FROM smart_routing_events WHERE received_at < ?").run(now - RETENTION_MS)
      const existing = this.db.prepare("SELECT id, digest FROM smart_routing_events WHERE owner_id=? AND source=? AND event_id=?")
        .get(input.ownerId, input.event.source, input.event.event_id) as { id: string; digest: string } | undefined
      if (existing) {
        if (existing.digest !== input.digest) throw new RoutingError(409, "event_conflict", "同一事件编号的内容已变化，请使用新的事件编号")
        const run = this.db.prepare("SELECT id, status FROM smart_routing_runs WHERE event_ref=?").get(existing.id) as { id: string; status: RunStatus }
        return { id: run.id, status: run.status, replayed: true }
      }
      const eventId = randomUUID()
      this.db.prepare("INSERT INTO smart_routing_events(id,owner_id,source,event_id,digest,payload_json,received_at) VALUES(?,?,?,?,?,?,?)")
        .run(eventId, input.ownerId, input.event.source, input.event.event_id, input.digest, JSON.stringify(input.event), now)
      const rule = input.rule
      const runId = randomUUID()
      const status: RunStatus = rule ? "accepted" : "ignored"
      const reason = rule ? null : input.enabled ? "no_rule_matched" : "routing_disabled"
      this.db.prepare(`INSERT INTO smart_routing_runs(id,owner_id,event_ref,rule_id,rule_name,rule_revision,rule_json,agent_id,agent_name,agent_fingerprint,attention,status,reason,result,received_at,started_at,finished_at)
        VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,NULL,?)`)
        .run(runId, input.ownerId, eventId, rule?.id ?? null, rule?.name ?? null, rule ? input.revision : null, rule ? JSON.stringify(rule) : null,
          rule?.agentId ?? null, input.agentName, rule?.attention ?? "needed", status, reason, now, rule ? null : now)
      return { id: runId, status, replayed: false }
    })
  }

  /** 排队太久的受理记录不再执行；返回它们，让上层按注意力策略决定要不要提醒。 */
  expireStale(): ExpiredRun[] {
    const cutoff = this.now() - QUEUE_TTL_MS
    const rows = this.db.prepare(`SELECT r.id, r.owner_id, r.attention, r.rule_name, e.payload_json FROM smart_routing_runs r
      JOIN smart_routing_events e ON e.id = r.event_ref WHERE r.status='accepted' AND r.received_at < ?`).all(cutoff) as Array<Record<string, unknown>>
    if (!rows.length) return []
    return this.transaction(() => {
      const update = this.db.prepare("UPDATE smart_routing_runs SET status='failed', reason='queue_expired', finished_at=? WHERE id=? AND status='accepted'")
      for (const row of rows) update.run(this.now(), String(row.id))
      return rows.map(row => ({
        id: String(row.id), ownerId: Number(row.owner_id), attention: row.attention as AttentionPolicy,
        ruleName: text(row.rule_name), title: parseEvent(String(row.payload_json))?.title ?? "外部事件",
      }))
    })
  }

  nextAccepted(excludedOwners: readonly number[]): PendingRun | null {
    const clause = excludedOwners.length ? ` AND r.owner_id NOT IN (${excludedOwners.map(() => "?").join(",")})` : ""
    const row = this.db.prepare(`SELECT r.id, r.owner_id, r.agent_id, r.attention, r.rule_name, r.rule_revision, e.payload_json FROM smart_routing_runs r
      JOIN smart_routing_events e ON e.id = r.event_ref WHERE r.status='accepted'${clause} ORDER BY r.received_at, r.id LIMIT 1`)
      .all(...excludedOwners)[0] as Record<string, unknown> | undefined
    if (!row) return null
    const event = parseEvent(String(row.payload_json))
    if (!event) {
      this.db.prepare("UPDATE smart_routing_runs SET status='failed', reason='event_unreadable', finished_at=? WHERE id=?").run(this.now(), String(row.id))
      return null
    }
    return {
      id: String(row.id), ownerId: Number(row.owner_id), agentId: String(row.agent_id), attention: row.attention as AttentionPolicy,
      ruleName: String(row.rule_name ?? ""), ruleRevision: text(row.rule_revision), event,
    }
  }

  startRun(id: string, fingerprint: string): boolean {
    return Number(this.db.prepare("UPDATE smart_routing_runs SET status='running', agent_fingerprint=?, started_at=? WHERE id=? AND status='accepted'").run(fingerprint, this.now(), id).changes) > 0
  }

  finishRun(id: string, status: Exclude<RunStatus, "accepted" | "running">, reason: string | null, result: string | null): void {
    this.db.prepare("UPDATE smart_routing_runs SET status=?, reason=?, result=?, finished_at=? WHERE id=? AND status='running'").run(status, reason, result, this.now(), id)
  }

  /** 登记到尚未开始的受理记录（例如执行前发现助手已停用），不经过 running。 */
  cancelRun(id: string, reason: string): void {
    this.db.prepare("UPDATE smart_routing_runs SET status='cancelled', reason=?, finished_at=? WHERE id=? AND status='accepted'").run(reason, this.now(), id)
  }

  private runView(row: Record<string, unknown>, withBody: boolean): RunView {
    const event = parseEvent(String(row.payload_json))
    const view: RunView = {
      id: String(row.id),
      source: event?.source ?? String(row.source ?? ""),
      eventId: event?.event_id ?? String(row.event_id ?? ""),
      eventType: event?.type ?? "",
      title: event?.title ?? "外部事件",
      summary: event?.summary ?? null,
      url: event?.url ?? null,
      rule: parseRule(text(row.rule_json)),
      ruleRevision: text(row.rule_revision),
      agentName: text(row.agent_name),
      status: row.status as RunStatus,
      reason: reasonText(text(row.reason)),
      result: text(row.result),
      receivedAt: Number(row.received_at),
      startedAt: row.started_at === null ? null : Number(row.started_at),
      finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    }
    if (withBody && event?.body) view.body = event.body
    return view
  }

  private runRows(ownerId: number, id?: string): Array<Record<string, unknown>> {
    const where = id ? " AND r.id=?" : ""
    return this.db.prepare(`SELECT r.*, e.source, e.event_id, e.payload_json FROM smart_routing_runs r
      JOIN smart_routing_events e ON e.id = r.event_ref WHERE r.owner_id=?${where} ORDER BY r.received_at DESC, r.id DESC`).all(...(id ? [ownerId, id] : [ownerId])) as Array<Record<string, unknown>>
  }

  getRun(ownerId: number, id: string): RunView | null {
    const row = this.runRows(ownerId, id)[0]
    return row ? this.runView(row, true) : null
  }

  listRuns(ownerId: number, page: number): Page<RunView> {
    const total = Number((this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_runs WHERE owner_id=?").get(ownerId) as { n: number }).n)
    const rows = this.db.prepare(`SELECT r.*, e.source, e.event_id, e.payload_json FROM smart_routing_runs r
      JOIN smart_routing_events e ON e.id = r.event_ref WHERE r.owner_id=? ORDER BY r.received_at DESC, r.id DESC LIMIT ? OFFSET ?`)
      .all(ownerId, PAGE_SIZE, (page - 1) * PAGE_SIZE) as Array<Record<string, unknown>>
    return { items: rows.map(row => this.runView(row, false)), total, page, pageSize: PAGE_SIZE }
  }

  // ── 注意力事项 ──────────────────────────────────────────────────────────

  addAttention(input: { ownerId: number; runId: string; title: string; summary: string; options: string[] }): boolean {
    const now = this.now()
    return Number(this.db.prepare(`INSERT OR IGNORE INTO smart_routing_attention(id,owner_id,run_id,title,summary,options_json,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'pending',?,?)`).run(randomUUID(), input.ownerId, input.runId, input.title, input.summary, JSON.stringify(input.options), now, now).changes) > 0
  }

  listAttention(ownerId: number, page: number): Page<AttentionView> {
    const total = Number((this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_attention WHERE owner_id=? AND status='pending'").get(ownerId) as { n: number }).n)
    const rows = this.db.prepare("SELECT id, run_id, title, summary, options_json, created_at FROM smart_routing_attention WHERE owner_id=? AND status='pending' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?")
      .all(ownerId, PAGE_SIZE, (page - 1) * PAGE_SIZE) as Array<Record<string, unknown>>
    const items = rows.map(row => {
      let options: string[] = []
      try { options = JSON.parse(String(row.options_json)) as string[] } catch { options = [] }
      return { id: String(row.id), runId: String(row.run_id), title: String(row.title), summary: String(row.summary), options, createdAt: Number(row.created_at) }
    })
    return { items, total, page, pageSize: PAGE_SIZE }
  }

  updateAttention(ownerId: number, id: string, status: AttentionStatus): boolean {
    return Number(this.db.prepare("UPDATE smart_routing_attention SET status=?, updated_at=? WHERE id=? AND owner_id=? AND status='pending'").run(status, this.now(), id, ownerId).changes) > 0
  }

  pendingCount(ownerId: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_attention WHERE owner_id=? AND status='pending'").get(ownerId) as { n: number }).n)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.db.close() } finally { this.lock?.close() }
  }
}
