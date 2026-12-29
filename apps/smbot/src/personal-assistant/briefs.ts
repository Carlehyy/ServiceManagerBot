import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import type { Projects } from "../admin/projects.js"
import { RETENTION_MS } from "../smart-routing/models.js"

// Same calendar as the assistant activity view. No dependence on the host timezone.
const hour = 3_600_000
const dateOf = (ms: number) => new Date(ms + 8 * hour).toISOString().slice(0, 10)
const kind = z.enum(["morning", "evening"])
type Kind = z.infer<typeof kind>
export const briefAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("settings"), revision: z.int().nonnegative(), automatic: z.boolean(), mine: z.boolean() }),
  z.strictObject({ action: z.literal("save"), day: z.iso.date(), kind, revision: z.int().nonnegative() }),
])
const item = z.object({
  id: z.uuid(), title: z.string(), state: z.string(), answer: z.string(), result: z.string(),
  created: z.number(), updated: z.number(),
})
const task = z.object({
  taskId: z.uuid(), projectId: z.uuid(), title: z.string(), project: z.string(), assignee: z.string(),
  progress: z.int().min(0).max(100), due: z.string(), start: z.string(), milestone: z.boolean(),
  blocked: z.boolean(), cancelled: z.boolean(), phase: z.string(), reason: z.string(), latest: z.string(),
  created: z.number(), updated: z.number(),
})
const row = z.object({ task: task.optional(), items: z.array(item) })
type Row = z.infer<typeof row>
const snapshot = z.object({ at: z.number(), rows: z.array(row), truncated: z.boolean() })
type Snapshot = z.infer<typeof snapshot>
const states: Record<string, string> = {
  queued: "排队中", running: "处理中", waiting: "待复查", decision: "等我决定", blocked: "受阻",
  completed: "助理已处理", closed: "事项已关闭",
}

export function scheduled(now: number) {
  const day = dateOf(now)
  const weekday = new Date(day).getUTCDay()
  const time = (now - Date.parse(day)) / hour + 8
  if (!weekday || weekday === 6 || time < 9) return
  return { day, kind: time >= 18 ? "evening" as const : "morning" as const }
}

function unfinished(t: Row["task"]) {
  return t && !t.cancelled && t.progress < 100 && !["terminated", "closed"].includes(t.phase)
}
function pending(r: Row) {
  return r.items.some(i => !["助理已处理", "事项已关闭"].includes(i.state))
}
function prioritize(r: Row, day: string) {
  const t = r.task
  if (r.items.some(i => i.state === "等我决定")) return 0
  if (t?.blocked || r.items.some(i => i.state === "受阻")) return 1
  if (unfinished(t) && t?.due && t.due <= day) return 2
  if (pending(r)) return 3
  if (t?.milestone && unfinished(t)) return 4
  if (t || r.items.some(i => i.answer)) return 5
  return 6
}

// Task identity beats titles. An item linked at noon still matches its morning entry.
function compare(rows: Row[], baseline: Snapshot | undefined, day: string, updates: Set<string>) {
  const prior = new Map<string, Row>()
  for (const r of baseline?.rows ?? []) {
    if (r.task) prior.set(r.task.taskId, r)
    for (const i of r.items) prior.set(i.id, r)
  }
  return rows.map(r => {
    const t = r.task
    const before = (t && prior.get(t.taskId)) ?? r.items.map(i => prior.get(i.id)).find(Boolean)
    const active = unfinished(t) || pending(r)
    const future = t?.milestone && t.due > day && unfinished(t)
    const since = r.items.reduce((at, i) => Math.min(at, i.created), t?.created ?? Infinity)
    const group = baseline
      ? before ? "原计划" : since > baseline.at ? "临时新增" : "计划外"
      : future ? "后续里程碑" : active && dateOf(since) < day ? "前日遗留" : "当日事项"
    const next = !active ? "" : prioritize(r, day) === 0 ? "请本人决定"
      : t?.blocked || r.items.some(i => i.state === "受阻") ? "核实阻碍"
      : t?.phase === "paused" ? "确认恢复时间" : future ? "跟进里程碑"
      : t?.due && t.due < day && unfinished(t) ? "已逾期，核实原因与新期限" : "继续跟进"
    const changed = (t && updates.has(t.taskId)) || r.items.some(i => updates.has(i.id))
    return { ...r, group, next, changed, before: before?.task && before.task.taskId === t?.taskId
      ? { progress: before.task.progress, due: before.task.due } : undefined }
  })
}

export class DailyBriefs {
  constructor(private db: DatabaseSync, private projects: (id: number) => Pick<Projects, "briefTasks">,
    private identity: (id: number) => string | undefined, private now = () => Date.now()) {
    db.exec(`CREATE TABLE IF NOT EXISTS sr_brief_preferences(
      member INTEGER PRIMARY KEY, owner TEXT NOT NULL, revision INTEGER NOT NULL, automatic INTEGER NOT NULL, mine INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sr_briefs(
      member INTEGER NOT NULL, owner TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, snapshot TEXT NOT NULL,
      PRIMARY KEY(member,owner,day,kind));`)
  }

