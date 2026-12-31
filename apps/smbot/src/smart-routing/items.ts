import { analysisStats } from "./telemetry.js"
import { statement } from "./statements.js"
import { PERSONAL, type Assignment, type Supervisor } from "./assistant.js"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { readDecisionBrief, type DecisionBrief, type DecisionDraft } from "./decision.js"
import { PAGE_SIZE, RETENTION_MS, RoutingError, type RoutingOutcome, type RoutingEvent, type RoutingRule } from "./models.js"

// 事项独立于执行轮次。写方法均由 SmartRoutingStore 在同一 SQLite 事务内调用。
export const ITEM_SCHEMA = `
CREATE TABLE IF NOT EXISTS sr_items (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, source TEXT NOT NULL, thread_id TEXT,
  key_id TEXT, rule_id TEXT, revision TEXT NOT NULL, fingerprint TEXT,
  title TEXT NOT NULL, agent_name TEXT, rule_name TEXT NOT NULL,
  status TEXT NOT NULL, updated_at REAL NOT NULL, wake_at REAL, summary TEXT,
  event_count INTEGER NOT NULL DEFAULT 1, checks INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0, current_run TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sr_threads ON sr_items(owner_id, source, thread_id, key_id, rule_id, revision);
CREATE INDEX IF NOT EXISTS sr_finished ON sr_items(updated_at) WHERE status IN ('completed','closed');
CREATE INDEX IF NOT EXISTS sr_due ON sr_items(wake_at);
CREATE INDEX IF NOT EXISTS sr_current ON sr_items(current_run);
CREATE INDEX IF NOT EXISTS sr_recent ON sr_items(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS sr_updated ON sr_items(updated_at, id DESC);
CREATE TABLE IF NOT EXISTS sr_history (
  seq INTEGER PRIMARY KEY, item_id TEXT NOT NULL REFERENCES sr_items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, text TEXT NOT NULL, at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS sr_history_kind ON sr_history(item_id,kind,seq);
CREATE INDEX IF NOT EXISTS sr_history_item ON sr_history(item_id,seq);
`

export interface Receipt {
  ownerId: number
  event: RoutingEvent
  steps?: { name: string; reason: string }[]
  digest: string
  enabled: boolean
  rule: RoutingRule | null
  revision: string
  agentName: string | null
  keyId?: string
  fingerprint?: string | null
  legacyFingerprint?: string
  confirmedPersonal?: boolean
  reminder?: RoutingRule["attention"]
  supervisor?: Supervisor
}
const ITEM_COLUMNS = `id,title,source,thread_id AS threadId,agent_name AS agentName,rule_name AS ruleName,
  status,updated_at AS updatedAt,wake_at AS wakeAt,summary,event_count AS eventCount`

export const ITEM_FILTERS = ["all", "following", "decision", "blocked", "completed", "closed"] as const
type ItemFilter = typeof ITEM_FILTERS[number]
const REVIEW_UPDATE = "事项有新消息，原方案已失效。请打开「进展」核对最新消息，再填写自定义决定。"

export class WorkItems {
  constructor(
    private db: DatabaseSync,
    private now: () => number,
  ) {}

