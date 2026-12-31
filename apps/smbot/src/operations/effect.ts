import { hash } from "./sources.js"

const day = 86400000
export type EvidenceRow = {
  key: string
  ref: { at: number; owner: string }
  unit: string
  environment: string
  signature: string
  elapsed?: number
  profile: {
    thread?: string
    pattern?: string
    rework: boolean
    delivery: boolean
    limited: boolean
    input: number
    calls: number
    workflow: string[]
    directClaim?: boolean
    delegated?: boolean
    attempted?: boolean
    knowledge?: boolean
    accepted: boolean
  }
}
export interface Population {
  cases: EvidenceRow[]
  controls: EvidenceRow[]
  unknown: EvidenceRow[]
  first: Map<string, number>
  opportunity?: boolean
  signal: string
  urgent?: boolean
}
export type Watch = {
  since: number
  version: string
  withdrawn?: boolean
  frozen?: string
  regression?: "通过" | "失败"
  artifact?: string
  verified?: string
}
type Lane = "cases" | "controls" | "unknown"
type Sample = EvidenceRow & { lane: Lane }
export const lanes: Lane[] = ["cases", "controls", "unknown"]
const byTime = (a: EvidenceRow, b: EvidenceRow) => a.ref.at - b.ref.at || a.key.localeCompare(b.key)
function describe(rows: Sample[]) {
  const known = rows.filter((r) => r.lane !== "unknown")
  const n = rows.length,
    k = known.length,
    f = known.filter((r) => r.lane === "cases").length
  const timings = rows.flatMap((r) => (r.elapsed && r.elapsed > 0 ? [r.elapsed] : [])).sort((a, b) => a - b)
  return {
    n,
    k,
    f,
    unknown: n - k,
    people: new Set(known.map((r) => r.ref.owner)).size,
    coverage: n ? k / n : null,
    rate: k ? f / k : null,
    low: n ? f / n : null,
    high: n ? (f + n - k) / n : null,
    rework: n ? rows.filter((r) => r.profile.rework).length / n : null,
    p90: timings.length ? timings[Math.ceil(timings.length * 0.9) - 1] : null,
    timed: timings.length,
  }
}
export type Distribution = ReturnType<typeof describe>
export function distribution(g: Population) {
  return describe(lanes.flatMap((lane) => g[lane].map((row) => ({ ...row, lane }))))
}
// Immutable definition. Equal observations in a retry chain never become new exposure.
function windowRows(g: Population, since: number, end: number) {
  const before: Sample[] = [],
    after: Sample[] = [],
    later: Sample[] = []
  let excluded = 0
  for (const lane of lanes)
    for (const r of g[lane]) {
      const first = g.first.get(r.unit)
      if (
        first === undefined ||
        first < since - 7 * day ||
        (first <= since && r.ref.at > since) ||
        (first <= end && r.ref.at > end)
      ) {
        excluded++
        continue
      }
      const target = first <= since ? before : first <= end ? after : later
      target.push({ ...r, lane })
    }
  return { before: before.sort(byTime), after: after.sort(byTime), later, excluded }
}
const commitment = (rows: Sample[]) =>
  hash(rows.map((r) => [r.key, r.signature, r.environment, r.lane, r.ref.at]))
