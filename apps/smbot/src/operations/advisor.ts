import { investigate, evidencePage, taskBook } from "./investigation.js"
import { evaluate, freeze, recurrence, type Watch } from "./effect.js"
import { z } from "zod"
import type { Brief, Dimension, Insight, InsightState, ProblemResponse } from "./contract.js"
import { consolidate, observeContract, cohorts, type Cohort, percentile } from "./cohorts.js"
import { Conflict, day, type Ledger, type Snapshot } from "./ledger.js"
import { hash } from "./sources.js"
import { basis, groupMaterial, parseGroup, type Synthesis } from "./synthesis.js"
import { redactor } from "./semantic.js"
import { operationsRegression, operationsRelease } from "./release-info.js"

const decision = z.strictObject({
  action: z.enum(["采纳", "暂缓", "不适用", "恢复", "确认生效"]),
  id: z.string().regex(/^OPS-[A-F0-9]{16}$/),
  revision: z.hex().length(64),
  reason: z.enum(["符合预期", "主动调整", "已有方案", "暂不需要"]).optional(),
  days: z.union([z.literal(7), z.literal(28)]),
})
export const adviceCommand = z.union([
  decision,
  z.strictObject({ action: z.literal("已读"), alerts: z.array(z.hex().length(64)).min(1).max(1000) }),
])
const proofId = z.string().regex(/^[a-f0-9]{7,40}$/)
const base = decision.pick({ id: true, revision: true, days: true })
export const problemCommand = z.discriminatedUnion("action", [
  base.extend({ action: z.literal("查看"), page: z.int().min(0).max(25000) }),
  base.extend({ action: z.literal("任务书") }),
  base.extend({ action: z.literal("方案") }),
  base.extend({ action: z.literal("复现"), artifact: proofId }),
  base.extend({ action: z.literal("回归"), artifact: proofId, result: z.enum(["通过", "失败"]) }),
  base.extend({ action: z.literal("验证通过") }),
  base.extend({ action: z.literal("拆出"), key: z.hex().length(64) }),
  base.extend({ action: z.literal("撤销拆出") }),
])
type ProblemRequest = z.infer<typeof problemCommand>

interface RecordState {
  action?: "采纳" | "暂缓" | "不适用"
  reason?: string
  until?: number
  count?: number
  seen?: { event: string; count: number }
  watch?: Watch
  proof?: { artifact: string; basis: string }
  excludes?: { key: string; signature: string }[]
  releases?: Watch[]
  lastCommand?: string
  evaluation?: {
    key: string
    model: string
    result?: Synthesis
    at: number
    retry?: boolean
    decision?: boolean
  }
  revision?: number
}
type Decision = z.infer<typeof adviceCommand>
const order: Record<Dimension, number> = { 质量: 32, 需求: 27, 效率: 24, 使用: 6, 性能与成本: 10 }
const members = (rows: Cohort["cases"]) => new Set(rows.map((r) => r.ref.owner)).size
const active = (g: Cohort) =>
  g.cases.length >= g.min && !(g.falseAlarm && !g.urgent && g.cases.length < Math.max(g.min, 3))