  list(owner: number, page: number, filter: ItemFilter = "all", search = "") {
    // 汇总始终覆盖本人保留的全部事项。筛选只影响列表和分页，避免翻页时指标跳变。
    const counts = { queued: 0, running: 0, waiting: 0, decision: 0, blocked: 0, completed: 0, closed: 0 }
    let nextWakeAt: number | null = null
    let messages = 0
    const groups = this.db
      .prepare(
        `SELECT status,count(*) n,min(wake_at) wake,sum(event_count) messages
      FROM sr_active_items AS sr_items WHERE owner_id=? GROUP BY status`,
      )
      .all(owner)
    for (const row of groups) {
      messages += Number(row.messages)
      const status = String(row.status)
      if (Object.hasOwn(counts, status)) counts[status as keyof typeof counts] = Number(row.n)
      if (status === "waiting" && row.wake != null) nextWakeAt = Number(row.wake)
    }
    const sources = this.db
      .prepare(
        `SELECT source,count(*) AS count FROM sr_active_items AS sr_items WHERE owner_id=?
      GROUP BY source ORDER BY count DESC, source LIMIT 4`,
      )
      .all(owner)
    const all = Object.values(counts).reduce((sum, n) => sum + n, 0)
    const following = counts.queued + counts.running + counts.waiting
    // 每件事项只按最后更新时间计一次。用同一个时间锚点，避免时区和客户端时钟影响分桶。
    const asOf = this.now()
    // Count distinct inbound messages, including those that never opened a work item.
    const intake = this.db
      .prepare(
        `SELECT count(*) received, count(DISTINCT source) sources
      FROM smart_routing_events WHERE owner_id=? AND received_at>? AND received_at<=?`,
      )
      .get(owner, asOf - 86_400_000, asOf)
    const hours = this.db
      .prepare(
        `SELECT CAST((? - updated_at) / 3600000 AS INTEGER) AS age,
      sum(status='completed') AS completed, sum(status='closed') AS closed,
      sum(status IN ('running','queued','waiting')) AS following,
      sum(status='blocked') AS blocked, sum(status='decision') AS decision
      FROM sr_active_items AS sr_items WHERE owner_id=? AND updated_at>? AND updated_at<=? GROUP BY age ORDER BY age`,
      )
      .all(asOf, owner, asOf - RETENTION_MS, asOf)
    const recent = this.db
      .prepare(
        `SELECT id,title,source,status,updated_at AS updatedAt FROM sr_active_items AS sr_items
      WHERE owner_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 8`,
      )
      .all(owner)
    let total = filter === "all" ? all : filter === "following" ? following : counts[filter]
    const statuses = filter === "all" ? [] : filter === "following" ? ["queued", "running", "waiting"] : [filter]
    let where = statuses.length ? ` AND status IN (${statuses.map(() => "?").join(",")})` : ""
    const args = [owner, ...statuses]
    if (search) {
      if (/^#\d+$/.test(search)) {
        where+=" AND (title||' ') GLOB ?"
        args.push("*"+search+"[^0-9]*")
      } else {
      where += " AND (instr(lower(title),lower(?)) OR instr(lower(source),lower(?)) OR instr(lower(agent_name),lower(?)))"
      args.push(search, search, search)
      }
      total = Number(this.db.prepare(`SELECT count(*) n FROM sr_active_items AS sr_items WHERE owner_id=?${where}`).get(...args)?.n)
    }
    const items = this.db
      .prepare(
        `SELECT ${ITEM_COLUMNS}, EXISTS(
      SELECT 1 FROM smart_routing_attention a
      WHERE a.run_id=sr_items.current_run AND a.owner_id=sr_items.owner_id AND a.status='pending'
    ) AS hasAttention FROM sr_active_items AS sr_items WHERE owner_id=?${where} ORDER BY
      CASE WHEN status IN ('completed','closed') THEN 1 ELSE 0 END, updated_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE)
      .map((item): Record<string, SQLOutputValue | boolean> => ({ ...item, hasAttention: item.hasAttention === 1 }))
    const decisions = counts.decision ? this.db.prepare(`
      SELECT i.id,i.title,i.source,i.agent_name agentName,a.created_at createdAt,a.summary,a.decision_json,
        r.attention='urgent' urgent
      FROM sr_active_items i JOIN smart_routing_runs r ON r.id=i.current_run AND r.owner_id=i.owner_id
      JOIN smart_routing_attention a ON a.run_id=r.id AND a.owner_id=i.owner_id AND a.status='pending'
      WHERE i.owner_id=? AND i.status='decision' ORDER BY urgent DESC,a.created_at,i.id LIMIT 3
    `).all(owner).map(({ decision_json, urgent, ...row }) => {
      const brief = readDecisionBrief(decision_json)
      return { ...row, urgent: !!urgent, question: brief?.question, recommendation: brief?.recommendation }
    }) : []
    return {
      items,
      page,
      total,
      pageSize: PAGE_SIZE,
      overview: { analysis: analysisStats(this.db, owner, asOf), decisions, intake, counts, all, following, nextWakeAt, sources, messages, asOf, hours, recent },
    }
  }

  detail(owner: number, id: string) {
    const item = this.db.prepare(`SELECT ${ITEM_COLUMNS} FROM sr_items WHERE owner_id=? AND id=?`).get(owner, id)
    if (!item) throw new RoutingError(404, "item_not_found", "事项不存在")
    return { item, history: this.history(id, 100) }
  }

  // 进展与模型上下文都保留原始要求、最近结果，以及最近决定和该决定对应的问题。
  private history(id: string, limit: number, context = false) {
    const value = context
      ? `CASE WHEN seq=(
      SELECT max(seq) FROM sr_history WHERE item_id=$id AND kind='event'
    ) THEN '本次外部事件，原文见外部事件字段' ELSE text END`
      : "text"
    return statement(
      this.db,
      `SELECT kind,${value} AS text,at FROM sr_history WHERE item_id=$id AND seq IN (
      SELECT seq FROM (SELECT seq FROM sr_history WHERE item_id=$id ORDER BY seq DESC LIMIT $limit)
      UNION SELECT min(seq) FROM sr_history WHERE item_id=$id
      UNION SELECT max(seq) FROM sr_history WHERE item_id=$id AND kind='result'
      UNION SELECT max(seq) FROM sr_history WHERE item_id=$id AND kind='answer'
      UNION SELECT max(seq) FROM sr_history WHERE item_id=$id AND kind='result'
        AND seq<(SELECT max(seq) FROM sr_history WHERE item_id=$id AND kind='answer')
    ) ORDER BY seq`,
    ).all({ $id: id, $limit: limit })
  }

  context(id: string): string {
    // nextAccepted 单独传递最新事件全文，避免误判为再次投递。
    const rows = this.history(id, 12, true)
    if (rows.length < 2) return ""
    return JSON.stringify(
      rows.map(row => ({ ...row, text: String(row.text).length > 1500 ? String(row.text).slice(0, 1500) + "…（已截断）" : row.text })),
    )
  }

  log(id: string, kind: "event" | "answer" | "result" | "system", text: string) {
    statement(this.db, "INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)").run(id, kind, text, this.now())
  }

  // 每次新投递都更换待办编号，旧页面不能用旧依据回答。保留原问题与选项供进展回查。
  private invalidateDecision(id: string, runId: string) {
    const now = this.now()
    statement(
      this.db,
      `INSERT OR IGNORE INTO sr_answers SELECT owner_id,id,'expired' FROM smart_routing_attention WHERE run_id=? AND status='pending'`,
    ).run(runId)
    const changed = statement(
      this.db,
      `UPDATE smart_routing_attention SET id=?,summary=?,options_json='[]',decision_json=NULL,updated_at=?
      WHERE run_id=? AND status='pending'`,
    ).run(randomUUID(), REVIEW_UPDATE, now, runId)
    if (changed.changes) statement(this.db, "UPDATE sr_items SET summary=? WHERE id=?").run(REVIEW_UPDATE, id)
  }

  // 兼容旧库中已经收到补充消息的待决事项。按历史顺序判断，同毫秒消息也能识别。
  reviewPendingDecisions() {
    const rows = statement(
      this.db,
      `SELECT i.id,i.current_run FROM sr_items i
      JOIN smart_routing_attention a ON a.run_id=i.current_run
      WHERE i.status='decision' AND a.status='pending' AND a.summary<>?
      AND (SELECT kind FROM sr_history WHERE item_id=i.id ORDER BY seq DESC LIMIT 1)='event'`,
    ).all(REVIEW_UPDATE)
    for (const row of rows) this.invalidateDecision(String(row.id), String(row.current_run))
  }

  reviewThread({ ownerId, event, keyId }: Receipt, runId: string) {
    if (!event.thread_id || this.db.prepare("SELECT separate FROM sr_preferences WHERE channel=?").get(keyId ?? "")?.separate) return
    const rows = this.db
      .prepare(
        `SELECT id,current_run FROM sr_items WHERE owner_id=? AND source=? AND thread_id=? AND key_id IS ?
      AND status='decision' AND id IS NOT (SELECT item_id FROM smart_routing_runs WHERE id=?)`,
      )
      .all(ownerId, event.source, event.thread_id, keyId ?? null, runId)
    for (const row of rows) {
      this.invalidateDecision(String(row.id), String(row.current_run))
      this.log(String(row.id), "system", "同一线索另有更新，请先核对执行记录：" + event.event_id)
    }
  }

  attach(input: Receipt, runId: string) {
    const { event, rule, ownerId, revision, keyId = null, fingerprint = null } = input
    const { supervisor } = input
    if (rule?.action === "archive" || (!supervisor && (!rule || rule.action === "assistant"))) return false
    // 真正规则只使用 UUID。保留固定的内部来源，让未匹配的同一工单沿用其原始事项。
    const ruleId = rule?.id ?? "assistant"
    // A verified member may continue an old personal thread after changing
    // model. ACP and other members' threads remain bound to their original target.
    // 避免 SQLite 为 ORDER BY 选择 sr_recent，导致新工单逐条扫描该成员全部事项。
    const existing =
      event.thread_id && !this.db.prepare("SELECT separate FROM sr_preferences WHERE channel=?").get(keyId ?? "")?.separate
        ? statement(
            this.db,
            `SELECT i.id,i.status,i.current_run FROM sr_items i INDEXED BY sr_threads
      LEFT JOIN sr_coordination c ON c.item_id=i.id
      WHERE i.owner_id=? AND i.source=? AND i.thread_id=? AND i.key_id IS ? AND i.rule_id=? AND i.revision=?
      AND (i.fingerprint IS ? OR i.fingerprint=? OR
        (?=1 AND c.supervisor_id=? AND length(i.fingerprint)=64 AND i.fingerprint NOT GLOB '*[^0-9a-f]*'))
      AND c.revision IS ? AND i.status!='closed' AND NOT (i.status='completed' AND EXISTS(
        SELECT 1 FROM sr_inbox WHERE item=i.id AND (task IS NOT NULL OR final='ignored'))) ORDER BY i.updated_at DESC LIMIT 1`,
          ).get(ownerId, event.source, event.thread_id, keyId, ruleId, revision, fingerprint, input.legacyFingerprint ?? null, Number(!!input.confirmedPersonal), PERSONAL, supervisor?.revision ?? null)
        : undefined
    const id = existing ? String(existing.id) : randomUUID()
    statement(this.db, "UPDATE smart_routing_runs SET item_id=? WHERE id=?").run(id, runId)
    let merged = false
    if (!existing) {
      statement(
        this.db,
        `INSERT INTO sr_items(id,owner_id,source,thread_id,key_id,rule_id,revision,fingerprint,title,
        agent_name,rule_name,status,updated_at,current_run) VALUES(?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`,
      ).run(
        id,
        ownerId,
        event.source,
        event.thread_id ?? null,
        keyId,
        ruleId,
        revision,
        fingerprint,
        event.title,
        input.agentName,
        rule?.name ?? "超级助理",
        this.now(),
        runId,
      )
    } else {
      // A new urgent fact raises the priority of the existing thread, even when
      // it only invalidates an open decision. Never promote a silent thread.
      if (input.reminder === "urgent") {
        statement(this.db,"UPDATE smart_routing_runs SET attention='urgent' WHERE id=? AND attention IN ('needed','first')").run(existing.current_run!)
      }
      if (existing.status === "decision") this.invalidateDecision(id, String(existing.current_run))
      const dispatch = existing.status === "waiting" || existing.status === "completed"
      // 等待期间收到新消息，唤醒正在跟进的执行者，不改回最初的接收者。
      if (existing.status === "waiting") {
        statement(
          this.db,
          `UPDATE smart_routing_runs SET (agent_id,agent_name)=
          (SELECT agent_id,agent_name FROM smart_routing_runs WHERE id=?) WHERE id=?`,
        ).run(String(existing.current_run), runId)
      }
      statement(
        this.db,
        `UPDATE sr_items SET event_count=event_count+1,updated_at=?,wake_at=NULL,
        dirty=(status='running'),status=CASE WHEN ? THEN 'queued' ELSE status END,
        current_run=CASE WHEN ? THEN ? ELSE current_run END WHERE id=?`,
      ).run(this.now(), Number(dispatch), Number(dispatch), runId, id)
      if (!dispatch) {
        merged = true
        statement(this.db, "UPDATE smart_routing_runs SET status='ignored', reason='merged', finished_at=? WHERE id=?").run(
          this.now(),
          runId,
        )
      }
    }
    if (supervisor && (!existing || existing.status === "completed")) {
      statement(
        this.db,
        `INSERT OR REPLACE INTO sr_coordination(item_id,revision,supervisor_id,supervisor_name,
        supervisor_fingerprint,phase,worker_fingerprint) VALUES(?,?,?,?,?,?,?)`,
      ).run(
        id,
        supervisor.revision,
        supervisor.agentId,
        supervisor.name,
        supervisor.fingerprint,
        rule && rule.action !== "assistant" ? "execute" : "plan",
        fingerprint,
      )
      statement(this.db, "UPDATE sr_items SET agent_name=? WHERE id=?").run(input.agentName, id)
    }
    this.log(
      id,
      "event",
      [event.title, event.summary, event.body, event.url, event.data && JSON.stringify(event.data)].filter(Boolean).join("\n"),
    )
    return merged
  }

  // 取当前负责人的快照，事件则取最新一条。合并进来的消息不能改变下一轮的执行者。
  resume(id: string, target?: { agentId: string; name: string }) {
    const runId = randomUUID()
    const inserted = statement(
      this.db,
      `INSERT INTO smart_routing_runs(id,owner_id,item_id,event_ref,rule_id,rule_name,
      rule_revision,rule_json,agent_id,agent_name,attention,status,received_at)
      SELECT ?,r.owner_id,r.item_id,(SELECT event_ref FROM smart_routing_runs WHERE item_id=? ORDER BY rowid DESC LIMIT 1),
        r.rule_id,r.rule_name,r.rule_revision,r.rule_json,coalesce(?,r.agent_id),coalesce(?,r.agent_name),r.attention,'accepted',?
      FROM smart_routing_runs r JOIN sr_items i ON i.current_run=r.id WHERE i.id=?`,
    ).run(runId, id, target?.agentId ?? null, target?.name ?? null, this.now(), id)
    if (!inserted.changes) throw new RoutingError(409, "item_expired", "事项上下文已过期")
    statement(
      this.db,
      `UPDATE sr_items SET current_run=?,agent_name=coalesce(?,agent_name),status='queued',summary=NULL,
      dirty=0,wake_at=NULL,updated_at=? WHERE id=?`,
    ).run(runId, target?.name ?? null, this.now(), id)
  }

  // 判断期间有新消息时，旧方案失效。在同一事项内重新判断，避免忽略掉迟到的更新。
  planResult(runId: string, summary: string, target?: Assignment, options?: string[], brief?: DecisionDraft) {
    const row = statement(this.db, "SELECT id,dirty FROM sr_items WHERE current_run=? AND status='running'").get(runId)
    if (!row) return
    const id = String(row.id)
    const ignored = !target && !options && !brief && !row.dirty
    statement(this.db, "UPDATE smart_routing_runs SET status=?,result=?,finished_at=? WHERE id=?").run(
      ignored ? "ignored" : "completed",
      summary,
      this.now(),
      runId,
    )
    if (ignored) {
      // Preserve the reason in the run and the disposition in the message index
      // even if the transient item is removed. Do not close an existing project.
      statement(this.db, "UPDATE sr_inbox SET final='ignored' WHERE item=? AND task IS NULL").run(id)
    }
    if (row.dirty) {
      this.log(id, "system", "判断期间收到更新，按最新消息重新判断")
      this.resume(id)
    } else if (target) {
      this.log(id, "system", summary)
      // Self-handling keeps the intake grant when the member changes the primary.
      statement(this.db, `UPDATE sr_coordination SET phase='execute',
        worker_fingerprint=CASE WHEN supervisor_id=? AND supervisor_id=? THEN supervisor_fingerprint ELSE ? END,
        instruction=? WHERE item_id=?`).run(
        PERSONAL, target.agentId, target.fingerprint,
        target.instruction,
        id,
      )
      this.resume(id, target)
    } else if (options || brief) {
      this.finish(runId, { status: "decision", summary, options: options ?? [], brief })
    } else if (
      this.db.prepare("SELECT 1 FROM sr_task_ops WHERE run=?").get(runId) ||
      statement(this.db, "SELECT 1 FROM sr_history WHERE item_id=? AND kind IN ('answer','result') LIMIT 1").get(id)
    ) {
      // 本人选择不处理，或已完成的工单又来了一条无须跟进的消息。保留既有处理历史。
      this.finish(runId, { status: "completed", summary, options: [] })
    } else {
      // 首次判断无需处理的消息只留投递记录。
      statement(this.db, "DELETE FROM sr_items WHERE id=?").run(id)
    }
  }

  recover(runId: string, summary: string): boolean {
    const row = this.db
      .prepare(
        `SELECT i.id,i.agent_name,c.supervisor_id,c.supervisor_name FROM sr_items i
      JOIN sr_coordination c ON c.item_id=i.id WHERE i.current_run=? AND c.phase='execute' AND c.recoveries<2`,
      )
      .get(runId)
    if (!row) return false
    const id = String(row.id)
    this.log(id, "result", String(row.agent_name ?? "助手") + " 受阻：" + summary)
    this.log(id, "system", "交回超级助理重新安排")
    this.db.prepare("UPDATE sr_coordination SET phase='recover',recoveries=recoveries+1 WHERE item_id=?").run(id)
    this.resume(id, { agentId: String(row.supervisor_id), name: String(row.supervisor_name) })
    return true
  }

  finish(runId: string, outcome: RoutingOutcome) {
    const row = this.db
      .prepare(
        `SELECT i.*,r.attention FROM sr_items i JOIN smart_routing_runs r ON r.id=i.current_run
      WHERE i.current_run=?`,
      )
      .get(runId)
    if (!row) return
    const id = String(row.id)
    let { status, summary } = outcome
    const delay = outcome.checkAfterMinutes ?? 0
    if (status === "waiting" && (Number(row.checks) >= 12 || !Number.isInteger(delay) || delay < 1 || delay > 1440)) {
      status = "blocked"
      summary = "复查已达上限或时间无效，请确认后续安排。\n" + summary
    }
    if (outcome.recoverable && status === "blocked" && this.recover(runId, summary)) return
    const brief = status === "decision" && outcome.brief ? this.decisionBrief(id, outcome.brief) : undefined
    const choices = status === "decision" && outcome.options.length ? "\n可选方案：" + outcome.options.join(" / ") : ""
    const history = brief
      ? [
          brief.question,
          summary,
          ...(brief.background ? ["事情经过：" + brief.background, "已核查：" + brief.analysis, "暂缓影响：" + brief.defer] : []),
          "请你决定的原因：" + brief.whyYou,
          "助理建议：" + brief.recommendation,
          ...brief.options.map(
            option => option.label + " · 收益：" + option.benefit + " · 代价：" + option.tradeoff + " · 批准范围：" + option.scope,
          ),
          ...brief.evidence.map(source => "依据摘录：" + source.quote),
        ].join("\n")
      : summary + choices
    this.log(id, "result", history)
    if (row.dirty && (status === "completed" || status === "waiting")) {
      this.log(id, "system", "处理期间收到更新，合并后继续")
      this.resume(id)
      return
    }
    const waiting = status === "waiting"
    this.db
      .prepare(`UPDATE sr_items SET status=?,summary=?,updated_at=?,wake_at=?,checks=checks+?,dirty=0 WHERE id=?`)
      .run(status, summary, this.now(), waiting ? this.now() + delay * 60_000 : null, Number(waiting), id)
    if (waiting) this.log(id, "system", `${delay} 分钟后复查`)
    if (status === "decision" || status === "blocked") {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO smart_routing_attention(id,owner_id,run_id,title,summary,options_json,decision_json,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'pending',?,?)`,
        )
        .run(
          randomUUID(),
          Number(row.owner_id),
          runId,
          `${row.rule_name}：${row.title}`.slice(0, 160),
          summary,
          JSON.stringify(outcome.options),
          brief ? JSON.stringify(brief) : null,
          this.now(),
          this.now(),
        )
      if (row.dirty && status === "decision") this.invalidateDecision(id, runId)
    }
  }