export function freeze(g: Population, since: number) {
  return commitment(windowRows(g, since, since + 7 * day).before)
}
function comparison(before: Sample[], after: Sample[]) {
  // Same people and same execution context on both sides, weighted by baseline volume.
  type Counts = { owner: string; prev: number; bad: number; next: number; failures: number }
  const cells = new Map<string, Counts>()
  for (const [rows, isBefore] of [
    [before, true],
    [after, false],
  ] as const) {
    for (const r of rows) {
      if (r.lane === "unknown") continue
      const key = JSON.stringify([r.ref.owner, r.environment, r.profile.delivery, r.profile.limited])
      const c = cells.get(key) ?? { owner: r.ref.owner, prev: 0, bad: 0, next: 0, failures: 0 }
      const incident = Number(r.lane === "cases")
      if (isBefore) {
        c.prev++
        c.bad += incident
      } else {
        c.next++
        c.failures += incident
      }
      cells.set(key, c)
    }
  }
  const members = new Map<string, [number, number]>()
  for (const c of cells.values()) {
    if (!c.prev || !c.next) return
    const v = members.get(c.owner) ?? [0, 0]
    v[0] += c.bad - (c.prev * c.failures) / c.next
    v[1] += c.prev
    members.set(c.owner, v)
  }
  if (members.size < 5) return
  const blocks = [...members.values()]
  let state = 107
  const estimates: number[] = []
  for (let b = 0; b < 1000; b++) {
    let numerator = 0,
      denominator = 0
    for (let j = 0; j < blocks.length; j++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      const [diff, n] = blocks[Math.floor((state / 4294967296) * blocks.length)]!
      numerator += diff
      denominator += n
    }
    estimates.push(numerator / denominator)
  }
  estimates.sort((a, b) => a - b)
  return {
    delta: blocks.reduce((n, v) => n + v[0], 0) / blocks.reduce((n, v) => n + v[1], 0),
    lo: estimates[24]!,
    hi: estimates[974]!,
  }
}
export function evaluate(g: Population, w: Watch, now: number, partial = false) {
  const end = w.since + 7 * day
  const { before, after, later, excluded } = windowRows(g, w.since, end)
  const a = describe(before),
    b = describe(after)
  const fingerprint = hash([
    commitment(before),
    commitment(after),
    w.version,
    w.since,
    w.artifact,
    w.regression,
  ])
  const reasons: string[] = []
  const measured = g.signal.startsWith("latency-") || g.signal.startsWith("input-") || g.signal === "reads"
  const repeated = !g.opportunity && (later.some((r) => r.lane === "cases") || (!measured && b.f > 0))
  if (w.withdrawn) reasons.push("运行版本已撤回")
  if (partial) reasons.push("来源未覆盖，不能确认效果")
  if (w.version === "手动确认") reasons.push("仅有时间对照，尚未匹配发布标记")
  if (w.frozen !== commitment(before)) reasons.push("冻结基线缺失或已变化，需重新建立对照")
  if (!a.f) reasons.push("基线没有同类问题")
  if (
    g.opportunity ||
    g.signal.startsWith("finding-") ||
    (g.signal.startsWith("check-") && g.signal !== "check-清单数量") ||
    g.signal.startsWith("latency-") ||
    g.signal.startsWith("input-")
  )
    reasons.push("抽样、动态阈值或使用机会仅作观察，不能据此认定修复")
  if (!b.n) {
    reasons.push(now < end ? "平台将自动跟踪同类新任务" : "观察期内没有同类新任务")
  } else if (a.n) {
    if (now < end) reasons.push("尚未满 7 天")
    if (a.k < 30 || b.k < 30 || a.people < 5 || b.people < 5) reasons.push("每侧需 30 个可判任务及 5 位成员")
    if (
      (a.coverage ?? 0) < 0.9 ||
      (b.coverage ?? 0) < 0.9 ||
      Math.abs((a.coverage ?? 0) - (b.coverage ?? 0)) > 0.0500001
    )
      reasons.push("覆盖不足 90% 或相差超过 5 个百分点")
    if (
      (b.rework ?? 0) > (a.rework ?? 0) + 0.05 ||
      (a.p90 && (!b.p90 || b.p90 > a.p90 * 1.2 || b.timed / b.n + 0.05 < a.timed / a.n))
    )
      reasons.push("返工、耗时或耗时可见性恶化")
  }
  if (w.regression !== "通过" || !w.artifact)
    reasons.push(w.regression === "失败" ? "隔离回归失败" : "缺少旧版失败、新版通过和反例通过的回归记录")
  if (repeated) reasons.push("改后出现同类问题，请复核新证据")
  let interval: ReturnType<typeof comparison>
  if (!reasons.length) {
    interval = comparison(before, after)
    if (!interval) reasons.push("成员与执行环境不可匹配")
    else if (
      interval.lo <= 0 ||
      interval.lo === interval.hi ||
      interval.delta < 0.05 ||
      a.low! - b.high! < 0.05 - 1e-9
    )
      reasons.push("改善未达到 5 个百分点，或区间不足以排除波动和未知结果")
  }
  return {
    before: a,
    after: b,
    excluded,
    end,
    repeated,
    reasons,
    interval,
    fingerprint,
    verified: !reasons.length && fingerprint === w.verified,
    regression: w.regression,
    artifact: w.artifact,
  }
}
export type EffectReport = ReturnType<typeof evaluate>

// A rapid repeat in the same conversation may be a retry. Keep every row for
// audit and rate calculations, but use one representative for corroboration.
export function independent<T extends EvidenceRow>(rows: T[]) {
  const latest = new Map<string, number>()
  return [...rows]
    .sort(byTime)
    .reverse()
    .filter((r) => {
      if (!r.profile.thread || !r.profile.pattern) return true
      const key = hash([r.ref.owner, r.profile.thread, r.profile.pattern])
      const at = latest.get(key)
      if (at !== undefined && at - r.ref.at <= 30 * 60000) return false
      latest.set(key, r.ref.at)
      return true
    })
}
export function recurrence(g: Population) {
  const distinct = independent(g.cases)
  const owners = new Set(distinct.map((r) => r.ref.owner)).size
  const days = new Set(distinct.map((r) => Math.floor((r.ref.at + 28800000) / day))).size
  return {
    independent: distinct.length,
    owners,
    days,
    recurring: distinct.length >= 3 && (owners > 1 || days >= 2),
  }
}