const recent = (rows: Cohort["cases"], at: number) => rows.filter((r) => r.ref.at > at)
const before = (rows: Cohort["cases"], at: number) => rows.filter((r) => r.ref.at <= at)
function movement(
  g: Cohort,
  w: Watch,
  now: number,
  partial: boolean,
): { state: InsightState; effect: string } {
  if (w.withdrawn) return { state: "版本已撤回", effect: "当前运行版本未包含该改动，已停止归因。" }
  if (!g.opportunity) {
    const a = evaluate(g, w, now, partial)
    const prev = a.before,
      next = a.after
    const ratio = next.k
      ? "可比样本中同类问题从 " +
        (prev.k ? prev.f + "/" + prev.k : "无基线") +
        " 变为 " +
        next.f +
        "/" +
        next.k
      : now < a.end
        ? "等待生效后的同类可判定样本"
        : "观察期结束，缺少可判定样本"
    const effect =
      ratio +
      (next.unknown ? "，另有 " + next.unknown + " 项结果不明" : "") +
      "。" +
      (a.reasons.length ? a.reasons[0] + "。" : "")
    const state: InsightState = a.repeated
      ? "疑似复发"
      : a.verified
        ? "已验证"
        : !a.reasons.length
          ? "待验收"
          : "观察中"
    return { state, effect }
  }
  const started = (row: Cohort["cases"][number]) =>
    g.first.get(g.episodes?.get(row.key)?.[0]?.unit ?? row.unit)!
  const prior = (rows: Cohort["cases"]) => rows.filter((r) => started(r) <= w.since)
  const after = (rows: Cohort["cases"]) => rows.filter((r) => started(r) > w.since)
  const baseline = prior(g.cases)
  const post = after(g.cases)
  const controls = after(g.controls)
  const unknown = after(g.unknown).length
  const total = post.length + controls.length
  const waiting = (effect: string) => ({ state: "观察中" as const, effect })
  if (!total)
    return waiting("等待生效后的同类可判定样本" + (unknown ? "，另有 " + unknown + " 项结果不明" : ""))
  const describe = (rows: Cohort["cases"]) => {
    const steps = rows.flatMap((r) => g.episodes?.get(r.key) ?? [r])
    const repeat = new Map<string, number>()
    for (const r of rows) repeat.set(r.ref.owner, (repeat.get(r.ref.owner) ?? 0) + 1)
    const t = percentile(
      rows.flatMap((r) => (r.elapsed ? [r.elapsed] : [])),
      0.5,
    )
    return (
      rows.length +
      " 项，" +
      members(rows) +
      " 人，" +
      (g.episodes ? "额外轮次 " + (steps.length - rows.length) + "，" : "") +
      (g.dimension === "使用"
        ? "复用 " +
          [...repeat.values()].filter((n) => n > 1).length +
          " 人，有写入或采纳依据 " +
          rows.filter((r) => ["事务已写入", "明确采纳"].includes(r.status)).length +
          " 项，"
        : "") +
      "返工 " +
      steps.filter((r) => r.profile.rework).length +
      " 项" +
      (t ? "，中位耗时 " + Math.round(t / 1000) + " 秒" : "")
    )
  }
  return waiting(
    "改动前 " +
      describe([...baseline, ...prior(g.controls)]) +
      "。改动后 " +
      describe([...post, ...controls]) +
      "。使用量变化不能证明节省工时。",
  )
}

// The same checks apply to cached and new verdicts. The model can connect
// cases, but cannot invent a control or override deterministic constraints.
function grounded(g: Cohort, result?: Synthesis): Synthesis | undefined {
  if (!result?.common) return result
  const compared = !!g.controls.length && result.compared !== false
  const limits = compared ? "" : "没有同类对照，原因仍需验证。"
  if (g.signal === "check-任务未达成配置") {
    const closed = g.cases.filter((r) => r.status === "已关闭").length
    return {
      ...result,
      strategy: "恢复执行",
      analysis:
        "共同点是执行受阻后没有完成回执。" +
        (closed ? "其中 " + closed + " 项已关闭跟进，关闭不代表已完成。" : "") +
        "尚不能确认具体变更。" +
        limits,
      action:
        "在受阻时保留原任务和最后一次有效回执，提示需要恢复的配置或授权。已关闭的任务先确认是否仍需续办，核对有效授权与已有写入后才允许继续一次。取消或拒绝后保持关闭。",
      test: g.test,
    }
  }
  if (g.signal === "check-清单数量")
    return {
      ...result,
      strategy: "格式校验",
      analysis: "多条回复的声明总数和可见明细不一致。需先区分完整清单、分组小计和只展示部分示例。" + limits,
      action:
        "在最终排版后按同一口径清点完整条目，数字不符时只更正对应总数。保留分组小计，部分示例不用于反推总体。",
      test: "合成清单声明 3 项，实际完整列出 2 项，应提示并改为 2 项。若明确写明只展示 2 项示例，则保留原总数。增删明细后再次核对。",
    }
  const prose = [result.analysis, result.action, result.test].join(" ")
  if (
    (!compared && /对照|正常组|正常案例|成功案例|成功组/.test(prose)) ||
    /已证实|根因(?:就是|确定|已|为)|证明了?|必然导致|唯一原因|确定由|自动重派|自动重新派发/.test(prose)
  )
    return {
      common: true,
      compared,
      strategy: g.signal === "receipt" ? "状态回写" : undefined,
      analysis: g.explanation + limits,
      action: g.action,
      test: g.test,
    }
  return { ...result, analysis: "模型假设：" + result.analysis + limits }
}