  private decisionBrief(id: string, draft: DecisionDraft): DecisionBrief {
    const source = statement(
      this.db,
      `SELECT kind,at FROM sr_history
      WHERE item_id=? AND kind IN ('event','result') AND instr(text,?)>0 ORDER BY seq DESC LIMIT 1`,
    )
    const quotes = [...new Set(draft.evidence)]
    const evidence: DecisionBrief["evidence"] = []
    for (const quote of quotes) {
      const entry = source.get(id, quote)
      if (entry?.kind === "event" || entry?.kind === "result") evidence.push({ quote, kind: entry.kind, at: Number(entry.at) })
    }
    return { ...draft, evidence, unverified: evidence.length < quotes.length }
  }

  wake() {
    const rows = this.db.prepare("SELECT id FROM sr_items WHERE status='waiting' AND wake_at<=? LIMIT 50").all(this.now())
    for (const row of rows) {
      const recovery = this.db.prepare(
        `INSERT INTO sr_steps(owner,item,run,kind,at,detail)
         SELECT owner_id,id,current_run,'自动恢复',?,'到期，重新核对授权'
         FROM sr_items i WHERE id=? AND EXISTS (
           SELECT 1 FROM sr_steps s WHERE s.owner=i.owner_id AND s.item=i.id AND s.run=i.current_run AND s.kind='等待自动恢复'
         )`,
      ).run(this.now(), row.id!)
      this.log(String(row.id), "system", recovery.changes ? "到期，重新核对授权并尝试自动恢复" : "到期复查")
      this.resume(String(row.id))
    }
  }
}
