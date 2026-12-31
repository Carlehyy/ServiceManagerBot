import { Automation, today } from "./automation.js"
import { HistoryIndex } from "./history-index.js"
import { Advisor, type adviceCommand, type problemCommand } from "./advisor.js"
import type { z } from "zod"
import { groupInstruction, rejectionReason } from "./synthesis.js"
import { alarming, facts, indicators, verdict, labelRevision, quality, snapshot } from "./quality.js"
import { ruleFinding } from "./checks.js"
import { assess, automatic, eligible, recordChecks } from "./assessment.js"
import type { Attempt, Detail, Original, Overview } from "./contract.js"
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
import {
  AnalysisError,
  CitationError,
  diagnose,
  localRequest,
  failureMessage,
  type Candidate,
  type Model,
} from "./diagnosis.js"
import { mainFinding, related, review } from "./review.js"
import { contextFor } from "./context.js"
import { redactor } from "./semantic.js"
import { signatureOf, hash, mask, sources } from "./sources.js"

const rubric = "语义核验 4.2"
function canRun(r: Entry, s: Snapshot) {
  return r.benchmark ? !!r.label && !!r.ai && !r.concealed && !r.parent : eligible(r, s)
}
function viewState(v: import("./ledger.js").Review, rows: Entry[]): keyof typeof states {
  return automatic(v) && rows.length && rows.every((r) => r.superseded) ? "重评未复现" : v.state
}
const states = { 重评未复现: -1, 疑似复发: 5, 待复核: 4, 已确认: 3, 待验证: 2, 已验证: 1, 误报: 0 }
function candidates(s: Snapshot, r: Entry, semantic: boolean) {
  const result: Candidate[] = []
  for (const v of [...s.reviews.values()].sort((a, b) => Number(!!b.change) - Number(!!a.change))) {
    if (v.state === "误报" || v.id === r.issue) continue
    const rows = related(s, v.id)
    if (viewState(v, rows) === "重评未复现") continue
    const e = mainFinding(rows)
    if (rows.some((x) => (x.parent ? s.entries.get(x.parent) : x)?.profile?.exercise !== r.profile?.exercise))
      continue
    const d = e?.finding
    if (
      !d ||
      e.ref.source !== r.ref.source ||
      e.profile?.exercise !== r.profile?.exercise ||
      !rows.some((x) => x.environment === r.environment) ||
      (v.change && rows.some((x) => x.unit === r.unit))
    )
      continue
    if (v.change && r.ref.at <= v.change.at) continue
    result.push({
      id: v.id,
      title: semantic
        ? e.manual
          ? d.category
          : d.title
        : ([...v.events]
            .reverse()
            .find((e) => e.action === "纠正")
            ?.note.slice(0, 80) ?? d.title),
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
// Keep the third failure recoverable, including existing ledgers. Bound
// further spend even when a provider deterministically rejects the input.
const retryMinutes = [1, 2, 30, 120, 480, 1440]
const signalVersion = 2
function needsAnalysis(r: Entry, s: Snapshot, active?: Selection, semantic = false) {
  if (
    r.concealed ||
    r.parent ||
    ((r.profile?.exercise || r.profile?.failure === "已确认停止") && !r.benchmark)
  )
    return false
  if (!r.checked) return true
  if (semantic) return !!active && r.recheck === active.id && canRun(r, s)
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
  private readonly history: HistoryIndex
  private readonly automation: Automation
  private readonly started: number
  private readonly advisor: Advisor
  private timer?: NodeJS.Timeout
  private active?: AbortController
  private stopped = false
  private error = false
  private failure?: string
  private waiting?: { key: string; reason: string }
  constructor(
    readonly ledger: Ledger,
    readonly model?: Model,
    readonly feedback?: FeedbackStore,
    readonly now = Date.now,
    private readonly platform?: PlatformModels,
    private readonly cloud?: PlatformModels,
  ) {
    this.started = now()
    this.automation = new Automation(ledger)
    this.history = new HistoryIndex(ledger)
    this.advisor = new Advisor(ledger, now())
  }
  private expanded(s = this.ledger.reconcile(this.now())) {
    return this.history.extend(s, this.now())
  }
  problem(c: z.infer<typeof problemCommand>) {
    return this.advisor.problem(this.expanded(), this.now(), c, this.modelKey())
  }
  private modelKey() {
    const { active, semantic } = this.catalog()
    return active && ((semantic && this.ledger.groups()) || active.scope === "private")
      ? (semantic ? "semantic:" : "private:") + active.id
      : undefined
  }
  decide(c: z.infer<typeof adviceCommand>) {
    const s = this.ledger.reconcile(this.now())
    const full = this.expanded(s)
    const now = this.now()
    const key = this.modelKey()
    if (c.action === "已读") {
      const { alert } = this.health(s, now, this.advisor.brief(full, now, 7, key).readyAt)
      if (alert && c.alerts.includes(alert)) this.automation.acknowledge(alert)
    }
    this.advisor.decide(full, now, c, key)
  }
  attention() {
    const now = this.now()
    const s = this.ledger.reconcile(now)
    const board = this.advisor.brief(this.expanded(s), now, 7, this.modelKey())
    const alerts = board.items.flatMap((i) => (i.alert ? [i.alert] : []))
    const { alert } = this.health(s, now, board.readyAt)
    if (alert) alerts.push(alert)
    return { count: alerts.length, revision: hash(alerts) }
  }
  private health(s: Snapshot, now: number, readyAt: number) {
    const { selection, active, semantic } = this.catalog()
    const pending = [...s.entries.values()].filter((r) => needsAnalysis(r, s, active, semantic))
    const key = this.modelKey()
    const stalled = !this.active && now - Math.max(readyAt, this.started) > 5 * 60000
    return this.automation.report(
      now,
      key,
      pending.length,
      !!selection && !active,
      semantic,
      stalled,
      pending.some((r) => r.tries >= 3),
      key && this.waiting?.key === key ? this.waiting.reason : undefined,
    )
  }
  private catalog() {
    const { options, catalogError } = availableModels(this.model, this.platform, this.cloud)
    const stored = this.ledger.selection()
    const semantic = !!stored?.startsWith("semantic:")
    const saved = semantic ? stored!.slice("semantic:".length) : stored
    // Upgrades keep a previously configured private endpoint. Never auto-select a public provider.
    const selection = saved === undefined ? (options.find((m) => m.scope === "private")?.id ?? null) : saved
    const active = options.find((m) => m.id === selection)
    return { options, catalogError, selection, active, semantic }
  }
  private current(m: Selection, revision: number, preview = false) {
    if (this.stopped || this.ledger.settings().revision !== revision) return false
    const { active, options } = this.catalog()
    const next = preview ? options.find((o) => o.id === m.id) : active
    return next?.id === m.id && next.revision === m.revision
  }
  private singles() {
    const b = this.automation.budget(this.now(), !!this.modelKey())
    return b.used < b.limit && b.singleUsed < b.singleLimit ? b.singleUsed : undefined
  }
  async trial(modelId: string, key: string, revision: number, semantic = false) {
    const settings = this.ledger.settings()
    if (settings.revision !== revision) throw new Conflict()
    if (this.stopped || this.active) throw new AnalysisError("分析正在进行，请稍后再试")
    const chosen = this.catalog().options.find((m) => m.id === modelId)
    if (!chosen) throw new AnalysisError("所选模型已不可用，请刷新后重新选择")
    if (this.singles() === undefined) throw new AnalysisError("已达到今日单案分析上限")
    const s = this.ledger.reconcile(this.now())
    const entry = s.entries.get(key)
    if (entry?.parent) throw new AnalysisError("请选择原始案例")
    if (entry?.concealed) throw new AnalysisError("问答均已遮盖，已跳过模型分析")
    const evidence = entry && this.evidence(entry)
    if (!entry || !evidence) throw new AnalysisError("案例已失效，请重新选择")
    if (semantic && chosen.scope !== "signals") throw new AnalysisError("请选择平台模型")
    const context = semantic ? contextFor(this.ledger.sources, s, entry, evidence) : undefined
    const controller = (this.active = new AbortController())
    try {
      this.automation.charge(this.now())
      const result = await diagnose(
        chosen.model,
        entry.ref.source,
        evidence,
        [],
        AbortSignal.any([controller.signal, AbortSignal.timeout(semantic ? 145000 : 60000)]),
        context,
      ).catch((error) => {
        throw new AnalysisError(failureMessage(error))
      })
      if (
        controller.signal.aborted ||
        !this.current(chosen, revision, true) ||
        !this.valid(this.ledger.reconcile(this.now()), entry, context)
      )
        throw new Conflict()
      return {
        result: assess(result, context?.observations ?? [], context),
        model: chosen.label,
        used: this.used(),
      }
    } finally {
      this.active = undefined
    }
  }
  start() {
    const tick = () => {
      if (this.cloud?.refresh)
        void this.cloud
          .refresh()
          .catch(() => undefined)
          .then(() => this.run(false, true))
      else void this.run(false, true)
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
      if (user)
        this.ledger.remember({ source: "超级助理", uid, room, id, owner: hash(user.owner), at: this.now() })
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
    if (sample && signatureOf(sample) === r.signature) return sample.evidence
  }
  private valid(s: Snapshot, entry: Entry, context?: ReturnType<typeof contextFor>) {
    const next = s.entries.get(entry.key)
    if (next?.signature !== entry.signature || next.profile?.exercise !== entry.profile?.exercise)
      return false
    if (!context) return true
    const evidence = this.evidence(next)
    return !!evidence && hash(context) === hash(contextFor(this.ledger.sources, s, next, evidence))
  }
  raw(key: string): Original | undefined {
    const s = this.expanded()
    const r = s.entries.get(key)
    if (!r) return
    const origin = r.parent ? s.entries.get(r.parent) : r
    if (!origin) return
    const evidence = this.evidence(r)
    if (evidence)
      return {
        source: r.ref.source,
        at: r.ref.at,
        status: r.status,
        evidence,
        analysis: r.decision ?? r.ai ?? r.finding,
        modelVerdict: origin.ai?.verdict,
        attempts: origin.attempts,
        quality: quality(origin),
        indicators: facts(origin),
        reference:
          origin.ai && !origin.recheck && !origin.concealed
            ? { key: origin.key, revision: labelRevision(origin), options: indicators }
            : undefined,
        analysisVersion: origin.analysisVersion,
        observations: origin.observations?.map((o) => ({
          ...o,
          issue:
            o.kind === "耗时异常"
              ? (origin.extras?.find((x) => x.ruleKind === o.kind)?.issue ?? origin.issue)
              : origin.issue,
        })),
        aiModel: r.aiModel,
        mode: r.mode,
        previous: r.previous,
        checks: origin.checks,
        ai: !!r.ai && !r.decision,
      }
  }
  // A later comparison can make a previously ordinary turn stand out.
  // Reconcile only clean, untouched peers. No extra model calls or replays.
  private backfill(s: Snapshot, keys: string[]) {
    for (const key of keys) {
      const r = s.entries.get(key)
      if (
        !r ||
        r.recheck ||
        r.profile?.exercise ||
        r.mode !== "脱敏语义" ||
        r.issue ||
        r.manual ||
        r.positive ||
        !r.checked ||
        !r.ai ||
        verdict(r) !== "正常" ||
        r.observations?.length ||
        r.extras?.length
      )
        continue
      const e = this.evidence(r)
      if (!e) continue
      const ctx = contextFor(this.ledger.sources, s, r, e)
      const slow = ctx.observations?.find((o) => o.kind === "耗时异常")
      if (!slow) continue
      r.previous = snapshot(r)
      r.decision = r.finding = ruleFinding(slow)
      r.analysisVersion = rubric
      r.checks = [...(r.checks ?? []).filter((x) => !x.includes("耗时中位数")), redactor()(slow.result)]
      r.labelVersion = (r.labelVersion ?? 0) + 1
      delete r.audit
      attach(s, r, this.now())
      recordChecks(s, r, [slow], this.now())
    }
  }
  private queue(
    s: Snapshot,
    index: number,
    manual: boolean,
    active: Selection,
    semantic: boolean,
    attempted: Set<string>,
    focus: Set<string>,
    recover: boolean,
  ) {
    const due = [...s.entries.values()].filter(
      (r) =>
        !attempted.has(r.key) &&
        needsAnalysis(r, s, active, semantic) &&
        (manual || (r.retry ?? 0) <= this.now()),
    )
    const pending = manual ? due : due.filter((e) => e.tries < 3)
    // Recover at most one overdue case per timer tick, after fresh work.
    if (recover && !pending.length)
      return due.sort((a, b) => (a.retry ?? 0) - (b.retry ?? 0) || a.ref.at - b.ref.at)[0]
    // Finish the explicitly selected cohort first, oldest evidence first.
    const requested = pending
      .filter((e) => e.recheck)
      .sort((a, b) => a.tries - b.tries || a.ref.at - b.ref.at)
    if (requested.length) return requested[0]
    if (
      semantic &&
      [...s.entries.values()].some((e) => e.recheck === active.id && canRun(e, s) && e.tries < 3)
    )
      return
    const priority = pending.filter((e) => e.issue || e.signal || focus.has(e.key))
    const normal = pending.filter((e) => !e.issue && !e.signal && !["已取消", "已替代"].includes(e.status))
    // Reserve every fourth slot for ordinary traffic. Stratify by source, then sample a turn.
    if (priority.length && (!normal.length || index % 4 !== 3))
      return priority.find((e) => focus.has(e.key)) ?? priority[0]
    const pool = normal.length ? normal : pending
    const strata = [...new Set(pool.map((e) => e.ref.source))]
    if (!strata.length) return
    const subset = pool.filter((e) => e.ref.source === strata[Math.floor(index / 4) % strata.length])
    return subset[randomInt(subset.length)]
  }
  private async synthesize(s: Snapshot, controller: AbortController) {
    const { active } = this.catalog()
    const key = this.modelKey()
    const settings = this.ledger.settings()
    if (!active || !key || settings.paused || s.missing.size || s.overflow || s.protected.size) return false
    const now = this.now()
    const b = this.automation.budget(now, true)
    if (b.used >= b.limit || b.groupUsed >= b.groupLimit) return false
    const job = this.advisor.prepare(s, key, now, active.label)
    if (job.idle) {
      this.waiting = { key, reason: job.idle }
      return false
    }
    this.waiting = undefined
    const id = this.automation.charge(now, key)!
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(145000)])
    const data = JSON.stringify(job.input)
    const prompt = groupInstruction(job.input)
    let received = false
    try {
      const text =
        "infer" in active.model
          ? await active.model.infer(prompt, data, signal)
          : await localRequest(active.model, data, signal, prompt)
      if (controller.signal.aborted) return true
      if (signal.aborted || !this.current(active, Number(settings.revision))) throw new Error()
      received = true
      if (typeof text !== "string" || text.length > 65536) throw new Error()
      const next = this.expanded()
      const result =
        next.overflow || next.missing.size || next.protected.size ? undefined : job.commit(next, text)
      this.automation.finish(
        id,
        this.now(),
        result === undefined ? "证据变化" : result ? "已形成建议" : "未发现共性",
      )
    } catch (error) {
      if (!controller.signal.aborted)
        this.automation.finish(
          id,
          this.now(),
          received ? `结果校验失败（${rejectionReason(error)}）` : "调用失败",
        )
    }
    return true
  }
  async run(manual = false, scheduled = false) {
    if (this.stopped || this.active) return
    const controller = (this.active = new AbortController())
    try {
      const db = this.ledger.db
      db.prepare("DELETE FROM operations_syntheses WHERE date<?").run(today(this.now()) - 28)
      db.prepare("DELETE FROM calls WHERE date<?").run(today(this.now()) - 28)
      db.prepare("DELETE FROM searches WHERE date<?").run(today(this.now()) - 28)
      let s = this.ledger.reconcile(this.now())
      this.error = false
      if (s.overflow) await this.history.refresh(s, this.now(), controller.signal)
      else this.history.prune(this.now())
      if (controller.signal.aborted) return
      if (s.overflow) s = this.ledger.reconcile(this.now())
      this.advisor.tick(this.expanded(s), this.now())
      // Run a ready topic before the slower single-case queue. If none was
      // ready, the batch may supply the missing evidence for this same tick.
      const ran = scheduled && (await this.synthesize(this.expanded(s), controller))
      if (controller.signal.aborted) return
      if (ran) s = this.ledger.reconcile(this.now())
      const key = this.modelKey()
      const label = this.catalog().active?.label
      const focus =
        scheduled && key && label && !this.ledger.settings().paused
          ? this.advisor.priorities(this.expanded(s), this.now(), key, label)
          : new Set<string>()
      const attempted = new Set<string>()
      let recover = scheduled && !manual
      for (let i = 0; i < 8 && !controller.signal.aborted; i++) {
        const { active, semantic } = this.catalog()
        if (!active) break
        const settings = this.ledger.settings(),
          used = this.singles()
        if (settings.paused || used === undefined) break
        const entry = this.queue(s, used, manual, active, semantic, attempted, focus, recover)
        if (!entry) break
        if (entry.tries >= 3) recover = false
        const evidence = this.evidence(entry)
        if (!evidence) break
        const context = semantic ? contextFor(this.ledger.sources, s, entry, evidence) : undefined
        // Reassess historical cases without any previous model judgment or review hints.
        const list = entry.recheck ? [] : candidates(s, entry, semantic)
        const revisions = list.map((c) => s.reviews.get(c.id)?.revision)
        const revision = entry.issue ? s.reviews.get(entry.issue)?.revision : undefined
        attempted.add(entry.key)
        const started = Date.now()
        const attempt: Attempt = { status: "已发起" }
        entry.attempts = [...(entry.attempts ?? []).slice(-19), attempt]
        this.ledger.save(s)
        this.automation.charge(this.now())
        const raw = await diagnose(
          active.model,
          entry.ref.source,
          evidence,
          list,
          AbortSignal.any([controller.signal, AbortSignal.timeout(semantic ? 145000 : 60000)]),
          context,
        ).catch((error) => {
          if (!controller.signal.aborted) {
            this.failure = failureMessage(error)
            attempt.status =
              error instanceof CitationError
                ? error.reason
                : this.failure.includes("格式")
                  ? "格式错误"
                  : this.failure.includes("引用")
                    ? "引用无效"
                    : this.failure.includes("超时")
                      ? "超时"
                      : /受限|限流/.test(this.failure)
                        ? "限流"
                        : "调用失败"
          }
          return undefined
        })
        if (controller.signal.aborted || !this.current(active, Number(settings.revision))) return
        s = this.ledger.reconcile(this.now())
        const r = s.entries.get(entry.key)
        attempt.ms = Math.max(0, Date.now() - started)
        if (
          !r ||
          !this.valid(s, entry, context) ||
          r.issue !== entry.issue ||
          (r.issue && s.reviews.get(r.issue)?.revision !== revision)
        ) {
          if (r && r.signature === entry.signature) {
            attempt.status = "上下文变化"
            r.attempts = entry.attempts
            this.ledger.save(s)
          }
          continue
        }
        r.attempts = entry.attempts
        if (!raw) {
          // Preserve earlier conclusions during recheck. New deterministic findings
          // are still actionable while inference is temporarily unavailable.
          if (!r.recheck && !r.issue && !r.manual && context?.observations?.length) {
            const o = context.observations.find((x) => x.kind !== "耗时异常") ?? context.observations[0]!
            r.finding = ruleFinding(o)
            r.checks = context.observations.map((x) => x.result)
            attach(s, r, this.now())
            recordChecks(s, r, context.observations, this.now())
          }
          r.tries = Math.min(retryMinutes.length, r.tries + 1)
          r.retry = this.now() + 60000 * retryMinutes[r.tries - 1]!
          this.ledger.save(s)
          this.error = true
          if (!semantic || attempt.status === "限流" || attempt.status === "调用失败") break
          continue
        }
        const observations = context?.observations ?? []
        const d = assess(raw, observations, context)
        const target = d.match ? list[d.match - 1]?.id : undefined
        if (target && s.reviews.get(target)?.revision !== revisions[d.match - 1]) {
          attempt.status = "上下文变化"
          this.ledger.save(s)
          continue
        }
        attempt.status = "成功"
        const protect = !!r.benchmark && !eligible(r, s)
        const preserve = !!(r.recheck && r.issue)
        const replaying = !!r.recheck
        this.failure = undefined
        if (r.recheck && r.ai) r.previous = snapshot(r)
        delete r.audit
        delete r.recheck
        delete r.benchmark
        r.indicators = context?.indicators
        r.analysisVersion = context ? rubric : undefined
        r.mode = semantic ? "脱敏语义" : active.scope === "signals" ? "分类分析" : "私有分析"
        if (context) {
          const redact = redactor(context.identities)
          redact(evidence.question)
          r.checks = context.checks?.map(redact)
        } else delete r.checks
        r.signalVersion = active.scope === "signals" ? signalVersion : undefined
        r.aiModel = active.label
        r.ai = raw
        r.decision = d === raw ? undefined : d
        r.checked = this.now()
        r.tries = 0
        delete r.retry
        if (protect) {
          r.observations = observations
          this.ledger.save(s)
          db.prepare("UPDATE settings SET last=? WHERE id=1").run(this.now())
          await yieldTurn()
          continue
        }
        const current = r.issue ? s.reviews.get(r.issue) : undefined
        const keepSignal =
          !!r.signal &&
          ["执行失败", "执行中断", "操作结果不确定", "仅有受理回执", "成员纠正"].includes(r.signal)
        if (
          current &&
          automatic(current) &&
          !r.manual &&
          d.verdict === "正常" &&
          context?.indicators?.includes("中断恢复") &&
          current.events.length
        ) {
          r.superseded = true
          r.finding = d
          current.revision++
        } else if (preserve && current) {
          // An explicit recheck must never delete, move or merge the original review.
          r.superseded = !alarming(d.verdict) && !keepSignal
          if (alarming(d.verdict)) r.finding = d
          for (const x of r.extras ?? []) x.superseded = !observations.some((o) => o.kind === x.ruleKind)
          current.revision++
        } else if (keepSignal && d.verdict === "正常") {
          if (current) current.revision++
        } else if (
          !r.manual &&
          (!current ||
            (current.state === "待复核" && !current.events.length && related(s, current.id).length === 1))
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
          if (["问题", "疑似问题", "待核实"].includes(d.verdict)) r.finding = d
          current.revision++
        }
        if (context && !r.manual && (!current || automatic(current)))
          recordChecks(s, r, observations, this.now())
        if (context && !replaying) this.backfill(s, context.slowerPeers ?? [])
        this.ledger.save(s)
        db.prepare("UPDATE settings SET last=? WHERE id=1").run(this.now())
        await yieldTurn()
      }
      if (!controller.signal.aborted) {
        s = this.ledger.reconcile(this.now())
        s = this.expanded(s)
        this.advisor.tick(s, this.now())
        if (scheduled && !ran) await this.synthesize(s, controller)
      }
    } catch {
      this.error = true
    } finally {
      this.active = undefined
    }
  }
  command(c: Command) {
    if (c.action === "评估标注") {
      const s = this.ledger.reconcile(this.now())
      const used = new Set<string>()
      for (const item of c.items) {
        const r = s.entries.get(item.key)
        if (
          !r ||
          r.parent ||
          r.concealed ||
          !r.ai ||
          r.recheck ||
          used.has(item.key) ||
          item.revision !== labelRevision(r) ||
          (c.origin === "独立复核" && (r.label?.origin === "管理员" || !item.expected))
        )
          throw new Conflict()
        used.add(item.key)
        r.labelVersion = (r.labelVersion ?? 0) + 1
        if (!item.expected) delete r.audit
        if (item.audit) {
          if (!item.expected) throw new Conflict()
          r.audit = Object.values(item.audit).every((v) => v === "未评") ? undefined : item.audit
          // Reviewing this diagnosis alone must not relabel independent evidence.
          if (r.label?.expected === item.expected && r.label.signals.join() === item.signals.join()) continue
        }
        r.label = item.expected
          ? {
              expected: item.expected,
              signals: [...new Set(item.signals)],
              origin: c.origin ?? "管理员",
              at: this.now(),
            }
          : undefined
      }
      this.ledger.save(s)
      return
    }
    if (c.action === "设置") {
      const { options, selection, semantic } = this.catalog()
      const selected = c.model === undefined ? selection : c.model
      if (selected !== null && !options.some((o) => o.id === selected))
        throw new AnalysisError("所选模型已不可用，请刷新后重新选择")
      const next = c.semantic ?? (selected === selection && semantic)
      if ((next && !options.some((o) => o.id === selected && o.scope === "signals")) || (!next && c.recheck))
        throw new AnalysisError("历史重评需选择平台模型的脱敏语义分析")
      const changed = selected !== selection || semantic !== next
      const updates = new Map<string, Entry>()
      if (changed || c.recheck) {
        const s = this.ledger.reconcile(this.now())
        if (changed)
          for (const r of s.entries.values())
            if (r.recheck) {
              delete r.recheck
              delete r.benchmark
              r.tries = 0
              delete r.retry
              updates.set(r.key, r)
            }
        for (const key of new Set(c.recheck)) {
          const r = s.entries.get(key)
          if (
            !r ||
            r.recheck ||
            (c.benchmark ? !r.label || !r.ai || r.parent || r.concealed : !eligible(r, s, !!c.includePending))
          )
            throw new Conflict()
          r.benchmark = c.benchmark
          r.recheck = selected!
          r.attempts = []
          r.tries = 0
          delete r.retry
          updates.set(key, r)
        }
      }
      this.ledger.configure(
        c.revision,
        c.paused,
        c.limit,
        next ? "semantic:" + selected : selected,
        changed,
        [...updates.values()],
        next && (c.groups ?? (!changed && this.ledger.groups())),
      )
      this.waiting = undefined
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
    const { active, options, selection, catalogError, semantic } = this.catalog()
    const entries = [...s.entries.values()].filter((r) => !r.parent)
    const rows = entries.filter((r) => r.ref.at >= now - days * day)
    const issues = [...s.reviews.values()]
      .flatMap((v) => {
        const all = related(s, v.id).filter(
          (e) =>
            !automatic(v) ||
            e.manual ||
            (!(e.parent ? s.entries.get(e.parent) : e)?.profile?.exercise &&
              (e.parent ? s.entries.get(e.parent) : e)?.profile?.failure !== "已确认停止"),
        )
        if (!all.length) return []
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
            state: viewState(v, all),
            revision: v.revision,
            source: r.ref.source,
            title: correction?.slice(0, 80) ?? r.finding?.title ?? "来源更新，需复核",
            severity,
            strength: r.manual
              ? "人工标记"
              : r.parent || r.decision
                ? "规则核验"
                : r.ai
                  ? "AI 研判"
                  : "规则线索",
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
    const brief = this.advisor.brief(this.expanded(s), now, days, this.modelKey())
    return {
      brief,
      since: this.ledger.since,
      days,
      issues,
      search: { total: Number(search.n), empty: Number(search.empty) },
      samples: rows.map((r) => ({
        exercise: r.profile?.exercise,
        exerciseReason: r.profile?.exerciseReason,
        key: r.key,
        at: r.ref.at,
        source: r.ref.source,
        status: r.status,
        issue: r.issue,
        positive: r.positive,
        verdict: verdict(r),
        mode: r.mode,
        requested: !!r.recheck && canRun(r, s),
        labelRevision: labelRevision(r),
        indicators: facts(r),
        quality: quality(r),
        eligible: eligible(r, s) && !r.recheck,
        concealed: r.concealed,
        scene: r.concealed ? "问答内容已遮盖" : (r.ai?.scene ?? "场景待分析"),
        signal: r.signal,
        elapsed: r.elapsed,
        checked: !!r.checked,
      })),
      coverage: sources.map((source) => {
        const group = rows.filter((r) => !r.profile?.exercise && r.ref.source === source)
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
        automation: this.health(s, now, brief.readyAt),
        groups: this.ledger.groups(),
        semantic,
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
        pending: entries.filter((r) => needsAnalysis(r, s, active, semantic)).length,
        failed: entries.filter((r) => !r.profile?.exercise && r.tries > 0).length,
        skipped: entries.filter(
          (r) => !r.profile?.exercise && r.tries >= 3 && !needsAnalysis(r, s, active, semantic),
        ).length,
        spot: rows.filter((r) => !r.profile?.exercise && !r.signal && r.checked).length,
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
    const refs = (r: Entry) => ({
      key: r.key,
      at: r.ref.at,
      status: r.status,
      positive: r.positive,
      checked: !!r.ai,
    })
    return {
      ...v,
      state: viewState(v, rows),
      correction,
      feedback: link ? link.id : undefined,
      options: feedback
        .filter((f) => f.id === v.feedback || rows.some((r) => r.ref.uid === f.userId))
        .slice(0, 50)
        .map((f) => ({
          id: f.id,
          label: f.createdAt.slice(0, 10) + " · " + mask(f.description).slice(0, 60),
        })),
      source: main.ref.source,
      analysis: main.finding,
      ai: !!main.ai && !main.decision,
      primary: main.key,
      stats: verification(rows, v),
      rows: rows.map(refs),
      available: v.change
        ? [...s.entries.values()]
            .filter(
              (r) => !r.parent && !r.issue && r.ref.source === main.ref.source && r.ref.at > v.change!.at,
            )
            .map(refs)
        : [],
    }
  }
}