function itemFor(
  g: Cohort,
  record: RecordState,
  now: number,
  scoreBoost: number,
  partial: boolean,
  model?: string,
) {
  const count = g.cases.length,
    people = members(g.cases)
  const control = g.controls.length,
    unknown = g.unknown.length
  const latest = g.cases.at(-1)!
  const evidence = basis(g)
  const evaluated =
    record.evaluation?.key === evidence && record.evaluation.model === model
      ? record.evaluation.result
      : undefined
  const synthesis = grounded(g, evaluated)
  if (g.needsConsensus && !synthesis?.common && !record.watch && !record.action) return
  if (synthesis?.common === false && !g.urgent && !record.watch) return
  const w = record.watch
  const observed = w ? movement(g, w, now, partial) : undefined
  const { recurring, independent } = recurrence(g)
  const grew = independent >= Math.max(3, (record.count ?? count) * 2)
  const state: InsightState =
    observed?.state ??
    (record.action === "采纳"
      ? "已采纳"
      : record.action === "暂缓" && (record.until ?? 0) > now && !grew
        ? "已暂缓"
        : record.action === "不适用" && !grew
          ? "不适用"
          : "待决定")
  const previous = before(g.cases, now - 3 * day).filter((r) => r.ref.at > now - 6 * day).length
  const current = recent(g.cases, now - 3 * day).length
  const rising = recurring && current >= 3 && current >= 2 * previous
  const urgent = state === "疑似复发" || state === "版本已撤回" || (!!g.urgent && state === "待决定")
  const impact = people >= 3 && independent >= 5
  const priority =
    state === "疑似复发"
      ? "改动后再次出现"
      : state === "版本已撤回"
        ? "运行版本变化"
        : g.urgent
          ? "影响结果可信度"
          : rising
            ? "近三天新增 " + current + " 项，前三天 " + previous + " 项"
            : impact
              ? "多名成员反复遇到"
              : people > 1
                ? "跨成员出现"
                : count > 1
                  ? "重复出现"
                  : "单例待复核"
  const comparison =
    g.signal === "receipt"
      ? "可核对的 " +
        (count + control) +
        " 项受理请求中，" +
        count +
        " 项被答复为已办结，涉及 " +
        people +
        " 人。" +
        (control ? "另有 " + control + " 项正确说明仍在处理。" : "") +
        (unknown ? "还有 " + unknown + " 项无法判断。" : "")
      : "涉及 " +
        people +
        " 人、" +
        count +
        " 个任务或轮次" +
        (control ? "，对照 " + control + " 项未见相同表现" : "") +
        (unknown ? "，另有 " + unknown + " 项无法判定" : "") +
        "。"
  const sameTime = percentile(
    g.cases.flatMap((r) => (r.elapsed ? [r.elapsed] : [])),
    0.5,
  )
  const otherTime = percentile(
    g.controls.flatMap((r) => (r.elapsed ? [r.elapsed] : [])),
    0.5,
  )
  const contrast =
    sameTime && otherTime && count >= 2 && control >= 2
      ? "两组中位耗时分别为 " +
        Math.round(sameTime / 1000) +
        " 秒和 " +
        Math.round(otherTime / 1000) +
        " 秒。"
      : ""
  const input = g.cases.reduce((sum, r) => sum + r.profile.input, 0)
  const versions = new Set([...g.cases, ...g.controls].map((r) => r.environment)).size
  const analysis =
    (partial ? "来源尚未覆盖完整，以下仅为可见记录。" : "") +
    (synthesis?.common ? (g.urgent ? g.explanation : "") + synthesis.analysis : g.explanation) +
    contrast +
    (versions > 1 ? "包含 " + versions + " 个执行版本，留意版本差异。" : "") +
    (input && g.dimension === "性能与成本" ? "可见输入量合计 " + input + "，未折算费用。" : "")
  const action = synthesis?.common
    ? synthesis.action + (g.signal === "receipt" ? " 仅终态成功可说办结，不重复提交。" : "")
    : g.action
  const test = synthesis?.common ? synthesis.test + (g.urgent ? g.test : "") : g.test
  const attention =
    urgent ||
    (state === "待决定" && recurring && !!synthesis?.common) ||
    ["待验收", "有改善迹象", "未见改善"].includes(state) ||
    (state === "待决定" && (impact || rising || grew))
  const event = hash([g.id, state, w?.since, ...(synthesis?.common ? ["AI"] : [])])
  const unseen = attention && (record.seen?.event !== event || count >= record.seen.count * 2)
  const samples = (rows: Cohort["cases"], role: string) =>
    rows
      .slice(-4)
      .reverse()
      .map((r) => ({ key: r.key, role, at: r.ref.at }))
  const item: Insight = {
    recurring,
    independent,
    scopes: g.scopes,
    unknown,
    accepted: record.action === "采纳" || !!w,
    id: g.id,
    source: g.source,
    dimension: g.dimension,
    title: g.needsConsensus && synthesis?.common ? action.slice(0, 36) : g.title,
    analysis,
    action,
    test,
    priority,
    urgent,
    state,
    revision: hash([
      evidence,
      record.revision,
      w,
      analysis,
      action,
      test,
      synthesis?.strategy,
      state,
      partial,
    ]),
    affected: count,
    members: people,
    controls: control,
    latest: latest.ref.at,
    comparison,
    issue: latest.issue,
    reason: record.reason,
    model: synthesis?.common,
    effect: observed?.effect,
    since: w?.since,
    version: w?.version.slice(0, 10),
    alert: unseen ? hash([event, count]) : undefined,
    examples: [...samples(g.cases, "发现"), ...samples(g.controls, "对照")],
  }
  const score =
    (synthesis?.common && recurring ? 8 : 0) +
    (recurring ? 32 : 0) +
    order[g.dimension] +
    Math.min(20, people * 3) +
    Math.min(15, independent) +
    (rising ? 9 : 0) +
    scoreBoost -
    (g.cost ?? 1) * 3
  return { score, item }
}