  private settings(id: number) {
    const owner = this.identity(id)
    if (!owner) throw Error("member_unavailable")
    const p = this.db.prepare("SELECT * FROM sr_brief_preferences WHERE member=? AND owner=?").get(id, owner)
    return { owner, revision: Number(p?.revision ?? 0), automatic: p?.automatic === 1, mine: p?.mine === 1 }
  }

  private collect(id: number, mine: boolean) {
    const raw = this.db
      .prepare(
        `SELECT i.id,i.title,i.status,i.updated_at,i.summary,
      (SELECT at FROM sr_history WHERE item_id=i.id ORDER BY seq LIMIT 1) created,
      (SELECT text FROM sr_history WHERE item_id=i.id AND kind='answer' ORDER BY seq DESC LIMIT 1) answer
      FROM sr_active_items i WHERE owner_id=? ORDER BY updated_at DESC`,
      )
      .all(id)
    const items = new Map(raw.map(i => [String(i.id), {
      id: String(i.id), title: String(i.title), state: states[String(i.status)] ?? "待核实",
      answer: String(i.answer ?? "").slice(0, 180), result: String(i.summary ?? "").slice(0, 240),
      created: Number(i.created ?? i.updated_at), updated: Number(i.updated_at),
    }]))
    const tasks = new Map<string, Row>()
    const linked = new Set<string>()
    for (const t of this.projects(id).briefTasks([...items.keys()], mine)) {
      const r = tasks.get(t.taskId) ?? { task: task.parse(t), items: [] as Row["items"] }
      const i = items.get(t.item)
      if (i) { r.items.push(i); linked.add(i.id) }
      tasks.set(t.taskId, r)
    }
    const rows: Row[] = [...tasks.values()]
    for (const i of items.values()) if (!linked.has(i.id)) rows.push({ items: [i] })
    return { rows, items, tasks }
  }

  private capture(id: number, day: string, type: Kind, at: number) {
    const { owner, mine } = this.settings(id)
    if (this.has(id, owner, day, type) || (type === "morning" && this.has(id, owner, day, "evening"))) return
    const start = Date.parse(day) - 8 * hour
    // 同为受阻或待决，先让经理看见今天发生变化的工作，避免旧工单长期占满解读名额。
    const changedToday = (r: Row) => Number((r.task?.updated ?? 0) >= start || r.items.some(i => i.updated >= start))
    const rows = this.collect(id, mine).rows.filter(r => {
      const t = r.task
      return pending(r) || r.items.some(i => i.updated >= start) ||
        (t && (t.updated >= start || (unfinished(t) && (t.start <= day || t.milestone || t.blocked))))
    }).sort((a, b) => prioritize(a, day) - prioritize(b, day) || changedToday(b) - changedToday(a) ||
      (a.task?.due || "z").localeCompare(b.task?.due || "z"))
    const data = snapshot.parse({ at, rows: rows.slice(0, 200), truncated: rows.length > 200 })
    this.db.prepare("INSERT OR IGNORE INTO sr_briefs VALUES(?,?,?,?,?)").run(id, owner, day, type, JSON.stringify(data))
  }

  private has(id: number, owner: string, day: string, type: Kind) {
    return !!this.db.prepare("SELECT 1 FROM sr_briefs WHERE member=? AND owner=? AND day=? AND kind=?").get(id, owner, day, type)
  }

  tick() {
    const now = this.now()
    const due = scheduled(now)
    this.db.prepare("DELETE FROM sr_briefs WHERE day<?").run(dateOf(now - RETENTION_MS))
    if (!due) return
    const rows = this.db.prepare(`SELECT member,owner FROM sr_brief_preferences p WHERE automatic=1
      AND NOT EXISTS(SELECT 1 FROM sr_briefs b WHERE b.member=p.member AND b.owner=p.owner AND day=? AND kind=?)`)
      .all(due.day, due.kind)
    for (const r of rows) {
      const id = Number(r.member)
      try {
        if (this.identity(id) === r.owner) this.capture(id, due.day, due.kind, now)
      } catch { /* One unavailable account must not suppress another member's report. */ }
    }
  }

  apply(id: number, input: z.infer<typeof briefAction>) {
    const prior = this.settings(id)
    const now = this.now()
    if (prior.revision !== input.revision) return false
    if (input.action === "settings") {
      this.db.prepare("INSERT OR REPLACE INTO sr_brief_preferences VALUES(?,?,?,?,?)")
        .run(id, prior.owner, prior.revision + 1, Number(input.automatic), Number(input.mine))
      return true
    }
    if (input.day !== dateOf(now)) return false
    if (input.kind === "morning" && (this.has(id, prior.owner, input.day, "evening") ||
        now >= Date.parse(input.day) + 10 * hour)) return false
    this.capture(id, input.day, input.kind, now)
    return true
  }

