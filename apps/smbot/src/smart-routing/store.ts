import { NOTICE_SCHEMA, claimNotice, noticeState, recordNotice, saveNoticePreference } from "./notices.js"
import { DestinationConflict, type Destination } from "../admin/event-tasks.js"
import { upgradeLedger } from "./ledger.js"
/**
 * 智能路由的运行库：用户设置、规则、Webhook 密钥、事件、投递记录与注意力事项。
 *
 * 不变量：
 * - 一切读写都带 ownerId：他人与不存在同形，规则、密钥、执行记录、待办互不可见；
 * - 规则整组保存并带 revision（规范化规则 JSON 的 SHA-256），并发保存返回 409，不做静默覆盖；
 * - 事件按 (owner, channel, source, event_id) 唯一：摘要相同只受理一次，摘要不同返回 409；
 * - 已经送出的运行不自动重试：重启后 running 收敛为 interrupted，accepted 才重新排队；
 * - 库损坏或版本高于当前服务时初始化失败，由装配处降级为「智能路由不可用」，而不是放行。
 */
import { AccountCipher } from "../config/account-storage.js"
import { statement } from "./statements.js"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, renameSync } from "node:fs"
import path from "node:path"
import {
  MAX_KEYS, PAGE_SIZE, QUEUE_TTL_MS, RETENTION_MS, RoutingError, eventDigest, eventSchema, ruleSchema, storedRulesSchema, type RoutingOutcome, hashText, reasonText,
  type AttentionPolicy, type AttentionStatus, type RoutingEvent, type RoutingRule, type RoutingSettings, type RunStatus,
} from "./models.js"
import { createWebhookToken, hashToken } from "./keys.js"
import { readDecisionBrief, type DecisionBrief, type DecisionDraft } from "./decision.js"

import { PERSONAL, ASSISTANT_SCHEMA, handoff, readAssistant, writeAssistant, type AssistantSettings, type Assignment } from "./assistant.js"
import { ITEM_SCHEMA, WorkItems, type Receipt } from "./items.js"