export class Advisor {
  private cache = new Map<number, { key: string; value: ReturnType<typeof cohorts> }>()
  private readyAt = 0
  private startup: number
  constructor(
    private ledger: Ledger,
    now: number,
    private release = operationsRelease,
    private regression = operationsRegression,
  ) {
    ledger.db.exec(
      "CREATE TABLE IF NOT EXISTS advice (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS operations_scan (id INTEGER PRIMARY KEY, at REAL)",
    )
    this.startup = now
    this.readyAt = Number(ledger.db.prepare("SELECT at FROM operations_scan WHERE id=1").get()?.at ?? 0)
  }
  private records() {
    const records = new Map<string, RecordState>()
    for (const row of this.ledger.db.prepare("SELECT id,data FROM advice").all()) {
      const saved = this.ledger.cipher.open(1, String(row.data)) as { id: string; record: RecordState }
      if (saved.id !== row.id) throw Error("advice")
      records.set(saved.id, saved.record)
    }
    return records
  }
  private persist(id: string, record: RecordState) {
    this.ledger.db
      .prepare("INSERT OR REPLACE INTO advice VALUES(?,?)")
      .run(id, this.ledger.cipher.seal(1, { id, record }, true))
  }
  private identities() {
    return this.ledger.sources.auth
      .listUsers()
      .flatMap((u) => [u.username, u.name, u.displayName, u.email])
      .filter((v): v is string => !!v)
  }
  private all(s: Snapshot, cutoff = 0) {
    const records = [...this.records()]
    const pinned = new Set([
      ...Object.keys(this.release ?? {}),
      ...records.flatMap(([id, r]) => (r.action || r.watch || r.excludes?.length || r.proof ? [id] : [])),
    ])
    const watches = new Map(records.flatMap(([id, r]) => (r.watch ? [[id, r.watch.since] as const] : [])))
    const exclusions = records.flatMap(([id, r]) => (r.excludes?.length ? [[id, r.excludes] as const] : []))
    const window = cutoff ? 7 : 28
    const key = hash([
      exclusions,
      [...pinned],
      [...watches],
      s.archive,
      [...s.entries.values()].map((r, index) =>
        s.archive && index >= s.archive.first && index < s.archive.end
          ? r.ref.at >= cutoff
            ? r.key
            : "-" + r.key
          : [
              r.key,
              r.signature,
              r.ref.at,
              r.ref.started,
              r.checked,
              r.ai,
              r.aiModel,
              r.mode,
              r.concealed,
              r.profile,
              r.finding,
              r.issue,
              r.superseded,
              r.observations,
              r.positive,
              r.manual,
              r.decision,
              r.audit,
              r.ref.at >= cutoff,
            ],
      ),
      [...s.reviews.values()].map((v) => [v.id, v.revision]),
    ])
    const saved = this.cache.get(window)
    if (saved?.key === key) return saved.value
    const value = cohorts(s, cutoff)
    value.groups = consolidate(value.groups, pinned)
    for (const g of value.groups) {
      const since = watches.get(g.id)
      if (since !== undefined) observeContract(g, value.available, since, s)
    }
    if (exclusions.length) {
      const index = new Map(exclusions)
      for (const g of value.groups) {
        const removed = index.get(g.id)
        if (removed)
          g.cases = g.cases.filter(
            (e) => !removed.some((x) => x.key === e.key && x.signature === e.signature),
          )
      }
      value.groups = value.groups.filter((g) => g.cases.length > 0)
    }
    this.cache.set(window, { key, value })
    return value
  }
  tick(s: Snapshot, now: number) {
    const { groups } = this.all(s)
    const records = this.records()
    const ids = new Set(groups.map((g) => g.id))
    for (const g of groups) {
      const r = records.get(g.id) ?? {}
      const fix = this.release?.[g.id]
      if (
        fix &&
        !s.overflow &&
        !s.missing.size &&
        (!r.watch || r.watch.version !== fix || r.watch.withdrawn) &&
        g.cases.some((e) => e.ref.at < this.startup)
      ) {
        if (r.watch)
          r.releases = [...(r.releases ?? []), r.watch].filter((w) => w.since >= now - 28 * day).slice(-12)
        r.watch = { since: this.startup, version: fix, frozen: freeze(g, this.startup) }
        const artifact = this.regression[g.id]
        if (artifact && /^[a-f0-9]{40}$/.test(artifact)) {
          r.watch.regression = "通过"
          r.watch.artifact = artifact
        }
        this.persist(g.id, r)
      } else if (this.release && !fix && r.watch && r.watch.version !== "手动确认" && !r.watch.withdrawn) {
        r.watch.withdrawn = true
        this.persist(g.id, r)
      }
      const earlier = g.cases
        .map((e) => (e.issue ? s.reviews.get(e.issue)?.change : undefined))
        .find((c) => !!c)
      if (earlier && !r.watch) {
        r.watch = { since: earlier.at, version: "手动确认" }
        this.persist(g.id, r)
      }
      if (r.evaluation && r.evaluation.key !== basis(g)) {
        delete r.evaluation
        this.persist(g.id, r)
      }
    }
    if (!s.overflow && !s.missing.size && !s.protected.size)
      for (const id of records.keys())
        if (!ids.has(id)) this.ledger.db.prepare("DELETE FROM advice WHERE id=?").run(id)
    this.readyAt = now
    this.ledger.db.prepare("INSERT OR REPLACE INTO operations_scan VALUES(1,?)").run(now)
  }
  brief(s: Snapshot, now: number, days: 7 | 28, model?: string): Brief {
    const all = this.all(s)
    const recent = days === 28 ? all : this.all(s, now - days * day)
    const saved = this.records()
    const weights = new Map<string, number>()
    const category = (g: Cohort) => g.source + "/" + g.dimension
    for (const g of all.groups) {
      const a = saved.get(g.id)?.action
      if (a)
        weights.set(
          category(g),
          (weights.get(category(g)) ?? 0) + (a === "采纳" ? 3 : a === "不适用" ? -2 : 0),
        )
    }
    const entries = recent.groups.filter(
      (g) =>
        !saved.get(g.id)?.watch &&
        saved.get(g.id)?.action !== "采纳" &&
        (active(g) || saved.get(g.id)?.action || saved.get(g.id)?.excludes?.length),
    )
    entries.push(...all.groups.filter((g) => saved.get(g.id)?.watch || saved.get(g.id)?.action === "采纳"))
    const sanitize = redactor(entries.some((g) => g.signal.startsWith("finding-")) ? this.identities() : [])
    const items = entries
      .flatMap((g) => {
        const safe = g.signal.startsWith("finding-")
          ? {
              ...g,
              title: sanitize(g.title),
              action: sanitize(g.action),
              test: sanitize(g.test),
              explanation: sanitize(g.explanation),
            }
          : g
        const result = itemFor(
          safe,
          saved.get(g.id) ?? {},
          now,
          Math.max(-6, Math.min(9, weights.get(category(g)) ?? 0)),
          !!s.missing.size || !!s.protected.size || s.overflow,
          model,
        )
        return result ? [result] : []
      })
      .sort(
        (a, b) =>
          Number(b.item.urgent) - Number(a.item.urgent) || b.score - a.score || b.item.latest - a.item.latest,
      )
    const evaluated = entries.flatMap((g) => {
      const evaluation = saved.get(g.id)?.evaluation
      return evaluation && evaluation.model === model && evaluation.key === basis(g) && evaluation.result
        ? [evaluation.result]
        : []
    })
    return {
      evaluated: evaluated.length,
      rejected: evaluated.filter((e) => !e.common).length,
      items: items.map((v) => v.item),
      readyAt: this.readyAt,
      total: recent.total,
      covered: recent.covered,
      separated: recent.separated,
      uncertain: recent.uncertain,
      inactive: recent.inactive,
      concealed: recent.concealed,
      analyzed: recent.analyzed,
      firstAt: recent.firstAt,
      lastAt: recent.lastAt,
      partial: !!s.missing.size || !!s.protected.size || s.overflow,
      visits: recent.visits,
    }
  }
  decide(s: Snapshot, now: number, c: Decision, model?: string) {
    const records = this.records()
    if (c.action === "已读") {
      const seen = new Set(c.alerts)
      for (const g of this.brief(s, now, 7, model).items)
        if (g.alert && seen.has(g.alert))
          this.persist(g.id, {
            ...records.get(g.id),
            seen: { event: hash([g.id, g.state, g.since, ...(g.model ? ["AI"] : [])]), count: g.affected },
          })
      return
    }
    const item = this.brief(s, now, c.days, model).items.find((i) => i.id === c.id)
    if (item && records.get(c.id)?.lastCommand === hash(c)) return
    if (!item || item.revision !== c.revision) throw new Conflict()
    const r = records.get(c.id) ?? {}
    r.revision = (r.revision ?? 0) + 1
    r.lastCommand = hash(c)
    r.count = item.affected
    r.reason = c.action === "不适用" ? c.reason : undefined
    r.until = c.action === "暂缓" ? now + 7 * day : undefined
    if (r.watch) throw new Conflict()
    if (c.action === "确认生效") {
      const g = this.all(s).groups.find((v) => v.id === c.id)
      if (!g) throw new Conflict()
      r.watch = { since: now, version: "手动确认", frozen: freeze(g, now) }
    } else r.action = c.action === "恢复" ? undefined : c.action
    this.persist(c.id, r)
  }
  problem(s: Snapshot, now: number, c: ProblemRequest, model?: string): ProblemResponse {
    const r = this.records().get(c.id) ?? {}
    const item = this.brief(s, now, c.days, model).items.find((i) => i.id === c.id)
    if (!item) throw new Conflict()
    if (r.lastCommand === hash(c)) return { ok: true }
    if (item.revision !== c.revision) throw new Conflict()
    const complete = !s.missing.size && !s.overflow && !s.protected.size
    const groups = this.all(s, c.days === 7 && !item.accepted ? now - 7 * day : 0).groups
    const g = groups.find((v) => v.id === c.id)
    if (!g) throw new Conflict()
    const proof = r.proof?.basis === basis(g) ? r.proof.artifact : undefined
    const effect = r.watch ? evaluate(g, r.watch, now, !complete) : undefined
    if (c.action === "查看") {
      const diagnosis = investigate(g)
      return {
        detail: {
          diagnosis,
          proof,
          effect,
          complete,
          excluded: r.excludes?.length ?? 0,
          releases: r.releases
            ?.filter((v) => v.since >= now - 28 * day)
            .map((v) => ({ since: v.since, version: v.version.slice(0, 10), regression: v.regression })),
          related: groups
            .filter(
              (v) =>
                v.source !== g.source &&
                v.topic === g.topic &&
                v.topic !== "同类请求" &&
                v.signal === g.signal,
            )
            .map((v) => ({ source: v.source, id: v.id, count: v.cases.length }))
            .slice(0, 6),
          evidence: evidencePage(g, c.page),
          page: c.page,
          pages: Math.ceil(diagnosis.total / 12),
        },
      }
    }
    if (!complete) throw new Conflict()
    const direction = {
      confirmed: !!item.model,
      strategy: item.model ? grounded(g, r.evaluation?.result)?.strategy : undefined,
    }
    if (c.action === "方案") {
      if (item.state !== "待决定") throw new Conflict()
      return { instruction: taskBook(g, item.revision, undefined, { preview: true, ...direction }) }
    }
    if (c.action === "拆出") {
      const entry = g.cases.find((e) => e.key === c.key)
      if (!entry || g.cases.length < 2 || r.watch) throw new Conflict()
      r.excludes = [...(r.excludes ?? []), { key: entry.key, signature: entry.signature }]
      r.action = undefined
      delete r.proof
    } else if (c.action === "撤销拆出") {
      if (!r.excludes?.length || r.watch) throw new Conflict()
      delete r.excludes
      delete r.proof
      r.action = undefined
    } else {
      if (!item.accepted) throw new Conflict()
      if (c.action === "任务书") return { instruction: taskBook(g, item.revision, proof, direction) }
      if (c.action === "复现") {
        r.proof = { artifact: c.artifact, basis: basis(g) }
      } else {
        if (!r.watch || r.watch.withdrawn || !effect) throw new Conflict()
        if (c.action === "回归") {
          r.watch.regression = c.result
          r.watch.artifact = c.artifact
          delete r.watch.verified
        } else {
          if (effect.reasons.length || effect.verified) throw new Conflict()
          r.watch.verified = effect.fingerprint
        }
      }
    }
    r.lastCommand = hash(c)
    r.revision = (r.revision ?? 0) + 1
    this.persist(c.id, r)
    return { ok: true }
  }
  // Spend ordinary slots on independent cases that can unlock a concrete
  // comparison. Never replay a checked case or bypass the normal queue gates.
  priorities(s: Snapshot, now: number, model: string, label: string) {
    const records = this.records()
    const focus = new Set<string>()
    const mode = model.startsWith("semantic:") ? "脱敏语义" : "私有分析"
    for (const g of this.all(s).groups) {
      const r = records.get(g.id)
      if (!active(g) || g.cases.length < 2 || r?.watch || r?.action) continue
      const known = g.cases.filter((e) => e.ai && e.aiModel === label && e.mode === mode).length
      if (known >= 2) continue
      for (const entry of g.cases.filter((e) => !e.checked).slice(-(2 - known))) focus.add(entry.key)
    }
    return focus
  }
  prepare(s: Snapshot, model: string, now: number, label: string) {
    const identities = this.identities()
    const records = this.records()
    // A weekly subset cannot stand in for the complete 28-day evidence.
    const candidates = this.all(s)
      .groups.filter((g) => g.cases.length >= 2 && active(g))
      .sort(
        (a, b) =>
          Number(!!b.urgent) - Number(!!a.urgent) ||
          order[b.dimension] - order[a.dimension] ||
          b.cases.length - a.cases.length,
      )
    let cached = false
    let cooling = false
    let insufficient = false
    for (const g of candidates) {
      const r = records.get(g.id) ?? {}
      const decided =
        r.action === "采纳" || r.action === "不适用" || (r.action === "暂缓" && (r.until ?? 0) > now)
      if (decided || r.watch || g.cases.length < 2) continue
      const evaluation = r.evaluation
      let decision = false
      if (evaluation?.key === basis(g) && evaluation.model === model) {
        if (evaluation.result) {
          cached = true
          continue
        }
        const elapsed = now - evaluation.at
        // Single-flight synthesis writes its charge at evaluation.at. The
        // same status lookup works for rejected responses from older builds.
        if (!evaluation.decision && elapsed >= 5 * 60000 && elapsed < day) {
          const last = this.ledger.db
            .prepare(
              "SELECT status FROM operations_syntheses WHERE model=? AND at BETWEEN ? AND ? ORDER BY id LIMIT 1",
            )
            .get(hash(model), evaluation.at, evaluation.at + 150000)
          decision = String(last?.status).startsWith("结果校验失败")
        }
        if (elapsed < (evaluation.retry && !decision ? day : 5 * 60000)) {
          cooling = true
          continue
        }
      }
      const input = groupMaterial(
        g,
        identities,
        model.startsWith("semantic:") ? "脱敏语义" : "私有分析",
        label,
      )
      if (!input) {
        insufficient = true
        continue
      }
      const key = basis(g)
      const revision = r.revision
      const previous = r.evaluation
      const retry = previous?.key === key && previous.model === model && now - previous.at < day
      if (decision) input.response = "decision"
      r.evaluation = { model, key, at: now, retry, decision }
      this.persist(g.id, r)
      return {
        idle: undefined,
        input,
        commit: (next: Snapshot, text: string) => {
          const updated = this.all(next).groups.find((item) => item.id === g.id)
          const current = this.records().get(g.id)
          if (
            !updated ||
            basis(updated) !== key ||
            current?.revision !== revision ||
            !current?.evaluation ||
            current.evaluation.key !== key ||
            current.evaluation.model !== model ||
            current.watch
          )
            return
          current.evaluation.result = parseGroup(text, input, identities)
          this.persist(g.id, current)
          return current.evaluation.result.common
        },
      }
    }
    return {
      idle: cooling
        ? "等待自动重试"
        : insufficient
          ? "等待同一模型的单案证据"
          : cached
            ? "可分析的组合已处理，等待新证据"
            : "等待新增同类案例",
    } as const
  }
}