  relativeDay(offset: number) {
    return dateOf(this.now() + offset * 24 * hour)
  }

  view(id: number, selected?: string) {
    const { owner, ...settings } = this.settings(id)
    const now = this.now()
    const today = dateOf(now)
    const day = selected ?? today
    const dates = this.db.prepare("SELECT DISTINCT day FROM sr_briefs WHERE member=? AND owner=? AND day>=? ORDER BY day DESC")
      .all(id, owner, dateOf(now - RETENTION_MS)).map(r => String(r.day))
    const saved = this.db.prepare("SELECT kind,snapshot FROM sr_briefs WHERE member=? AND owner=? AND day=?")
      .all(id, owner, dates.includes(day) ? day : "")
    const live = saved.length ? this.collect(id, settings.mine) : undefined
    let hidden = false
    const updates = { morning: new Set<string>(), evening: new Set<string>() }
    function read(type: Kind) {
      const record = saved.find(r => r.kind === type)
      if (!record || !live) return
      const data = snapshot.parse(JSON.parse(String(record.snapshot)))
      // Re-check both sources even for historical reports. Never return a revoked project or expired receipt.
      data.rows = data.rows.flatMap(r => {
        const items = r.items.filter(i => live.items.has(i.id))
        const task = r.task && live.tasks.has(r.task.taskId) ? r.task : undefined
        for (const i of items) if (live.items.get(i.id)!.updated > data.at) updates[type].add(i.id)
        if (task && live.tasks.get(task.taskId)!.task!.updated > data.at) updates[type].add(task.taskId)
        if (items.length !== r.items.length || (!!r.task && !task)) hidden = true
        return task || items.length ? [{ task, items }] : []
      })
      return data
    }
    const am = read("morning"), pm = read("evening")
    return { ...settings, today, day, dates, hidden,
      canPlan: day === today && !am && !pm && now < Date.parse(today) + 10 * hour,
      morning: am && { ...am, rows: compare(am.rows, undefined, day, updates.morning) },
      evening: pm && { ...pm, rows: compare(pm.rows, am, day, updates.evening) } }
  }
}
export type BriefView = ReturnType<DailyBriefs["view"]>

// No private webhook bodies, task descriptions, credentials or unrelated room history.
export function briefQuery(briefs: DailyBriefs, id: number, question: string, capture?: (value: import("./references.js").BriefSource) => void) {
  if (!/晨报|晚报|工作简报/.test(question) || !/解读|总结|哪些|什么|如何|怎么样|进度|情况|查看|核对|安排|签收|完成|结果|计划|优先|明天|看[看下]/.test(question)) return
  try {
    const day = question.match(/\d{4}-\d{2}-\d{2}/)?.[0]
    const relative = /前天|前日/.test(question) ? -2 : /昨天|昨日|昨晚|昨早/.test(question) ? -1 : 0
    const view = briefs.view(id, day ?? briefs.relativeDay(relative))
    const evening = !question.includes("晨报") || question.includes("晚报")
    const report = evening && (question.includes("晚报") || view.evening) ? view.evening : view.morning
    if (!report) return { notice: "没有找到 " + view.day + " 的" + (evening ? "晚报" : "晨报") + "。可在「工作事项 → 工作简报」切换日期查看。" }
    if (!report.rows.length) return { notice: view.day + " 的这期简报没有可查看的工作记录。" }
    const pm = report === view.evening
    capture?.({ day: view.day, period: pm ? "evening" : "morning", count: report.rows.length })
    return JSON.stringify({
      日期: view.day, 查询日期: view.today, 简报: pm ? "晚报" : "晨报", 生成时间: new Date(report.at + 8 * hour).toISOString().slice(11,16),
      有晨报: !!view.morning, 仅部分记录: report.truncated || view.hidden || report.rows.length > 12,
      记录: report.rows.slice(0,12).map(r => ({
        分类: r.group, 保存后已有更新: r.changed, 下一步: pm ? undefined : r.next || undefined,
        明日建议: pm && view.morning ? r.next || undefined : undefined, 晨报进度: r.before?.progress, 原期限: r.before?.due,
        任务: r.task && { 项目: r.task.project, 标题: r.task.title, 进度百分比: r.task.progress, 负责人: r.task.assignee,
          期限: r.task.due, 受阻: r.task.blocked, 原因: r.task.reason, 已取消: r.task.cancelled,
          晨报到晚报: r.before ? r.before.progress + "% → " + r.task.progress + "%" : undefined,
          最近动态日期: dateOf(r.task.updated), 动态: r.task.latest.replace(/^\d+% → \d+%(?: · |$)/, "") },
        事项: r.items.slice(0, 3).map(i => ({ 标题: i.title, 状态: i.state, 本人决定: i.answer, 助理反馈: i.result })),
      })),
    })
  } catch { return { notice: "简报暂不可用，请在工作事项中重试。" } }
}