const DECISION_PRIORITY_MS = 60_000
const REPLAY_MS = 30 * 86400000
const receiptKey = (owner: number, source: string, eventId: string, channel = "") =>
  hashText(JSON.stringify(channel ? [owner, channel, source, eventId] : [owner, source, eventId]))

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
CREATE TABLE IF NOT EXISTS sr_channel_secrets (
  channel TEXT PRIMARY KEY REFERENCES smart_routing_keys(id) ON DELETE CASCADE, sealed TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sr_channels (
  key_id TEXT PRIMARY KEY REFERENCES smart_routing_keys(id) ON DELETE CASCADE,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), revision INTEGER NOT NULL DEFAULT 0,
  verified_at REAL
);
CREATE TABLE IF NOT EXISTS smart_routing_events (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL,
  digest TEXT NOT NULL, payload_json TEXT NOT NULL, received_at REAL NOT NULL,
  UNIQUE(owner_id, source, event_id)
);
CREATE INDEX IF NOT EXISTS idx_sr_owner_intake ON smart_routing_events(owner_id,received_at,source);
CREATE INDEX IF NOT EXISTS idx_sr_events_received ON smart_routing_events(received_at);
CREATE TABLE IF NOT EXISTS sr_event_channels (
  event_ref TEXT PRIMARY KEY REFERENCES smart_routing_events(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL REFERENCES smart_routing_keys(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sr_event_channel ON sr_event_channels(key_id);
CREATE TABLE IF NOT EXISTS sr_event_receipts (
  key_hash TEXT PRIMARY KEY, digest TEXT NOT NULL, run_id TEXT NOT NULL, received_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS sr_receipt_age ON sr_event_receipts(received_at);
CREATE TABLE IF NOT EXISTS smart_routing_runs (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, event_ref TEXT NOT NULL REFERENCES smart_routing_events(id) ON DELETE CASCADE,
  rule_id TEXT, rule_name TEXT, rule_revision TEXT, rule_json TEXT, agent_id TEXT, agent_name TEXT, agent_fingerprint TEXT,
  attention TEXT NOT NULL DEFAULT 'needed', status TEXT NOT NULL, reason TEXT, result TEXT,
  received_at REAL NOT NULL, started_at REAL, finished_at REAL
);
CREATE TABLE IF NOT EXISTS sr_judgments (
  run_id TEXT PRIMARY KEY REFERENCES smart_routing_runs(id) ON DELETE CASCADE,
  key_id TEXT, fingerprint TEXT, explanation TEXT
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
  itemStatus?: string
  merged?: boolean
  itemId?: string
  threadId?: string
  id: string
  source: string
  eventId: string
  eventType: string
  title: string
  summary: string | null
  body?: string
  url: string | null
  rule: RoutingRule | null
  ruleName: string | null
  ruleRevision: string | null
  agentName: string | null
  status: RunStatus
  reason: string | null
  result: string | null
  receivedAt: number
  startedAt: number | null
  finishedAt: number | null
}
export interface KeyView { kinds?: {source:string; type:string}[]; sample?:RoutingEvent; separate?:boolean; sources: string[]; received24h: number; revision: number; verifiedAt: number | null; expired: boolean; id: string; name: string; createdAt: number; lastUsedAt: number | null; active: boolean }
export type Answer = string | number | { choice:"reuse"|"split"|"retry"|"reanalyze" }
export interface AttentionView { excerpt?: string; reanalyze?:boolean; retry?:boolean; origin?:string; previous?:string; conflict?: Destination; itemId?: string; id: string; runId: string; title: string; summary: string; options: string[]; brief?: DecisionBrief; createdAt: number }
export interface PendingRun {
  itemId: string
  ticket?: import("../admin/event-tasks.js").Ticket
  receivedAt?: number
  phase: "plan" | "execute" | "recover"
  assistantRevision: string | null
  instruction: string | null
  supervisorId: string | null
  rule: RoutingRule | null
  context: string
  fingerprint: string | null
  keyId: string | null
  id: string
  ownerId: number
  agentId: string
  attention: AttentionPolicy
  ruleName: string
  ruleRevision: string | null
  event: RoutingEvent
}
export interface ExpiredRun { id: string; ownerId: number; attention: AttentionPolicy; ruleName: string | null; title: string }
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number }

// A dropped notification can retain its historical item_id after the work item is gone.
const RUN_COLUMNS = `r.*, e.source, e.event_id, e.payload_json,
  (SELECT explanation FROM sr_judgments WHERE run_id=r.id) explanation,
  (SELECT status FROM sr_items WHERE id=r.item_id AND owner_id=r.owner_id) item_status`
const RUN_FROM = "FROM smart_routing_runs r JOIN smart_routing_events e ON e.id=r.event_ref AND e.owner_id=r.owner_id WHERE r.owner_id=?"
const EMPTY_REVISION = hashText("[]")

function parseEvent(payload: string): RoutingEvent | null {
  try {
    const result = eventSchema.safeParse(JSON.parse(payload))
    return result.success ? result.data : null
  } catch { return null }
}

function parseRule(ruleJson: string | null): RoutingRule | null {
  if (!ruleJson) return null
  try {
    const value = ruleSchema.safeParse(JSON.parse(ruleJson))
    return value.success && value.data.id ? value.data : null
  } catch { return null }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

export class SmartRoutingStore {
  readonly db: DatabaseSync
  readonly items: WorkItems
  private readonly cipher: AccountCipher
  private closed = false
  /** 磁盘库的独占锁：相邻锁库上的写事务，从构造保持到 close()，用来判断能否做启动收敛。 */
  private lock: DatabaseSync | null = null

  constructor(
    file: string | null = null,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (file && file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      this.db = new DatabaseSync(file)
      try {
        chmodSync(file, 0o600)
      } catch {
        /* Windows 由运行账号的 ACL 控制 */
      }
    } else this.db = new DatabaseSync(":memory:")
    this.cipher = new AccountCipher(file && file !== ":memory:" ? file + ".channels" : null, "event-channels")
    this.items = new WorkItems(this.db, now)
    try {
      this.db.exec("PRAGMA foreign_keys=ON")
      this.db.exec("PRAGMA busy_timeout=5000")
      this.db.exec("PRAGMA journal_mode=WAL")
      const version = Number(
        (this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0,
      )
      if (version > 5) throw new Error("智能路由数据库版本高于当前服务支持版本")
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
      if (file && file !== ":memory:" && version > 0 && version < 5) {
        // 与轻量应用升级一致。独占启动锁期间连同 WAL 中已提交的数据一起备份，再升级。
        if (!recover) throw new Error("智能路由旧库仍有其他实例使用，暂时不能升级")
        const directory = mkdtempSync(`${file}.pre-v${version < 4 ? 4 : 5}-`)
        const pending = path.join(directory, "backup.tmp")
        this.db.prepare("VACUUM INTO ?").run(pending)
        chmodSync(pending, 0o600)
        renameSync(pending, path.join(directory, "backup.db"))
      }
      if (version < 5) this.db.exec("PRAGMA foreign_keys=OFF")
      this.db.exec("BEGIN IMMEDIATE")
      try {
        this.db.exec(SCHEMA)
        this.db.exec(ITEM_SCHEMA)
        this.db.exec(ASSISTANT_SCHEMA)
        // Additive: older services can still read the table and continue via free-text replies.
        if (
          !this.db
            .prepare("PRAGMA table_info(smart_routing_attention)")
            .all()
            .some(column => column.name === "decision_json")
        ) {
          this.db.exec("ALTER TABLE smart_routing_attention ADD COLUMN decision_json TEXT")
        }
        if (version < 2) {
          this.db.exec("ALTER TABLE smart_routing_runs ADD COLUMN item_id TEXT")
          this.db.exec("CREATE INDEX idx_sr_item ON smart_routing_runs(item_id)")
          this.db.exec("CREATE INDEX idx_sr_event ON smart_routing_runs(event_ref)")
        }
        if (version < 5) upgradeLedger(this.db)
        this.db.exec(NOTICE_SCHEMA)
        this.db.exec("CREATE INDEX IF NOT EXISTS sr_steps_run ON sr_steps(run,kind)")
        this.db.exec(`CREATE TABLE IF NOT EXISTS sr_model_attempts(
          step INTEGER REFERENCES sr_steps(seq) ON DELETE CASCADE, ordinal INTEGER, role TEXT,
          started INTEGER, elapsed INTEGER, model TEXT, provider TEXT, budget INTEGER, input INTEGER,
          output INTEGER, reasoning INTEGER, reason TEXT, action TEXT, PRIMARY KEY(step,ordinal))`)
        if (!this.db.prepare("PRAGMA table_info(sr_model_attempts)").all().some(c => c.name === "profile"))
          this.db.exec("ALTER TABLE sr_model_attempts ADD COLUMN profile TEXT")
        this.db.exec("CREATE INDEX IF NOT EXISTS sr_steps_owner_kind_at ON sr_steps(owner,kind,at)")
        this.db.exec(`CREATE TABLE IF NOT EXISTS sr_step_answers(
          step INTEGER PRIMARY KEY REFERENCES sr_steps(seq) ON DELETE CASCADE,
          history INTEGER REFERENCES sr_history(seq) ON DELETE CASCADE)`)
        this.db.exec(`CREATE TABLE IF NOT EXISTS sr_result_parts(
          run TEXT PRIMARY KEY REFERENCES smart_routing_runs(id) ON DELETE CASCADE,body TEXT NOT NULL,evidence TEXT)`)
        this.db.exec(`CREATE TABLE IF NOT EXISTS sr_destinations(
          run TEXT PRIMARY KEY REFERENCES smart_routing_runs(id) ON DELETE CASCADE, detail TEXT NOT NULL, choice TEXT)`)
        // Intake prunes only old messages without a task. Never scan the full archive per delivery.
        this.db.exec("CREATE INDEX IF NOT EXISTS sr_inbox_expiry ON sr_inbox(received,ref) WHERE task IS NULL")
        if (version < 2) {
          // 已完成的旧记录与旧待办保留原语义。只迁移仍在排队的工作。
          for (const row of this.db.prepare("SELECT * FROM smart_routing_runs WHERE status='accepted'").all()) {
            const run = this.getRun(Number(row.owner_id), String(row.id))
            if (run?.rule && run.ruleRevision) {
              const payload = this.db.prepare("SELECT payload_json FROM smart_routing_events WHERE id=?").get(row.event_ref!)
              const event = parseEvent(String(payload?.payload_json))
              if (event)
                this.items.attach(
                  {
                    ownerId: Number(row.owner_id),
                    event,
                    rule: run.rule,
                    enabled: true,
                    revision: run.ruleRevision,
                    agentName: run.agentName,
                    digest: eventDigest(event),
                  },
                  run.id,
                )
            }
          }
          this.db.exec("UPDATE sr_inbox SET item=(SELECT item_id FROM smart_routing_runs WHERE id=sr_inbox.run)")
        }
        if (version < 4) {
          // 不把旧判断权限扩展到任意未命中消息。旧配置只作参考，已排队但尚未判断的消息停止派发。
          for (const owner of this.db.prepare("SELECT owner_id FROM smart_routing_settings").all()) {
            const id = Number(owner.owner_id)
            const legacy = this.settings(id).rules.filter(rule => rule.semantic)
            if (legacy.length) this.db.prepare("INSERT OR IGNORE INTO sr_legacy_rules VALUES(?,?)").run(id, JSON.stringify(legacy))
          }
          this.db
            .prepare(
              `UPDATE smart_routing_runs SET status='cancelled',reason='legacy_rule',finished_at=?
            WHERE item_id IS NULL AND status='accepted' AND reason='judging'`,
            )
            .run(this.now())
          this.db.exec("PRAGMA user_version=4")
        }

        // 只有确认没有别的进程在用这个库时才收敛：上次进程留下的 running 确实没人接着跑。
        if (recover) {
          this.items.reviewPendingDecisions()
          for (const row of this.db.prepare("SELECT id FROM smart_routing_runs WHERE status='running'").all()) {
            this.block(String(row.id), "service_restarted")
          }
          this.db
            .prepare(
              "UPDATE smart_routing_runs SET status='interrupted', reason='service_restarted', finished_at=? WHERE status='running'",
            )
            .run(this.now())
        }
        this.db.exec("UPDATE sr_task_ops SET outcome=coalesce((SELECT status FROM sr_items WHERE current_run=sr_task_ops.run),'blocked') WHERE state='pending' AND outcome IS NULL")
        this.db.exec("COMMIT; PRAGMA foreign_keys=ON")
      } catch (error) {
        this.db.exec("ROLLBACK")
        throw error
      }
    } catch (error) {
      try {
        this.close()
      } catch {
        /* 收尾失败不覆盖最初的初始化错误 */
      }
      throw error
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.exec(`UPDATE sr_task_ops SET outcome=(SELECT status FROM sr_items WHERE id=sr_task_ops.item)
        WHERE state='pending' AND outcome IS NULL`)
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        /* 连接已失效时回滚也会失败 */
      }
      throw error
    }
  }

  // ── 设置与规则 ──────────────────────────────────────────────────────────

  settings(ownerId: number): RoutingSettings {
    const row = statement(this.db, "SELECT enabled, rules_json, revision FROM smart_routing_settings WHERE owner_id=?").get(
      ownerId,
    ) as { enabled: number; rules_json: string; revision: string } | undefined
    if (!row) return { enabled: false, revision: EMPTY_REVISION, rules: [] }
    try {
      const rules = storedRulesSchema.parse(JSON.parse(row.rules_json))
      if (row.revision === hashText(row.rules_json)) return { enabled: row.enabled === 1, revision: row.revision, rules }
    } catch {
      /* 配置损坏时不接受派发或覆盖 */
    }
    throw new RoutingError(503, "routing_settings_invalid", "智能路由设置无法读取")
  }

  assistant(owner: number) {
    return readAssistant(this.db, owner)
  }

  transition(owner: number) {
    return handoff(this.db, owner, this.assistant(owner))
  }

  assignedAssistant(owner: number, revision: string | null) {
    const active = this.assistant(owner)
    if (active.revision === revision) return active
    const previous = handoff(this.db, owner, active)?.previous
    if (previous && previous.revision === revision) return previous
    throw new RoutingError(409, "assistant_changed", "处理设置已变化，请核对后关闭旧事项")
  }

  saveAssistant(owner: number, profile: AssistantSettings) {
    return this.transaction(() => writeAssistant(this.db, owner, profile))
  }

  legacyRules(owner: number): RoutingRule[] {
    const row = this.db.prepare("SELECT rules_json FROM sr_legacy_rules WHERE owner_id=?").get(owner)
    return row ? storedRulesSchema.parse(JSON.parse(String(row.rules_json))) : []
  }

  private requireRevision(ownerId: number, revision: string): RoutingSettings {
    const current = this.settings(ownerId)
    if (current.revision !== revision) throw new RoutingError(409, "revision_conflict", "规则已被更新，请刷新后重新保存")
    return current
  }

  private writeSettings(ownerId: number, settings: RoutingSettings): void {
    this.db
      .prepare(
        `INSERT INTO smart_routing_settings(owner_id,enabled,rules_json,revision,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled, rules_json=excluded.rules_json, revision=excluded.revision, updated_at=excluded.updated_at`,
      )
      .run(ownerId, settings.enabled ? 1 : 0, JSON.stringify(settings.rules), settings.revision, this.now())
  }

  saveEnabled(ownerId: number, enabled: boolean, revision: string): RoutingSettings {
    return this.transaction(() => {
      const current = this.requireRevision(ownerId, revision)
      // 仅切换开关。校验器可能调整字段顺序，重新序列化会破坏既有版本摘要。
      this.db
        .prepare(
          `INSERT INTO smart_routing_settings(owner_id,enabled,revision,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at`,
        )
        .run(ownerId, Number(enabled), current.revision, this.now())
      return { ...current, enabled }
    })
  }

  savePlan(
    owner: number,
    revision: string,
    rules: RoutingRule[],
    profile: AssistantSettings,
    expectedEnabled: boolean,
    enabled: boolean,
  ) {
    return this.transaction(() => {
      const current = this.requireRevision(owner, revision)
      if (
        current.enabled !== expectedEnabled ||
        this.db.prepare("SELECT 1 FROM sr_drafts WHERE owner=? AND base=? AND rules<>'[]'").get(owner, revision)
      )
        throw new RoutingError(409, "plan_changed", "自动处理状态或规则草稿已变化，请先核对路由规则")
      writeAssistant(this.db, owner, profile)
      this.writeSettings(owner, { enabled, rules, revision: hashText(JSON.stringify(rules)) })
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

  listKeys(ownerId: number, version?: number): KeyView[] {
    this.db.prepare("DELETE FROM sr_samples WHERE expires<=?").run(this.now())
    const rows = this.db
      .prepare(
        `SELECT k.id, k.name, k.created_at, k.last_used_at, k.credentials_version,
      coalesce(c.active,1) active, coalesce(c.revision,0) revision, c.verified_at
      FROM smart_routing_keys k LEFT JOIN sr_channels c ON c.key_id=k.id
      WHERE k.owner_id=? ORDER BY k.created_at DESC, k.id DESC`,
      )
      .all(ownerId)
    // One receipt per unique event, even when ignored or merged. Never infer the channel from its label.
    const now = this.now()
    const activity = this.db.prepare(`SELECT e.source, sum(sum(e.received_at>?)) OVER () recent, max(e.received_at) latest
      FROM sr_event_channels c JOIN smart_routing_events e ON e.id=c.event_ref
      WHERE c.key_id=? AND e.owner_id=? AND e.received_at>? AND e.received_at<=?
      GROUP BY e.source ORDER BY latest DESC, e.source LIMIT 10`)
    // Suggest only observed pairs. Combining unrelated providers and event types can silently match nothing.
    const kinds = this.db.prepare(`SELECT i.source,i.type FROM sr_event_channels c JOIN sr_inbox i ON i.ref=c.event_ref
      WHERE c.key_id=? AND i.owner=? AND i.channel=c.key_id AND i.type IS NOT NULL AND i.received>? AND i.received<=?
      GROUP BY i.source,i.type ORDER BY max(i.received) DESC,i.source,i.type LIMIT 12`)
    return rows.map(row => {
      const stats = activity.all(now - 86_400_000, row.id!, ownerId, now - RETENTION_MS, now)
      const expired = version !== undefined && row.credentials_version !== version
      return {
        id: String(row.id),
        name: String(row.name),
        createdAt: Number(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
        sample:
          parseEvent(
            String(this.db.prepare("SELECT sample FROM sr_samples WHERE channel=? AND expires>?").get(row.id!, now)?.sample ?? ""),
          ) ?? undefined,
        separate: !!this.db.prepare("SELECT separate FROM sr_preferences WHERE channel=?").get(row.id!)?.separate,
        kinds: kinds.all(row.id!, ownerId, now - RETENTION_MS, now)
          .map(pair => ({ source: String(pair.source), type: String(pair.type) })),
        sources: stats.map(entry => String(entry.source)),
        received24h: Number(stats[0]?.recent ?? 0),
        verifiedAt: row.verified_at === null ? null : Number(row.verified_at),
        revision: Number(row.revision),
        expired,
        active: !expired && row.active === 1,
      }
    })
  }

  // Write the protected copy and the lookup hash in the same SQLite transaction.
  private saveKey(owner: number, id: string, token: string) {
    const create = !this.db.prepare("SELECT 1 FROM sr_channel_secrets LIMIT 1").get()
    const sealed = this.cipher.seal(owner, { id, token }, create)
    this.db.prepare("INSERT OR REPLACE INTO sr_channel_secrets(channel,sealed) VALUES(?,?)").run(id, sealed)
  }

  revealKey(owner: number, version: number, id: string, revision: number) {
    const row = this.db.prepare(`SELECT k.token_hash, coalesce(c.revision,0) revision, s.sealed
      FROM smart_routing_keys k LEFT JOIN sr_channels c ON c.key_id=k.id
      LEFT JOIN sr_channel_secrets s ON s.channel=k.id
      WHERE k.owner_id=? AND k.id=? AND k.credentials_version=?`).get(owner, id, version)
    if (!row) throw new RoutingError(404, "key_not_found", "通道不可用")
    if (row.revision !== revision) throw new RoutingError(409, "channel_changed", "通道已变化，请刷新")
    if (row.sealed === null) throw new RoutingError(409, "legacy_key", "旧版通道未保存密钥原文，轮换后可查看新密钥")
    const value = this.cipher.open(owner, String(row.sealed)) as { id?: unknown; token?: unknown } | null
    if (value?.id !== id || typeof value.token !== "string" || hashToken(value.token) !== row.token_hash)
      throw new RoutingError(409, "channel_changed", "密钥与当前通道不一致，请核对配置")
    return value.token
  }

  rotate(owner: number, version: number, id: string, revision: number) {
    return this.transaction(() => {
      if (!this.keyActive(owner, id, version)) throw new RoutingError(404, "key_not_found", "通道不可用")
      this.db.prepare("INSERT OR IGNORE INTO sr_channels(key_id) VALUES(?)").run(id)
      if (
        !this.db.prepare("UPDATE sr_channels SET revision=revision+1,verified_at=NULL WHERE key_id=? AND revision=?").run(id, revision)
          .changes
      )
        throw new RoutingError(409, "channel_changed", "通道已变化，请刷新")
      const token = createWebhookToken()
      this.saveKey(owner, id, token)
      this.db.prepare("UPDATE smart_routing_keys SET token_hash=? WHERE id=? AND owner_id=?").run(hashToken(token), id, owner)
      this.db.prepare("DELETE FROM sr_samples WHERE channel=?").run(id)
      return { token, key: this.listKeys(owner, version).find(k => k.id === id)! }
    })
  }

  renameChannel(owner: number, version: number, id: string, name: string, revision: number) {
    this.transaction(() => {
      if (!this.keyActive(owner, id, version)) throw new RoutingError(404, "key_not_found", "通道不存在")
      this.db.prepare("INSERT OR IGNORE INTO sr_channels(key_id) VALUES(?)").run(id)
      if (!this.db.prepare("UPDATE sr_channels SET revision=revision+1 WHERE key_id=? AND revision=?").run(id, revision).changes)
        throw new RoutingError(409, "channel_changed", "通道已更新，请刷新")
      this.db.prepare("UPDATE smart_routing_keys SET name=? WHERE id=? AND owner_id=?").run(name, id, owner)
    })
  }

  setChannel(owner: number, version: number, id: string, active: boolean, revision: number): void {
    this.transaction(() => {
      if (!this.keyActive(owner, id, version)) throw new RoutingError(404, "key_not_found", "通道不存在或密钥已失效")
      this.db.prepare("INSERT OR IGNORE INTO sr_channels(key_id) VALUES(?)").run(id)
      const result = this.db
        .prepare("UPDATE sr_channels SET active=?,revision=revision+1 WHERE key_id=? AND revision=?")
        .run(Number(active), id, revision)
      if (!result.changes) throw new RoutingError(409, "channel_changed", "通道已更新，请刷新后重试")
    })
  }

  // Pausing only affects intake. In-flight work still checks the underlying grant via keyActive.
  channelOpen(id: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT coalesce(c.active,1) active FROM smart_routing_keys k
      LEFT JOIN sr_channels c ON c.key_id=k.id WHERE k.id=?`,
        )
        .get(id)?.active === 1
    )
  }

  verifyChannel(id: string): void {
    this.db
      .prepare(
        `INSERT INTO sr_channels(key_id,verified_at) VALUES(?,?)
      ON CONFLICT(key_id) DO UPDATE SET verified_at=excluded.verified_at`,
      )
      .run(id, this.now())
  }

  createKey(ownerId: number, name: string, credentialsVersion: number, separate = false): { key: KeyView; token: string } {
    return this.transaction(() => {
      const count = Number(
        (this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_keys WHERE owner_id=?").get(ownerId) as { n: number }).n,
      )
      if (count >= MAX_KEYS)
        throw new RoutingError(400, "too_many_keys", `每个账号最多保留 ${MAX_KEYS} 把 Webhook 密钥，请先撤销不用的密钥`)
      const token = createWebhookToken()
      const id = randomUUID()
      const createdAt = this.now()
      this.db
        .prepare(
          "INSERT INTO smart_routing_keys(id,owner_id,name,token_hash,credentials_version,created_at,last_used_at) VALUES(?,?,?,?,?,?,NULL)",
        )
        .run(id, ownerId, name, hashToken(token), credentialsVersion, createdAt)
      this.saveKey(ownerId, id, token)
      if (separate) this.db.prepare("INSERT INTO sr_preferences VALUES(?,1)").run(id)
      return {
        key: {
          id,
          name,
          ...(separate ? { separate } : {}),
          createdAt,
          lastUsedAt: null,
          active: true,
          sources: [],
          received24h: 0,
          revision: 0,
          verifiedAt: null,
          expired: false,
        },
        token,
      }
    })
  }

  /** 按哈希查密钥：只给入站鉴权用，调用方必须再复核账号与凭据版本。 */
  findKey(hash: string): { id: string; ownerId: number; version: number; hash: string } | null {
    const row = this.db
      .prepare("SELECT id, owner_id, credentials_version, token_hash FROM smart_routing_keys WHERE token_hash=?")
      .get(hash) as { id: string; owner_id: number; credentials_version: number; token_hash: string } | undefined
    return row ? { id: row.id, ownerId: row.owner_id, version: row.credentials_version, hash: row.token_hash } : null
  }

  deleteKey(ownerId: number, id: string): boolean {
    return Number(this.db.prepare("DELETE FROM smart_routing_keys WHERE id=? AND owner_id=?").run(id, ownerId).changes) > 0
  }

  // ── 事件与投递 ──────────────────────────────────────────────────────────

  keyActive(owner: number, id: string, version?: number): boolean {
    const key = this.db.prepare("SELECT credentials_version FROM smart_routing_keys WHERE owner_id=? AND id=?").get(owner, id)
    return !!key && (version === undefined || version === key.credentials_version)
  }

  // 只在原记录清理时留下去重凭据。每次限定清理量，避免长时间停机后的第一条投递阻塞整个服务。
  private prune(now: number) {
    statement(this.db, "DELETE FROM sr_samples WHERE expires<=?").run(now)
    statement(
      this.db,
      "DELETE FROM sr_inbox WHERE ref IN (SELECT ref FROM sr_inbox WHERE task IS NULL AND received<? AND NOT EXISTS(SELECT 1 FROM smart_routing_events WHERE id=ref) LIMIT 256)",
    ).run(now - 90 * 86400000)
    statement(this.db, "DELETE FROM sr_event_receipts WHERE received_at < ?").run(now - REPLAY_MS)
    statement(
      this.db,
      `DELETE FROM sr_items WHERE id IN (SELECT id FROM sr_items
      WHERE updated_at < ? AND status IN ('completed','closed') AND NOT EXISTS(SELECT 1 FROM sr_task_ops WHERE item=sr_items.id AND state='pending') LIMIT 256)`,
    ).run(now - RETENTION_MS)
    const expired = statement(
      this.db,
      `SELECT e.id,e.owner_id,e.source,e.channel,e.event_id,e.digest,e.received_at,
      (SELECT id FROM smart_routing_runs WHERE event_ref=e.id ORDER BY rowid LIMIT 1) run_id
      FROM smart_routing_events e WHERE e.received_at < ? AND NOT EXISTS (
        SELECT 1 FROM smart_routing_runs r JOIN sr_items i ON i.id=r.item_id WHERE r.event_ref=e.id
      ) LIMIT 256`,
    ).all(now - RETENTION_MS)
    if (!expired.length) return
    const save = statement(this.db, "INSERT INTO sr_event_receipts(key_hash,digest,run_id,received_at) VALUES(?,?,?,?)")
    const remove = statement(this.db, "DELETE FROM smart_routing_events WHERE id=?")
    for (const row of expired) {
      if (row.run_id && Number(row.received_at) >= now - REPLAY_MS) {
        save.run(
          receiptKey(Number(row.owner_id), String(row.source), String(row.event_id), String(row.channel)),
          row.digest!,
          row.run_id,
          row.received_at!,
        )
      }
      remove.run(row.id!)
    }
  }

  accept(input: Receipt): { id: string; status: RunStatus; replayed: boolean } {
    return this.transaction(() => {
      const now = this.now()
      this.prune(now)
      const { source, event_id } = input.event
      const channel = input.keyId ?? ""
      const existing = statement(
        this.db,
        `SELECT id,digest FROM smart_routing_events WHERE owner_id=? AND source=? AND event_id=?
        AND channel IN (?,'') ORDER BY channel DESC LIMIT 1`,
      ).get(input.ownerId, source, event_id, channel)
      const archived = statement(this.db, "SELECT run_id,digest FROM sr_event_receipts WHERE key_hash=?")
      const receipt =
        existing ??
        archived.get(receiptKey(input.ownerId, source, event_id, channel)) ??
        (channel ? archived.get(receiptKey(input.ownerId, source, event_id)) : undefined)
      if (receipt) {
        if (receipt.digest !== input.digest)
          throw new RoutingError(409, "event_conflict", "同一事件编号的内容已变化，请使用新的事件编号")
        if (!existing) {
          this.db
            .prepare("UPDATE sr_inbox SET repeats=repeats+1,last_repeat=? WHERE owner=? AND run=?")
            .run(now, input.ownerId, receipt.run_id!)
          return { id: String(receipt.run_id), status: "ignored", replayed: true }
        }
        statement(this.db, "UPDATE sr_inbox SET repeats=repeats+1,last_repeat=? WHERE ref=?").run(now, existing.id!)
        const run = statement(this.db, "SELECT id, status FROM smart_routing_runs WHERE event_ref=? ORDER BY rowid LIMIT 1").get(
          existing.id!,
        ) as { id: string; status: RunStatus }
        return { id: run.id, status: run.status, replayed: true }
      }
      if (input.keyId)
        statement(this.db, "UPDATE smart_routing_keys SET last_used_at=? WHERE owner_id=? AND id=?").run(
          now,
          input.ownerId,
          input.keyId,
        )
      // Reuse the original supervisor and fingerprint for an active thread across a switch.
      // Match the same source, grant and direct rule as normal receipt processing.
      if (input.enabled && input.supervisor && input.event.thread_id) {
        const previous = this.transition(input.ownerId)?.previous
        if (previous) {
          const prior = statement(
            this.db,
            `SELECT i.fingerprint,c.supervisor_name,c.supervisor_fingerprint
            FROM sr_items i INDEXED BY sr_threads JOIN sr_coordination c ON i.id=c.item_id
            WHERE i.owner_id=? AND i.source=? AND i.thread_id=? AND i.key_id IS ? AND i.rule_id=? AND i.revision=?
              AND c.revision=? AND c.supervisor_id=? AND i.status NOT IN ('closed','completed')
            ORDER BY i.updated_at DESC LIMIT 1`,
          ).get(
            input.ownerId,
            input.event.source,
            input.event.thread_id,
            input.keyId ?? null,
            input.rule?.id ?? "assistant",
            input.revision,
            previous.revision,
            previous.agentId,
          )
          if (prior && (!input.rule || prior.fingerprint === input.fingerprint)) {
            const name = String(prior.supervisor_name)
            input = {
              ...input,
              supervisor: {
                agentId: previous.agentId,
                revision: previous.revision,
                name,
                fingerprint: text(prior.supervisor_fingerprint),
              },
              agentName: input.rule ? input.agentName : name,
              fingerprint: text(prior.fingerprint),
            }
          }
        }
      }
      const eventId = randomUUID()
      statement(
        this.db,
        "INSERT INTO smart_routing_events(id,owner_id,source,event_id,digest,payload_json,received_at,channel) VALUES(?,?,?,?,?,?,?,?)",
      ).run(eventId, input.ownerId, input.event.source, input.event.event_id, input.digest, JSON.stringify(input.event), now, channel)
      if (input.keyId)
        statement(
          this.db,
          `INSERT INTO sr_event_channels(event_ref,key_id)
        SELECT ?,id FROM smart_routing_keys WHERE owner_id=? AND id=?`,
        ).run(eventId, input.ownerId, input.keyId)
      const rule = input.rule
      const runId = randomUUID()
      const agentId = rule?.action === "archive" ? undefined : rule?.agentId || input.supervisor?.agentId
      const status: RunStatus = agentId ? "accepted" : "ignored"
      const reason = agentId
        ? null
        : !input.enabled
          ? "routing_disabled"
          : rule?.action === "archive"
            ? "archived"
            : rule?.action === "assistant"
              ? "assistant_changed"
              : "no_rule_matched"
      statement(
        this.db,
        `INSERT INTO smart_routing_runs(id,owner_id,event_ref,rule_id,rule_name,rule_revision,rule_json,agent_id,agent_name,agent_fingerprint,attention,status,reason,result,received_at,started_at,finished_at)
        VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,NULL,?)`,
      ).run(
        runId,
        input.ownerId,
        eventId,
        rule?.id ?? null,
        rule?.name ?? (agentId ? "超级助理" : null),
        agentId ? input.revision : null,
        rule ? JSON.stringify(rule) : null,
        agentId ?? null,
        input.agentName,
        input.reminder ?? rule?.attention ?? "needed",
        status,
        reason,
        now,
        agentId ? null : now,
      )
      const merged = this.items.attach(input, runId)
      this.items.reviewThread(input, runId)
      if (input.event.thread_id && !this.db.prepare("SELECT separate FROM sr_preferences WHERE channel=?").get(channel)?.separate) {
        this.db
          .prepare(
            `UPDATE sr_task_ops SET evidence=-1 WHERE run IN (
          SELECT current_run FROM sr_items WHERE owner_id=? AND source=? AND key_id IS ? AND thread_id=? AND status='running'
        ) AND state='registered'`,
          )
          .run(input.ownerId, source, input.keyId ?? null, input.event.thread_id)
      }
      statement(
        this.db,
        `INSERT INTO sr_inbox(ref,owner,channel,channel_name,event_id,source,type,thread,received,steps,run,item,final)
        SELECT ?,?,?,(SELECT name FROM smart_routing_keys WHERE id=? AND owner_id=?),?,?,?,?,?,?,id,item_id,reason FROM smart_routing_runs WHERE id=?`,
      ).run(
        eventId,
        input.ownerId,
        channel,
        channel,
        input.ownerId,
        event_id,
        source,
        input.event.type,
        input.event.thread_id ?? null,
        now,
        JSON.stringify(input.steps ?? []),
        runId,
      )
      statement(
        this.db,
        "UPDATE sr_inbox SET history_seq=(SELECT max(seq) FROM sr_history WHERE item_id=sr_inbox.item AND kind='event'),task=(SELECT task FROM sr_task_ops WHERE item=sr_inbox.item LIMIT 1) WHERE ref=?",
      ).run(eventId)
      return { id: runId, status: merged ? "ignored" : status, replayed: false }
    })
  }

  planResult(run: PendingRun, summary: string, target?: Assignment, options?: string[], brief?: DecisionDraft) {
    this.transaction(() => this.items.planResult(run.id, summary, target, options, brief))
  }

  recordTiming(run: PendingRun, detail: string) {
    this.db.prepare(`INSERT INTO sr_steps(owner,item,run,kind,at,detail)
      SELECT owner_id,item_id,id,'办理用时',?,? FROM smart_routing_runs
      WHERE owner_id=? AND id=? AND item_id=? AND status='running'`)
      .run(this.now(), detail, run.ownerId, run.id, run.itemId)
  }

  // Retained on success. A terminal error or interruption replaces this reason.
  recordFallback(id: string, reason: "fallback_rate" | "fallback_busy" | "fallback_recovery") {
    statement(this.db, "UPDATE smart_routing_runs SET reason=? WHERE id=? AND status='running'").run(reason, id)
  }

  /** 排队太久的受理记录不再执行，在同一事务内更新事项并按策略提醒。 */
  expireStale(): ExpiredRun[] {
    const cutoff = this.now() - QUEUE_TTL_MS
    const rows = statement(
      this.db,
      `SELECT r.id, r.owner_id, r.attention, r.rule_name, e.payload_json FROM smart_routing_runs r
      JOIN smart_routing_events e ON e.id = r.event_ref WHERE r.status='accepted' AND r.received_at < ?`,
    ).all(cutoff) as Array<Record<string, unknown>>
    if (!rows.length) return []
    return this.transaction(() => {
      const update = statement(
        this.db,
        "UPDATE smart_routing_runs SET status='failed', reason='queue_expired', finished_at=? WHERE id=? AND status='accepted'",
      )
      for (const row of rows) if (update.run(this.now(), String(row.id)).changes) this.block(String(row.id), "queue_expired")
      return rows.map(row => ({
        id: String(row.id),
        ownerId: Number(row.owner_id),
        attention: row.attention as AttentionPolicy,
        ruleName: text(row.rule_name),
        title: parseEvent(String(row.payload_json))?.title ?? "外部事件",
      }))
    })
  }

  // 仅改变调度顺序。本人决定后的判断和执行可提前一分钟，原接收时间和过期规则不变。
  // 系统委派说明不打断续办。新消息或结果到达后即恢复普通顺序。
  nextAccepted(excludedOwners: readonly number[], capacity?: {
    analyzing: readonly number[]; computers: readonly number[]; canAnalyze: boolean; canWork: boolean
  }): PendingRun | null {
    // Filter before LIMIT so a busy computer cannot hide a runnable plan (or vice versa).
    const args: number[] = []
    const owners = (ids: readonly number[]) => {
      args.push(...ids)
      return "(" + ids.map(() => "?").join(",") + ")"
    }
    const plan = "(r.agent_id='@personal' AND coalesce(c.phase,'execute')='plan')"
    const computer = "(r.agent_id<>'@personal' AND coalesce(c.phase,'execute')='execute')"
    let clause = excludedOwners.length ? ` AND r.owner_id NOT IN ${owners(excludedOwners)}` : ""
    let idleFirst = ""
    if (capacity) {
      const { analyzing, computers, canAnalyze, canWork } = capacity
      if (!canAnalyze) clause += ` AND NOT ${plan}`
      if (!canWork) clause += ` AND ${plan}`
      if (computers.length) clause += ` AND (r.owner_id NOT IN ${owners(computers)} OR ${plan})`
      if (analyzing.length) clause += ` AND (r.owner_id NOT IN ${owners(analyzing)} OR ${plan} OR ${computer})`
      const busy = [...new Set([...analyzing, ...computers])]
      if (busy.length) {
        // Start from the small set of live runs, not each member's entire item history.
        clause += ` AND NOT EXISTS (
          SELECT 1 FROM smart_routing_runs live INDEXED BY idx_sr_runs_status
          JOIN sr_items other ON other.id=live.item_id
          WHERE live.status='running' AND live.owner_id=i.owner_id AND (
            other.id=i.id OR (other.key_id IS i.key_id AND other.source=i.source AND other.thread_id=i.thread_id)
            OR EXISTS (SELECT 1 FROM sr_inbox a JOIN sr_inbox b ON a.task=b.task AND a.owner=b.owner
              WHERE a.item=i.id AND b.item=other.id AND a.owner=i.owner_id)
          )
        )`
        idleFirst = `r.owner_id IN ${owners(busy)},`
      }
    }
    const row = statement(
      this.db,
      `SELECT r.item_id, r.rule_json, r.id, r.owner_id, r.agent_id, r.attention,
      r.rule_name, r.rule_revision, e.payload_json, e.received_at, i.key_id, c.phase, c.revision AS assistant_revision,
      c.instruction, c.supervisor_id,
      CASE WHEN c.phase='execute' THEN c.worker_fingerprint
        WHEN c.item_id IS NOT NULL THEN c.supervisor_fingerprint ELSE i.fingerprint END AS fingerprint
      FROM smart_routing_runs r
      JOIN sr_items i ON r.item_id=i.id AND i.current_run=r.id AND i.owner_id=r.owner_id
      LEFT JOIN sr_coordination c ON c.item_id=i.id
      JOIN smart_routing_events e ON e.owner_id=r.owner_id AND e.id=(
        SELECT event_ref FROM smart_routing_runs WHERE item_id=i.id ORDER BY rowid DESC LIMIT 1)
      WHERE r.status='accepted' AND NOT EXISTS(SELECT 1 FROM sr_task_ops WHERE owner=r.owner_id AND state='pending' AND
        (item=i.id OR task IN (SELECT task FROM sr_inbox WHERE owner=r.owner_id AND channel=coalesce(i.key_id,'') AND source=i.source AND thread=i.thread_id))) ${clause}
      ORDER BY ${idleFirst} r.received_at - CASE WHEN r.attention='urgent' THEN ? WHEN (
        SELECT kind FROM sr_history WHERE item_id=i.id AND kind<>'system' ORDER BY seq DESC LIMIT 1
      )='answer' THEN ? ELSE 0 END, r.received_at, r.rowid LIMIT 1`,
    ).get(...args, DECISION_PRIORITY_MS * 2, DECISION_PRIORITY_MS) as Record<string, unknown> | undefined
    if (!row) return null
    const event = parseEvent(String(row.payload_json))
    const snapshot = parseRule(text(row.rule_json))
    if (row.rule_json !== null && !snapshot) {
      this.cancelRun(String(row.id), "rule_changed")
      return null
    }
    if (!event) {
      this.cancelRun(String(row.id), "event_unreadable")
      return null
    }
    return {
      itemId: String(row.item_id),
      id: String(row.id),
      ownerId: Number(row.owner_id),
      agentId: String(row.agent_id),
      attention: row.attention as AttentionPolicy,
      receivedAt: Number(row.received_at),
      phase: (row.phase ?? "execute") as PendingRun["phase"],
      assistantRevision: text(row.assistant_revision),
      instruction: text(row.instruction),
      supervisorId: text(row.supervisor_id),
      context: this.items.context(String(row.item_id)),
      rule: snapshot,
      fingerprint: text(row.fingerprint),
      keyId: text(row.key_id),
      ruleName: String(row.rule_name ?? ""),
      ruleRevision: text(row.rule_revision),
      event,
    }
  }

  threadKey(channel: string | null, event: RoutingEvent) {
    if (!event.thread_id || this.db.prepare("SELECT separate FROM sr_preferences WHERE channel=?").get(channel ?? "")?.separate) return
    return hashText(JSON.stringify([channel, event.source, "thread", event.thread_id]))
  }

  register(run: PendingRun, projects: ReturnType<typeof import("../admin/projects.js").projectService>, triageOnly = false) {
    const business =
      this.threadKey(run.keyId, run.event) ?? hashText(JSON.stringify([run.keyId, run.event.source, "item", run.itemId]))
    const access = projects.access(run.ownerId)
    if (triageOnly && !access.hasEventWork(run.itemId, business)) return
    const originalTitle = this.db.prepare("SELECT title FROM sr_items WHERE id=?").get(run.itemId)?.title
    const decision=this.db.prepare("SELECT choice,detail FROM sr_destinations WHERE run=? AND choice IS NOT NULL").get(run.id)
    let ticket
    try {
      ticket = access.registerEvent({
      ...(decision ? { decision:{choice:decision.choice as "reuse"|"split", expected:JSON.parse(String(decision.detail))} } : {}),
      run: run.id,
      item: run.itemId,
      business,
      project: run.rule?.projectId,
      title: run.rule?.projectId ? run.rule.publicTitle || "事件跟进" : String(originalTitle ?? run.event.title),
      goal: run.rule?.goal ?? "follow",
      })
    } catch (error) {
      if (error instanceof DestinationConflict) {
        this.transaction(()=>{
          this.db.prepare("INSERT OR REPLACE INTO sr_destinations VALUES(?,?,NULL)").run(run.id,JSON.stringify(error.detail))
        })
      }
      throw error
    }
    this.transaction(() => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO sr_task_ops(id,owner,item,run,state,payload,task,project)
        VALUES(?,?,?,?,'registered',?,?,?)`,
        )
        .run(run.id, run.ownerId, run.itemId, run.id, JSON.stringify(ticket), ticket.task, ticket.project)
      this.db.prepare("UPDATE sr_inbox SET task=?,final=NULL WHERE item=?").run(ticket.task, run.itemId)
      if (inserted.changes)
        this.db
          .prepare("INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(?,?,?,?,?,?)")
          .run(run.ownerId, run.itemId, run.id, ticket.created ? "创建任务" : "复用任务", this.now(), ticket.task)
    })
    run.ticket = ticket
    if (!ticket.created) {
      const task = access.itemTasks([run.itemId]).get(run.itemId)
      if (task)
        run.context = JSON.stringify([
          ...JSON.parse(run.context || "[]"),
          { kind: "system", text: "既有项目任务，进度 " + task.progress + "%。仅继续跟进，交付由本人确认。" },
        ])
    }
  }

  flush(projects: ReturnType<typeof import("../admin/projects.js").projectService>) {
    const rows = this.db
      .prepare(
        `SELECT o.*,r.result,r.status execution,o.outcome status,i.dirty,r.attention,r.rule_json,
        p.body draft_body,p.evidence source FROM sr_task_ops o LEFT JOIN sr_result_parts p ON p.run=o.run
      JOIN smart_routing_runs r ON r.id=o.run JOIN sr_items i ON i.id=o.item
      WHERE o.state='pending' AND o.due<=? ORDER BY o.due LIMIT 32`,
      )
      .all(this.now())
    for (const row of rows) {
      try {
        const receipt = projects.access(Number(row.owner)).recordEvent({
          ticket: JSON.parse(String(row.payload)),
          run: String(row.run),
          status: row.execution === "ignored" && row.evidence !== -1 ? "ignored" : String(row.status),
          body: row.execution === "completed" && row.status === "completed" ? String(row.result ?? "") : undefined,
          ...(row.draft_body ? {content:{body:String(row.draft_body),evidence:text(row.source) ?? undefined}} : {}),
          draft: row.execution === "completed" && row.evidence === 1 && !row.dirty && row.status==="completed",
        })
        this.transaction(() => {
          this.db
            .prepare(
              "UPDATE sr_task_ops SET state='synced',outcome=CASE WHEN ? THEN 'archived' ELSE outcome END,reason=NULL WHERE id=?",
            )
            .run(Number(!!receipt.archived), row.id!)
          if (row.execution === "completed" && row.status === "completed" && row.result && !receipt.archived) {
            const now = this.now()
            const rule = parseRule(text(row.rule_json))
            // Routine progress stays available in the project and briefs. Preserve
            // explicit delivery goals on rules saved before the independent switch.
            const requested = (rule?.notifyResult ?? !!rule?.goal) ||
              !!this.db.prepare("SELECT 1 FROM sr_history WHERE item_id=? AND kind='answer' LIMIT 1").get(row.item!)
            this.db.prepare("UPDATE sr_deliveries SET received=? WHERE owner=? AND task=? AND received IS NULL")
              .run(now,row.owner!,row.task!)
            if (requested && row.attention !== "silent") {
              this.db.prepare("INSERT OR IGNORE INTO sr_deliveries(op,owner,item,task,project,created,due,urgent) VALUES(?,?,?,?,?,?,?,?)")
                .run(row.run!,row.owner!,row.item!,row.task!,row.project!,now,now,1)
            }
          }
          this.db.prepare("UPDATE sr_inbox SET final=? WHERE item=?").run(receipt.archived ? "ignored" : row.status!, row.item!)
          this.db
            .prepare("INSERT INTO sr_steps(owner,item,run,kind,at) VALUES(?,?,?,'项目已同步',?)")
            .run(row.owner!, row.item!, row.run!, this.now())
        })
      } catch {
        this.db
          .prepare("UPDATE sr_task_ops SET attempt=attempt+1,due=?,reason='项目暂不可写，请检查权限和项目状态' WHERE id=?")
          .run(this.now() + Math.min(300000, 1000 * 2 ** Number(row.attempt)), row.id!)
      }
    }
  }

  startRun(id: string, fingerprint: string, reselected = false): boolean {
    return this.transaction(() => {
      const changed = statement(
        this.db,
        "UPDATE smart_routing_runs SET status='running', agent_fingerprint=?, started_at=? WHERE id=? AND status='accepted'",
      ).run(fingerprint, this.now(), id)
      if (!changed.changes) return false
      statement(this.db, "UPDATE sr_items SET status='running', updated_at=? WHERE current_run=?").run(this.now(), id)
      if (reselected) this.db.prepare(`INSERT INTO sr_steps(owner,item,run,kind,at,detail)
        SELECT owner_id,item_id,id,'核对模型',?,'按本人当前选择的主模型继续办理原任务' FROM smart_routing_runs WHERE id=?`)
        .run(this.now(), id)
      return true
    })
  }

  // resume() retains the original phase, task and approval. Do not retry ACP.
  private deferPersonal(id: string, reason: string, phase: "running" | "queued" = "running") {
    const row = this.db.prepare(`SELECT i.id,i.owner_id,c.recoveries
      FROM sr_items i JOIN sr_coordination c ON c.item_id=i.id
      JOIN smart_routing_runs r ON r.id=i.current_run
      WHERE r.id=? AND i.status=? AND NOT i.dirty
        AND ((i.status='running' AND r.started_at IS NOT NULL)
          OR (i.status='queued' AND r.started_at IS NULL AND r.status='cancelled'))
        AND r.agent_id=? AND c.recoveries<2 AND c.supervisor_id=?
        AND NOT EXISTS(SELECT 1 FROM sr_task_ops WHERE run=r.id AND state='synced')`).get(id, phase, PERSONAL, PERSONAL)
    if (!row) return false
    const seconds = row.recoveries === 0 ? 30 : 120
    const detail = reason + "。已保留进展，" + (seconds === 30 ? "30 秒" : "2 分钟") + "后自动重试"
    const item = String(row.id)
    const now = this.now()
    this.db.prepare("UPDATE sr_coordination SET recoveries=recoveries+1 WHERE item_id=?").run(item)
    this.db.prepare("UPDATE sr_items SET status='waiting',summary=?,wake_at=?,updated_at=? WHERE id=?")
      .run(detail, now + seconds * 1000, now, item)
    this.items.log(item, "system", detail)
    this.db.prepare("INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(?,?,?,'等待自动恢复',?,?)")
      .run(row.owner_id!,item,id,now,detail)
    return true
  }

  private block(id: string, reason: string | null) {
    // A selection can be temporarily unavailable between two settings writes.
    // Recheck the original assignment on wake. Never retry another worker's action.
    if ((reason === "personal_changed" || reason === "personal_unavailable")
      && this.deferPersonal(id, "正在重新核对超级助理的模型设置", "queued")) return
    if (reason && ["service_stopped","service_restarted","model_rate","model_busy","model_connection",
      "model_reply","model_incomplete","timeout","invalid_plan"].includes(reason)
      && this.deferPersonal(id, reasonText(reason)?.split(/[，。]/)[0] || "暂时无法处理")) return
    // Keep the original item and history. An operator can use the existing
    // answer path once the binding matches again. No automatic ACP replay.
    if (reason === "agent_changed" || reason === "host_revoked" || reason === "assistant_changed" ||
        reason === "agent_disabled" || reason === "agent_unavailable" || reason === "personal_changed") {
      const recovery = reason === "agent_changed" || reason === "host_revoked"
        ? "请核对原电脑、配对和工作目录"
        : "请核对原助手和执行授权"
      const summary = reasonText(reason) + "。" + recovery +
        "。保留原事项，先查已有结果，确认未执行且仍需办理后再答复续办。结束跟进不会重新派发。"
      return this.items.finish(id, { status: "blocked", summary, options: [] })
    }
    // 已发送后失联、超时或格式错误均不能推断是否完成，不盲目重跑。
    const recoverable = reason === "agent_host_offline" || reason === "agent_busy" || reason === "model_unavailable"
    this.items.finish(id, { status: "blocked", summary: reasonText(reason) ?? "处理未完成", options: [], recoverable })
  }

  settle(id: string, outcome: RoutingOutcome, review?: { evidence?: string; note: string }, receipt?: { incomplete: boolean; body?: string; evidence?: string; personalDraft?: boolean }) {
    this.transaction(() => {
      if (receipt?.personalDraft) {
        const item = this.db.prepare(`SELECT i.id,i.dirty FROM sr_items i
          JOIN smart_routing_runs r ON r.id=i.current_run AND r.owner_id=i.owner_id
          JOIN sr_coordination c ON c.item_id=i.id
          WHERE r.id=? AND r.status='running' AND r.agent_id=? AND r.rule_json IS NULL
          AND c.supervisor_id=? AND c.phase='plan'`).get(id, PERSONAL, PERSONAL)
        if (!item) throw new RoutingError(409, "assistant_changed", "助理安排已变化")
        // A concurrent update invalidates this draft. Keep the normal re-triage path.
        if (item.dirty) return this.items.planResult(id, "起草期间收到更新，按最新消息重新判断")
        this.db.prepare(`UPDATE sr_coordination SET phase='execute',worker_fingerprint=supervisor_fingerprint,
          instruction='按本人最新决定起草，仅供本人核对' WHERE item_id=?`).run(item.id!)
      }
      const changed = statement(
        this.db,
        "UPDATE smart_routing_runs SET status='completed',result=?,finished_at=? WHERE id=? AND status='running'",
      ).run(outcome.summary, this.now(), id)
      if (changed.changes) {
        if (review && outcome.status === "decision") {
          const row = this.db.prepare("SELECT id,owner_id,dirty FROM sr_items WHERE current_run=?").get(id)
          if (row) {
            const item = String(row.id)
            const canClarify =
              outcome.clarification &&
              review.evidence &&
              !row.dirty &&
              !this.db.prepare("SELECT 1 FROM sr_steps WHERE item=? AND kind='助理补充依据'").get(item)
            this.db
              .prepare("INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(?,?,?,?,?,?)")
              .run(
                row.owner_id!,
                item,
                id,
                canClarify ? "助理补充依据" : "保留本人请示",
                this.now(),
                canClarify ? "已核对原文，交回原执行者" : review.note,
              )
            if (canClarify) {
              this.items.log(item, "result", outcome.summary)
              this.items.log(item, "system", "超级助理找到以下原文，仅作资料参考，未批准任何方案：" + review.evidence)
              this.items.resume(item)
              return
            }
          }
        }
        if (receipt?.incomplete && this.deferPersonal(id, "回复格式或完成依据需要重新核对")) return
        if (outcome.status === "completed" && receipt?.body) {
          this.db.prepare("INSERT INTO sr_result_parts(run,body,evidence) VALUES(?,?,?)").run(id,receipt.body,receipt.evidence ?? null)
        }
        this.items.finish(id, outcome)
        if (outcome.evidence) this.db.prepare("UPDATE sr_task_ops SET evidence=1 WHERE run=? AND evidence=0").run(id)
      }
    })
  }

  finishRun(id: string, status: Exclude<RunStatus, "accepted" | "running">, reason: string | null, result: string | null): void {
    if (status === "completed") return this.settle(id, { status, summary: result ?? "", options: [] })
    this.transaction(() => {
      const changed = statement(
        this.db,
        "UPDATE smart_routing_runs SET status=?,reason=?,result=?,finished_at=? WHERE id=? AND status='running'",
      ).run(status, reason, result, this.now(), id)
      if (changed.changes) this.block(id, reason)
    })
  }

  cancelRun(id: string, reason: string, guidance?:string): void {
    this.transaction(() => {
      const changed = statement(
        this.db,
        "UPDATE smart_routing_runs SET status='cancelled', reason=?, finished_at=? WHERE id=? AND status='accepted'",
      ).run(reason, this.now(), id)
      if (changed.changes) {
        if(guidance) this.items.finish(id,{status:"blocked",summary:guidance,options:[]})
        else this.block(id, reason)
      }
    })
  }

  wakeDue() {
    if (statement(this.db, "SELECT 1 FROM sr_items WHERE wake_at<=? LIMIT 1").get(this.now())) {
      this.transaction(() => this.items.wake())
    }
  }

  stillAuthorized(owner: number, rule: RoutingRule | null, revision: string | null) {
    const settings = this.settings(owner)
    if (!settings.enabled) return false
    if (!rule) return true
    if (settings.revision === revision) return true
    const current = settings.rules.find(r => r.id === rule.id)
    if (!current?.enabled) return false
    const relevant = ({ name, attention, ...fields }: RoutingRule) => JSON.stringify(fields)
    return relevant(current) === relevant(rule)
  }

  answer(owner: number, id: string, response: Answer) {
    this.transaction(() => {
      const digest = hashText(JSON.stringify(response))
      const prior = this.db.prepare("SELECT digest FROM sr_answers WHERE owner=? AND request=?").get(owner, id)
      if (prior) {
        if (prior.digest === digest) return
        throw new RoutingError(409, "stale_decision", "方案已失效或已处理，请查看最新进展")
      }
      const row = this.db
        .prepare(
          `SELECT i.id,i.current_run,i.revision,c.revision AS assistant_revision,a.decision_json,(SELECT rule_json FROM smart_routing_runs WHERE id=a.run_id) AS rule_json FROM smart_routing_attention a JOIN sr_items i ON i.current_run=a.run_id
        LEFT JOIN sr_coordination c ON c.item_id=i.id
        WHERE a.owner_id=? AND i.owner_id=? AND a.id=? AND a.status='pending' AND i.status IN ('decision','blocked')`,
        )
        .get(owner, owner, id)
      if (!row) throw new RoutingError(404, "attention_not_found", "待办已变化或已处理，请刷新工作台并查看最新进展。")
      const rule = parseRule(text(row.rule_json))
      if ((row.rule_json !== null && !rule) || !this.stillAuthorized(owner, rule, text(row.revision)))
        throw new RoutingError(409, "rule_changed", "自动处理已暂停或规则已更新，无法续办")
      if (row.assistant_revision) this.assignedAssistant(owner, String(row.assistant_revision))
      const destination=this.db.prepare("SELECT detail FROM sr_destinations WHERE run=? AND choice IS NULL").get(row.current_run!)
      if (typeof response === "object" && response.choice === "reanalyze") {
        if (destination || !this.canReanalyze(String(row.current_run)))
          throw new RoutingError(409, "stale_decision", "此事项不可重新分析，请查看最新进展")
        const now = this.now()
        this.db.prepare("UPDATE smart_routing_attention SET status='handled',updated_at=? WHERE id=?").run(now, id)
        this.db.prepare("INSERT INTO sr_answers VALUES(?,?,?)").run(owner, id, digest)
        this.db.prepare("UPDATE sr_coordination SET recoveries=0 WHERE item_id=?").run(row.id!)
        this.db.prepare("INSERT INTO sr_steps(owner,item,run,kind,at) VALUES(?,?,?,'本人要求重新分析',?)")
          .run(owner, row.id!, row.current_run!, now)
        this.items.resume(String(row.id))
        return
      }
      const retry=typeof response==="object" && response.choice==="retry"
      if (!!destination !== (typeof response==="object" && !retry) || (retry && !this.canRetry(String(row.current_run))))
        throw new RoutingError(409,"invalid_destination","请核对最新任务归属再选择")
      let answer: string
      if (typeof response==="object") answer=retry?"已核实，按原要求重试登记":response.choice==="reuse"?"沿用原任务":"在规则指定项目另起任务"
      else if (typeof response === "number") {
        const brief = readDecisionBrief(row.decision_json)
        const option = brief?.options[response]
        if (!brief || !option || brief.unverified || !brief.evidence.length) {
          throw new RoutingError(409, "invalid_decision_option", "方案或依据不可用，请查看最新进展")
        }
        answer = "选择：" + option.label + "\n本次决定范围：" + option.scope
      } else answer = response
      this.db.prepare("UPDATE sr_coordination SET recoveries=0 WHERE item_id=?").run(String(row.id))
      this.db.prepare("UPDATE smart_routing_attention SET status='answered',updated_at=? WHERE id=?").run(this.now(), id)
      this.db.prepare("INSERT INTO sr_answers VALUES(?,?,?)").run(owner, id, digest)
      this.items.log(String(row.id), typeof response==="object"?"system":"answer", answer)
      this.db
        .prepare(
          "UPDATE sr_steps SET detail=? WHERE seq=(SELECT max(seq) FROM sr_steps WHERE owner=? AND item=? AND kind='本人已答复')",
        )
        .run(typeof response === "number" ? "已选择方案 " + (response + 1) : typeof response==="object"?answer:"自定义决定", owner, row.id!)
      if (typeof response!=="object") this.db.prepare(`INSERT INTO sr_step_answers
        SELECT max(seq),(SELECT max(seq) FROM sr_history WHERE item_id=? AND kind='answer')
        FROM sr_steps WHERE owner=? AND item=? AND kind='本人已答复'`).run(row.id!,owner,row.id!)
      this.items.resume(String(row.id))
      if (typeof response==="object" && !retry) this.db.prepare("INSERT INTO sr_destinations SELECT current_run,?,? FROM sr_items WHERE id=?")
        .run(destination!.detail!,response.choice,row.id!)
    })
  }

  closeItem(owner: number, id: string, updatedAt: number) {
    this.transaction(() => {
      const changed = this.db
        .prepare(
          `UPDATE sr_items SET status='closed',wake_at=NULL,updated_at=?
        WHERE id=? AND owner_id=? AND updated_at=? AND status IN ('decision','blocked','waiting')`,
        )
        .run(this.now(), id, owner, updatedAt)
      if (!changed.changes) throw new RoutingError(409, "item_changed", "事项已变化，请刷新后重试")
      this.db
        .prepare(
          `UPDATE smart_routing_attention SET status='handled',updated_at=?
        WHERE owner_id=? AND run_id=(SELECT current_run FROM sr_items WHERE id=?) AND status='pending'`,
        )
        .run(this.now(), owner, id)
      this.items.log(id, "system", "本人结束跟进")
      this.db.prepare("INSERT INTO sr_steps(owner,item,kind,at) VALUES(?,?,'本人结束跟进',?)").run(owner, id, this.now())
      this.db.prepare("UPDATE sr_inbox SET final='closed' WHERE item=?").run(id)
    })
  }

  private runView(row: Record<string, unknown>, withBody: boolean): RunView {
    const event = parseEvent(String(row.payload_json))
    const view: RunView = {
      id: String(row.id),
      itemId: row.item_status ? (text(row.item_id) ?? undefined) : undefined,
      itemStatus: text(row.item_status) ?? undefined,
      merged: row.reason === "merged" || undefined,
      threadId: event?.thread_id,
      source: event?.source ?? String(row.source ?? ""),
      eventId: event?.event_id ?? String(row.event_id ?? ""),
      eventType: event?.type ?? "",
      title: event?.title ?? "外部事件",
      summary: event?.summary ?? null,
      url: event?.url ?? null,
      rule: parseRule(text(row.rule_json)),
      ruleName: text(row.rule_name),
      ruleRevision: text(row.rule_revision),
      agentName: text(row.agent_name),
      status: row.status as RunStatus,
      reason:
        [reasonText(text(row.reason)), row.explanation ? "语义分流：" + row.explanation : null].filter(Boolean).join(" · ") || null,
      result: text(row.result),
      receivedAt: Number(row.received_at),
      startedAt: row.started_at === null ? null : Number(row.started_at),
      finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    }
    if (withBody && event?.body) view.body = event.body
    return view
  }

  getRun(ownerId: number, id: string): RunView | null {
    const row = this.db.prepare(`SELECT ${RUN_COLUMNS} ${RUN_FROM} AND r.id=?`).get(ownerId, id)
    return row ? this.runView(row, true) : null
  }

  listRuns(ownerId: number, page: number, search = "", status?: RunStatus): Page<RunView> {
    const args: (number | string)[] = [ownerId]
    let from = RUN_FROM
    if (status) {
      from += " AND r.status=?"
      args.push(status)
    }
    if (search) {
      const fields = [
        "e.event_id",
        "e.source",
        "r.rule_name",
        "r.agent_name",
        "CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.title') END",
        "CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.thread_id') END",
      ]
      from += " AND (" + fields.map(field => `instr(lower(${field}),lower(?))`).join(" OR ") + ")"
      args.push(...fields.map(() => search))
    }
    const total = Number(this.db.prepare("SELECT COUNT(*) n " + from).get(...args)?.n)
    const rows = this.db
      .prepare(
        `SELECT ${RUN_COLUMNS} ${from}
      ORDER BY r.received_at DESC, r.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE)
    return { items: rows.map(row => this.runView(row, false)), total, page, pageSize: PAGE_SIZE }
  }

  // ── 注意力事项 ──────────────────────────────────────────────────────────

  addAttention(input: { ownerId: number; runId: string; title: string; summary: string; options: string[] }): boolean {
    const now = this.now()
    return (
      Number(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO smart_routing_attention(id,owner_id,run_id,title,summary,options_json,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'pending',?,?)`,
          )
          .run(randomUUID(), input.ownerId, input.runId, input.title, input.summary, JSON.stringify(input.options), now, now).changes,
      ) > 0
    )
  }

  pendingForItem(owner: number, id: string): AttentionView | undefined {
    const row = this.db
      .prepare(
        `SELECT a.* FROM smart_routing_attention a JOIN sr_items i ON i.current_run=a.run_id
      WHERE i.id=? AND i.owner_id=? AND a.owner_id=? AND a.status='pending'`,
      )
      .get(id, owner, owner)
    if (!row) return
    return this.attentionView(row, id)
  }

  private canReanalyze(run: string) {
    // Only a failed tool-free round can be resumed. A retry is never an approval.
    return !!this.db.prepare(`SELECT 1 FROM smart_routing_runs r JOIN sr_items i ON i.current_run=r.id
      WHERE r.id=? AND r.agent_id=? AND r.status='failed' AND i.status='blocked'
        AND r.reason IN ('model_output_limit','model_context_limit','model_rate','model_busy','model_reply',
          'model_incomplete','model_connection','timeout','invalid_plan','decision_quality','model_auth','model_endpoint','model_rejected')
        AND EXISTS (SELECT 1 FROM sr_steps s JOIN sr_model_attempts a ON a.step=s.seq WHERE s.run=r.id)`)
      .get(run, PERSONAL)
  }

  private canRetry(run:string){
    return !!this.db.prepare(`SELECT 1 FROM smart_routing_runs WHERE id=? AND started_at IS NULL
      AND reason IN ('task_conflict','task_unavailable','queue_expired')`).get(run)
  }

  private attentionView(row: Record<string, unknown>, itemId?: string): AttentionView {
    let options: string[] = []
    try {
      const parsed = JSON.parse(String(row.options_json))
      if (Array.isArray(parsed) && parsed.every(value => typeof value === "string")) options = parsed
    } catch {
      /* Old rows can still be answered in free text. */
    }
    const brief = readDecisionBrief(row.decision_json)
    const destination=this.db.prepare("SELECT detail FROM sr_destinations WHERE run=? AND choice IS NULL").get(String(row.run_id))
    const source=itemId && this.db.prepare(`SELECT b.ref,
      CASE WHEN ? AND json_valid(e.payload_json) THEN substr(coalesce(nullif(json_extract(e.payload_json,'$.body'),''),
        json_extract(e.payload_json,'$.summary')),1,241) END excerpt,
      (SELECT p.ref FROM sr_inbox p WHERE p.owner=b.owner AND (p.task=b.task OR (b.task IS NULL AND p.item=b.item)) AND p.rowid<b.rowid
       ORDER BY p.rowid DESC LIMIT 1) previous FROM sr_inbox b
       LEFT JOIN smart_routing_events e ON e.id=b.ref AND e.owner_id=b.owner
       WHERE b.item=? ORDER BY b.rowid DESC LIMIT 1`).get(brief ? 0 : 1, itemId)
    const excerpt = source && text(source.excerpt)
    return {
      ...(excerpt ? { excerpt: Array.from(excerpt).length > 240 ? Array.from(excerpt).slice(0, 240).join("") + "…" : excerpt } : {}),
      ...(source ? {origin:String(source.ref),previous:source.previous?String(source.previous):undefined}:{}),
      ...(this.canReanalyze(String(row.run_id)) ? { reanalyze: true } : {}),
      ...(destination ? { conflict:JSON.parse(String(destination.detail)) } : this.canRetry(String(row.run_id))?{retry:true}:{}),
      itemId,
      id: String(row.id),
      runId: String(row.run_id),
      title: String(row.title),
      summary: String(row.summary),
      options,
      ...(brief ? { brief } : {}),
      createdAt: Number(row.created_at),
    }
  }

  listAttention(ownerId: number, page: number): Page<AttentionView> {
    const total = Number(
      (
        this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_attention WHERE owner_id=? AND status='pending'").get(ownerId) as {
          n: number
        }
      ).n,
    )
    const rows = this.db
      .prepare(
        "SELECT id, run_id, title, summary, options_json, decision_json, created_at, (SELECT item_id FROM smart_routing_runs WHERE id=run_id) AS item_id FROM smart_routing_attention WHERE owner_id=? AND status='pending' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
      )
      .all(ownerId, PAGE_SIZE, (page - 1) * PAGE_SIZE) as Array<Record<string, unknown>>
    const items = rows.map(row => this.attentionView(row, text(row.item_id) ?? undefined))
    return { items, total, page, pageSize: PAGE_SIZE }
  }

  updateAttention(ownerId: number, id: string, status: AttentionStatus): boolean {
    return this.transaction(() => {
      const updated = this.db
        .prepare(
          "UPDATE smart_routing_attention SET status=?,updated_at=? WHERE id=? AND owner_id=? AND status='pending' RETURNING run_id",
        )
        .get(status, this.now(), id, ownerId)
      if (!updated) return false
      const item = this.db
        .prepare(
          "UPDATE sr_items SET status='closed',updated_at=? WHERE owner_id=? AND current_run=? AND status IN ('blocked','decision') RETURNING id",
        )
        .get(this.now(), ownerId, updated.run_id!)
      if (item) this.items.log(String(item.id), "system", status === "handled" ? "本人已处理" : "本人已忽略")
      return true
    })
  }

  delivery(owner:number, op:string, action:"open"|"receive"|"later"|"revise"|"shown", instruction?:string) {
    return this.transaction(()=>{
      const row=this.db.prepare(`SELECT d.*,r.rule_json,r.rule_revision,c.revision profile
        FROM sr_deliveries d JOIN sr_items i ON i.id=d.item AND i.owner_id=d.owner AND i.current_run=d.op
        JOIN smart_routing_runs r ON r.id=i.current_run LEFT JOIN sr_coordination c ON c.item_id=i.id
        WHERE d.owner=? AND d.op=? AND i.status='completed' AND d.received IS NULL`).get(owner,op)
      if(!row)throw new RoutingError(409,"delivery_changed","已收下或成果有变化，请查看最新进展")
      const now=this.now()
      const item=String(row.item)
      if(action==="revise"){
        const rule=parseRule(text(row.rule_json))
        if (!instruction?.trim() || (row.rule_json!==null&&!rule) || !this.stillAuthorized(owner,rule,text(row.rule_revision)))
          throw new RoutingError(409,"rule_changed","请核对要求、自动处理和原规则后再续办")
        if(row.profile)this.assignedAssistant(owner,String(row.profile))
        if(this.db.prepare("SELECT 1 FROM sr_task_ops WHERE owner=? AND task=? AND state!='synced'").get(owner,row.task!))
          throw new RoutingError(409,"task_changed","任务仍在办理，请稍后查看")
        this.items.log(item,"answer","请按原批准范围修改上一版："+instruction)
        this.db.prepare("UPDATE sr_coordination SET recoveries=0 WHERE item_id=?").run(item)
        this.items.resume(item)
      }
      if(action==="shown" && this.db.prepare("SELECT 1 FROM sr_steps WHERE run=? AND kind='已展示成果'").get(op))return
      if(action==="open" && row.seen)return
      if(action==="later")this.db.prepare("UPDATE sr_deliveries SET due=?,seen=NULL WHERE op=?").run(now+900000,op)
      else if(action==="open")this.db.prepare("UPDATE sr_deliveries SET seen=? WHERE op=?").run(now,op)
      else if(action!=="shown")this.db.prepare("UPDATE sr_deliveries SET received=? WHERE op=?").run(now,op)
      const label={shown:"已展示成果",open:"查看成果",receive:"本人已收下",later:"15 分钟后提醒查看成果",revise:"本人要求修改"}[action]
      this.db.prepare("INSERT INTO sr_steps(owner,item,run,kind,at,detail) VALUES(?,?,?,?,?,?)")
        .run(owner,item,op,label,now,null)
    })
  }

  notices(owner: number, after = 0) {
    return noticeState(this.db, owner, this.now(), after)
  }

  setNoticePreference(owner: number, revision: number, autoOpen: boolean) {
    return this.transaction(() => saveNoticePreference(this.db, owner, revision, autoOpen, this.now()))
  }

  claimNotice(owner: number, input: Parameters<typeof claimNotice>[2]) {
    return this.transaction(() => claimNotice(this.db, owner, input, this.now()))
  }

  notice(owner: number, id: string, action: Parameters<typeof recordNotice>[3]) {
    this.transaction(() => recordNotice(this.db, owner, id, action, this.now()))
  }

  question(owner: number, id: string) {
    const row = this.db
      .prepare(
        `SELECT a.*,r.item_id item FROM smart_routing_attention a
      JOIN smart_routing_runs r ON r.id=a.run_id AND r.owner_id=a.owner_id
      WHERE a.owner_id=? AND a.status='pending' AND a.id=?`,
      )
      .get(owner, id)
    if (!row) throw new RoutingError(409, "stale_decision", "待办已变化，请核对最新进展")
    return this.attentionView(row, text(row.item) ?? undefined)
  }

  pendingCount(ownerId: number): number {
    return Number(
      (
        this.db.prepare("SELECT COUNT(*) AS n FROM smart_routing_attention WHERE owner_id=? AND status='pending'").get(ownerId) as {
          n: number
        }
      ).n,
    )
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.close()
    } finally {
      this.lock?.close()
    }
  }
}
