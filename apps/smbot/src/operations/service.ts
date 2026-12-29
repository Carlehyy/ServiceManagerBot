import type { Detail, Original, Overview } from "./contract.js"
import { randomInt } from "node:crypto"
import { setImmediate as yieldTurn } from "node:timers/promises"
import type { FeedbackStore } from "../admin/feedback-store.js"
import {
  attach,
  Conflict,
  day,
  distinct,
  Ledger,
  verification,
  type Command,
  type Entry,
  type Snapshot,
} from "./ledger.js"
import { availableModels, type Selection, type PlatformModels } from "./models.js"
import { AnalysisError, diagnose, failureMessage, type Candidate, type Model } from "./diagnosis.js"
import { mainFinding, related, review } from "./review.js"
import { hash, mask, sources } from "./sources.js"

const today = (now: number) => Math.floor((now + 8 * 3600000) / day)
const states = { 疑似复发: 5, 待复核: 4, 已确认: 3, 待验证: 2, 已验证: 1, 误报: 0 }
function candidates(s: Snapshot, r: Entry) {
  const result: Candidate[] = []
  for (const v of [...s.reviews.values()].sort((a, b) => Number(!!b.change) - Number(!!a.change))) {
    if (v.state === "误报" || v.id === r.issue) continue
    const rows = related(s, v.id)
    const e = mainFinding(rows)
    const d = e?.finding
    if (
      !d ||
      e.ref.source !== r.ref.source ||
      !rows.some((x) => x.environment === r.environment) ||
      (v.change && rows.some((x) => x.unit === r.unit))
    )
      continue
    if (v.change && r.ref.at <= v.change.at) continue
    result.push({
      id: v.id,
      title:
        [...v.events]
          .reverse()
          .find((e) => e.action === "纠正")
          ?.note.slice(0, 80) ?? d.title,
      scene: d.scene,
      category: d.category,
      change: v.change?.description,
      expected: v.change?.expected,
      version: v.change?.version,
    })
    if (result.length === 8) break
  }
  return result
}
const signalVersion = 2
function needsAnalysis(r: Entry, active?: Selection) {
  if (r.concealed) return false
  if (!r.checked) return true
  // Only retry inconclusive, unreviewed assessments on their original provider.
  return (
    active?.scope === "signals" &&
    r.aiModel === active.label &&
    (r.signalVersion ?? 1) < signalVersion &&
    !r.issue &&
    !r.manual &&
    r.ai?.verdict === "待核实"
  )
}
export class Operations {
  private timer?: NodeJS.Timeout
  private active?: AbortController
  private stopped = false
  private error = false
  private failure?: string
  constructor(
    readonly ledger: Ledger,
    readonly model?: Model,
    readonly feedback?: FeedbackStore,
    readonly now = Date.now,
    private readonly platform?: PlatformModels,
    private readonly cloud?: PlatformModels,
  ) {}
  private catalog() {
    const { options, catalogError } = availableModels(this.model, this.platform, this.cloud)
    const saved = this.ledger.selection()
    // Upgrades keep a previously configured private endpoint. Never auto-select a public provider.
    const selection = saved === undefined ? (options.find((m) => m.scope === "private")?.id ?? null) : saved
    const active = options.find((m) => m.id === selection)
    return { options, catalogError, selection, active }
  }
  private current(m: Selection, revision: number, preview = false) {
    if (this.stopped || this.ledger.settings().revision !== revision) return false
    const { active, options } = this.catalog()
    const next = preview ? options.find((o) => o.id === m.id) : active
    return next?.id === m.id && next.revision === m.revision
  }
  private charge() {
    this.ledger.db
      .prepare("INSERT INTO calls VALUES(?,1) ON CONFLICT(date) DO UPDATE SET n=n+1")
      .run(today(this.now()))
  }
  async trial(modelId: string, key: string, revision: number) {
    const settings = this.ledger.settings()
    if (settings.revision !== revision) throw new Conflict()
    if (this.stopped || this.active) throw new AnalysisError("分析正在进行，请稍后再试")
    const chosen = this.catalog().options.find((m) => m.id === modelId)
    if (!chosen) throw new AnalysisError("所选模型已不可用，请刷新后重新选择")
    if (this.used() >= Number(settings.quota)) throw new AnalysisError("已达到今日分析上限")
    const s = this.ledger.reconcile(this.now())
    const entry = s.entries.get(key)
    if (entry?.concealed) throw new AnalysisError("问答均已遮盖，已跳过模型分析")
    const evidence = entry && this.evidence(entry)
    if (!entry || !evidence) throw new AnalysisError("案例已失效，请重新选择")
    const controller = (this.active = new AbortController())
    try {
      this.charge()
      const result = await diagnose(
        chosen.model,
        entry.ref.source,
        evidence,
        [],
        AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]),
      ).catch((error) => {
        throw new AnalysisError(failureMessage(error))
      })
      if (
        controller.signal.aborted ||
        !this.current(chosen, revision, true) ||
        this.ledger.reconcile(this.now()).entries.get(key)?.signature !== entry.signature
      )
        throw new Conflict()
      return { result, model: chosen.label, used: this.used() }
    } finally {
      this.active = undefined
    }
  }
  start() {
    const tick = () => {
      if (this.cloud?.refresh) void this.cloud.refresh().then(() => this.run())
      else void this.run()
    }
    this.timer = setInterval(tick, 60000).unref()
    tick()
  }
  stop() {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    this.active?.abort()
    this.ledger.db.close()
  }
  assistant = (uid: number, room: string, id: string) => {
    try {
      const user = this.ledger.sources.auth.pluginIdentity(uid)
      if (user) this.ledger.remember({ source: "超级助理", uid, room, id, owner: hash(user.owner), at: this.now() })
    } catch {
      this.error = true
    }
  }
  search = (hits: number) => {
    try {
      this.ledger.db
        .prepare(
          `INSERT INTO searches VALUES(?,1,?) ON CONFLICT(date) DO UPDATE SET n=n+1,empty=empty+excluded.empty`,
        )
        .run(today(this.now()), Number(!hits))
    } catch {
      this.error = true
    }
  }
  private used() {
    return Number(this.ledger.db.prepare("SELECT n FROM calls WHERE date=?").get(today(this.now()))?.n ?? 0)
  }
  private evidence(r: Entry) {
    const user = this.ledger.sources.auth.pluginIdentity(r.ref.uid)
    if (!user) return
    const sample = this.ledger.sources.reader()(r.ref, user.owner)
    if (sample && hash(sample) === r.signature) return sample.evidence
  }
  raw(key: string): Original | undefined {
    const r = this.ledger.reconcile(this.now()).entries.get(key)
    if (!r) return
    const evidence = this.evidence(r)
    if (evidence)
      return {
        source: r.ref.source,
        at: r.ref.at,
        status: r.status,
        evidence,
        analysis: r.ai ?? r.finding,
        aiModel: r.aiModel,
        ai: !!r.ai,
      }
  }
  private queue(s: Snapshot, index: number, manual: boolean, active: Selection) {
    const pending = [...s.entries.values()].filter(
      (r) => needsAnalysis(r, active) && (manual || (r.tries < 3 && (r.retry ?? 0) <= this.now())),
    )
    const priority = pending.filter((e) => e.issue || e.signal)
    const normal = pending.filter((e) => !e.issue && !e.signal && !["已取消", "已替代"].includes(e.status))
    // Reserve every fourth slot for ordinary traffic. Stratify by source, then sample a turn.
    if (priority.length && (!normal.length || index % 4 !== 3)) return priority[0]
    const pool = normal.length ? normal : pending
    const strata = [...new Set(pool.map((e) => e.ref.source))]
    if (!strata.length) return
    const subset = pool.filter((e) => e.ref.source === strata[Math.floor(index / 4) % strata.length])
    return subset[randomInt(subset.length)]
  }
  async run(manual = false) {
    if (this.stopped || this.active) return
    const controller = (this.active = new AbortController())
    try {
      const db = this.ledger.db
      db.prepare("DELETE FROM calls WHERE date<?").run(today(this.now()) - 28)
      db.prepare("DELETE FROM searches WHERE date<?").run(today(this.now()) - 28)
      let s = this.ledger.reconcile(this.now())
      this.error = false
      for (let i = 0; i < 8 && !controller.signal.aborted; i++) {
        const { active } = this.catalog()
        if (!active) break
        const settings = this.ledger.settings(),
          used = this.used()
        if (settings.paused || used >= Number(settings.quota)) break
        const entry = this.queue(s, used, manual, active)
        if (!entry) break
        const evidence = this.evidence(entry)
        if (!evidence) break
        const list = candidates(s, entry)
        const revisions = list.map((c) => s.reviews.get(c.id)?.revision)
        const revision = entry.issue ? s.reviews.get(entry.issue)?.revision : undefined
        this.charge()
        const d = await diagnose(
          active.model,
          entry.ref.source,
          evidence,
          list,
          AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]),
        ).catch((error) => {
          if (!controller.signal.aborted) this.failure = failureMessage(error)
          return undefined
        })
        if (controller.signal.aborted || !this.current(active, Number(settings.revision))) return
        s = this.ledger.reconcile(this.now())
        const r = s.entries.get(entry.key)
        if (
          !r ||
          r.signature !== entry.signature ||
          r.issue !== entry.issue ||
          (r.issue && s.reviews.get(r.issue)?.revision !== revision)
        )
          continue
        if (!d) {
          r.retry = this.now() + 60000 * 2 ** r.tries
          r.tries = Math.min(3, r.tries + 1)
          this.ledger.save(s)
          this.error = true
          break
        }
        const target = d.match ? list[d.match - 1]?.id : undefined
        if (target && s.reviews.get(target)?.revision !== revisions[d.match - 1]) continue
        this.failure = undefined
        r.signalVersion = active.scope === "signals" ? signalVersion : undefined
        r.aiModel = active.label
        r.ai = d
        r.checked = this.now()
        r.tries = 0
        delete r.retry
        const current = r.issue ? s.reviews.get(r.issue) : undefined
        const keepSignal =
          !!r.signal && ["执行失败", "执行中断", "操作结果不确定", "仅有受理回执", "成员纠正"].includes(r.signal)
        if (keepSignal && d.verdict === "正常") {
          if (current) current.revision++
        } else if (
          !r.manual &&
          (!current || (current.state === "待复核" && !current.events.length && related(s, current.id).length === 1))
        ) {
          if (current && (target || d.verdict === "正常")) {
            s.reviews.delete(current.id)
            delete r.issue
          }
          delete r.finding
          if (d.verdict !== "正常" && (d.verdict !== "待核实" || r.signal)) {
            r.finding = d
            attach(s, r, this.now(), target ?? r.issue, d.verdict === "改善")
          }
        } else if (current) {
          if (d.verdict === "问题" || d.verdict === "待核实") r.finding = d
          current.revision++
        }
        this.ledger.save(s)
        db.prepare("UPDATE settings SET last=? WHERE id=1").run(this.now())
        await yieldTurn()
      }
    } catch {
      this.error = true
    } finally {
      this.active = undefined
    }
  }
  command(c: Command) {
    if (c.action === "设置") {
      const { options, selection } = this.catalog()
      const selected = c.model === undefined ? selection : c.model
      if (selected !== null && !options.some((o) => o.id === selected))
        throw new AnalysisError("所选模型已不可用，请刷新后重新选择")
      this.ledger.configure(c.revision, c.paused, c.limit, selected, selected !== selection)
      this.failure = undefined
      this.active?.abort()
      return
    }
    if (c.action === "分析") {
      if (!this.catalog().active) throw new AnalysisError("请先选择可用的分析模型")
      void this.run(true)
      return
    }
    const s = this.ledger.reconcile(this.now())
    if (c.action === "关联反馈" && c.feedback) {
      const f = this.feedback?.findById(c.feedback)
      if (!f || !related(s, c.id).some((e) => e.ref.uid === f.userId)) throw new Conflict()
    }
    const id = review(s, c, this.now())
    this.ledger.save(s)
    return id
  }
  summary(days: 7 | 28): Overview {
    const now = this.now()
    const s = this.ledger.reconcile(now)
    const config = this.ledger.settings()
    const { active, options, selection, catalogError } = this.catalog()
    const entries = [...s.entries.values()]
    const rows = entries.filter((r) => r.ref.at >= now - days * day)
    const issues = [...s.reviews.values()]
      .flatMap((v) => {
        const all = related(s, v.id)
        const subset = all.filter((r) => !r.positive && r.ref.at >= now - days * day)
        if (!subset.length && !v.change) return []
        const r = mainFinding(all)
        const correction = [...v.events].reverse().find((e) => e.action === "纠正")?.note
        const severity = all.some((e) => !e.positive && e.finding?.severity === "高")
          ? "高"
          : (r.finding?.severity ?? "中")
        const recent = Math.max(...all.map((e) => e.ref.at))
        return [
          {
            id: v.id,
            state: v.state,
            revision: v.revision,
            source: r.ref.source,
            title: correction?.slice(0, 80) ?? r.finding?.title ?? "来源更新，需复核",
            severity,
            strength: r.manual ? "人工标记" : r.ai ? "AI 研判" : "规则线索",
            count: distinct(subset),
            members: new Set(subset.map((e) => e.ref.owner)).size,
            recent,
            category: r.finding?.category ?? "任务达成",
            stats: verification(all, v),
          },
        ]
      })
      .sort(
        (a, b) =>
          Number(states[b.state] >= 4) - Number(states[a.state] >= 4) ||
          Number(b.severity === "高") - Number(a.severity === "高") ||
          states[b.state] - states[a.state] ||
          b.count - a.count ||
          b.members - a.members ||
          b.recent - a.recent,
      )
    const search = this.ledger.db
      .prepare("SELECT coalesce(sum(n),0) n,coalesce(sum(empty),0) empty FROM searches WHERE date>?")
      .get(today(now) - days)!
    return {
      since: this.ledger.since,
      days,
      issues,
      search: { total: Number(search.n), empty: Number(search.empty) },
      samples: rows.map((r) => ({
        key: r.key,
        at: r.ref.at,
        source: r.ref.source,
        status: r.status,
        issue: r.issue,
        positive: r.positive,
        concealed: r.concealed,
        scene: r.concealed ? "问答内容已遮盖" : (r.ai?.scene ?? "场景待分析"),
        signal: r.signal,
        elapsed: r.elapsed,
        checked: !!r.checked,
      })),
      coverage: sources.map((source) => {
        const group = rows.filter((r) => r.ref.source === source)
        const usage = new Map<string, Set<string>>()
        for (const r of group) {
          const tasks = usage.get(r.ref.owner) ?? new Set<string>()
          tasks.add(r.unit)
          usage.set(r.ref.owner, tasks)
        }
        const enabled =
          source === "超级助理"
            ? !!this.ledger.sources.access
            : source === "事件中枢"
              ? !!this.ledger.sources.routing
              : true
        return {
          source,
          enabled,
          missing: s.missing.has(source),
          total: distinct(group),
          turns: group.length,
          members: usage.size,
          repeat: [...usage.values()].filter((tasks) => tasks.size > 1).length,
          flags: group.filter((r) => r.signal).length,
          checked: group.filter((r) => r.checked).length,
          latest: group[0]?.ref.at,
        }
      }),
      analysis: {
        model: active?.label,
        choices: options.map(({ id, label, scope }) => ({ id, label, scope })),
        selection,
        unavailable: !!selection && !active,
        catalogError,
        failure: this.failure,
        paused: !!config.paused,
        limit: Number(config.quota),
        revision: Number(config.revision),
        used: this.used(),
        last: Number(config.last),
        busy: !!this.active,
        error: this.error,
        overflow: s.overflow,
        pending: entries.filter((r) => needsAnalysis(r, active) && r.tries < 3).length,
        failed: entries.filter((r) => r.tries > 0).length,
        skipped: entries.filter((r) => r.tries >= 3).length,
        spot: rows.filter((r) => !r.signal && r.checked).length,
      },
    }
  }
  detail(id: string): Detail | undefined {
    const s = this.ledger.reconcile(this.now()),
      v = s.reviews.get(id)
    if (!v) return
    const rows = related(s, id)
    const main = mainFinding(rows)
    const feedback = this.feedback?.list() ?? []
    const link = v.feedback && feedback.find((x) => x.id === v.feedback)
    const correction = [...v.events].reverse().find((e) => e.action === "纠正")?.note
    const refs = (r: Entry) => ({ key: r.key, at: r.ref.at, status: r.status, positive: r.positive, checked: !!r.ai })
    return {
      ...v,
      correction,
      feedback: link ? link.id : undefined,
      options: feedback
        .filter((f) => f.id === v.feedback || rows.some((r) => r.ref.uid === f.userId))
        .slice(0, 50)
        .map((f) => ({ id: f.id, label: f.createdAt.slice(0, 10) + " · " + mask(f.description).slice(0, 60) })),
      source: main.ref.source,
      analysis: main.finding,
      ai: !!main.ai,
      primary: main.key,
      stats: verification(rows, v),
      rows: rows.map(refs),
      available: v.change
        ? [...s.entries.values()]
            .filter((r) => !r.issue && r.ref.source === main.ref.source && r.ref.at > v.change!.at)
            .map(refs)
        : [],
    }
  }
}
