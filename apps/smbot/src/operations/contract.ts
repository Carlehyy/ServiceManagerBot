export interface Finding {
  title: string
  scene: string
  category: string
  severity: string
  verdict: string
  goal: string
  result: string
  refs: ("question" | "answer" | "receipt" | "steps")[]
  cause: string
  alternative: string
  missing: string
  suggestion: string
  test: string
}
type Stats = { before: number; observed: number; failed: number; passed: number }
export interface Issue {
  id: string
  revision: number
  title: string
  severity: string
  category: string
  strength: string
  source: string
  state: string
  count: number
  members: number
  recent: number
  stats: Stats
}
export interface CaseRef {
  key: string
  at: number
  status: string
  positive?: boolean
  checked: boolean
}
export type Audit = {
  cause: "未评" | "有依据" | "需改进"
  advice: "未评" | "可行" | "需改进"
  test: "未评" | "可验证" | "需改进"
}
export interface Quality {
  audit?: Audit
  previousAudit?: Audit
  expected: "应告警" | "不告警" | "需核实"
  signals: string[]
  origin: "独立复核" | "管理员"
  at: number
  result: string
  modelResult: string
  judgment: string
  priorJudgment?: string
  before?: string
  delta?: string
  missing: string[]
}
export interface SampleRow extends CaseRef {
  exercise?: string
  exerciseReason?: string
  verdict?: string
  mode?: string
  requested?: boolean
  labelRevision: string
  indicators?: string[]
  quality?: Quality
  eligible?: boolean
  concealed?: boolean
  source: string
  issue?: string
  scene: string
  signal?: string
  elapsed?: number
}
export interface Overview {
  brief: Brief
  since: number
  days: number
  issues: Issue[]
  samples: SampleRow[]
  analysis: {
    automation: {
      singleLimit: number
      singleUsed: number
      groupLimit: number
      groupUsed: number
      completed: number
      confirmed: number
      lastGroup: number
      status: string
      warning?: string
      alert?: string
    }
    groups: boolean
    semantic: boolean
    model?: string
    choices: { id: string; label: string; scope: "private" | "signals" }[]
    selection: string | null
    unavailable: boolean
    catalogError: boolean
    failure?: string
    busy: boolean
    paused: boolean
    error: boolean
    overflow: boolean
    used: number
    limit: number
    revision: number
    last: number
    pending: number
    failed: number
    spot: number
    skipped: number
  }
  coverage: {
    source: string
    enabled: boolean
    missing: boolean
    total: number
    turns: number
    members: number
    repeat: number
    flags: number
    checked: number
    latest?: number
  }[]
  search: { total: number; empty: number }
  resources?: { samples: number; online: number; sent: number; failed: number }
}
export interface Detail {
  id: string
  revision: number
  state: string
  source: string
  analysis?: Finding
  ai: boolean
  primary: string
  stats: Stats
  correction?: string
  rows: CaseRef[]
  available: CaseRef[]
  feedback?: string
  options: { id: string; label: string }[]
  events: { at: number; action: string; note: string }[]
  change?: { version: string; at: number; description: string; expected: string; passed?: boolean }
}
export type Attempt = {
  status:
    | "已发起"
    | "成功"
    | "格式错误"
    | "引用无效"
    | "引用不可见字段"
    | "引用证据不足"
    | "引用关联无效"
    | "超时"
    | "限流"
    | "调用失败"
    | "上下文变化"
  ms?: number
}
export interface Original {
  modelVerdict?: string
  attempts?: Attempt[]
  observations?: { kind: string; result: string; issue?: string }[]
  aiModel?: string
  mode?: string
  previous?: {
    audit?: Audit
    verdict: string
    mode?: string
    modelVerdict?: string
    model?: string
    at?: number
    version?: string
    indicators?: string[]
  }
  reference?: { key: string; revision: string; options: readonly string[] }
  quality?: Quality
  indicators?: string[]
  analysisVersion?: string
  checks?: string[]
  ai: boolean
  source: string
  at: number
  status: string
  analysis?: Finding
  evidence: { question: string; answer: string; receipt: string; steps?: string }
}

export type Dimension = "质量" | "需求" | "效率" | "使用" | "性能与成本"
export type InsightState =
  | "待决定"
  | "已采纳"
  | "已暂缓"
  | "不适用"
  | "观察中"
  | "疑似复发"
  | "有改善迹象"
  | "未见改善"
  | "版本已撤回"
  | "已验证"
  | "待验收"
export interface Insight {
  scopes?: number
  id: string
  revision: string
  source: string
  dimension: Dimension
  title: string
  analysis: string
  action: string
  test: string
  priority: string
  urgent: boolean
  alert?: string
  state: InsightState
  affected: number
  controls: number
  members: number
  latest: number
  comparison: string
  effect?: string
  since?: number
  version?: string
  issue?: string
  examples: { key: string; role: string; at: number }[]
  recurring: boolean
  independent: number
  unknown: number
  accepted: boolean
  reason?: string
  model?: boolean
}
export interface Brief {
  evaluated: number
  rejected: number
  separated: number
  uncertain: number
  concealed: number
  inactive: number
  analyzed: number
  firstAt?: number
  lastAt?: number
  items: Insight[]
  readyAt: number
  total: number
  covered: number
  partial: boolean
  visits: {
    name: string
    tasks: number
    members: number
    repeat: number
    input: number
    p50?: number
    p90?: number
  }[]
}

export interface GroupStats {
  n: number
  k: number
  f: number
  people: number
  unknown: number
  rate: number | null
  coverage: number | null
  low: number | null
  high: number | null
  p90?: number | null
  rework: number | null
}
interface Factor {
  name: string
  probe: string
  supporting: number
  counter: number
  unexplained: number
}
export interface ProblemDetail {
  diagnosis: {
    distribution: GroupStats
    strongest?: Factor
    conditions: Factor[]
    environments: { cases: number; controls: number; unknown: number }[]
    environmentCount: number
    matched: number
    matchedControls: number
    independent: number
    hypothesis: string
    alternative: string
    experiment: string
    missing: string[]
    scope?: string
    strength: string
    days: number
    repairable: boolean
  }
  page: number
  pages: number
  complete: boolean
  excluded: number
  proof?: string
  evidence: { role: string; key: string; at: number; facts: string[]; condition?: boolean }[]
  related: { source: string; id: string; count: number }[]
  releases?: { since: number; version: string; regression?: string }[]
  effect?: {
    before: GroupStats
    after: GroupStats
    excluded: number
    interval?: { lo: number; hi: number; delta: number }
    end: number
    reasons: string[]
    verified: boolean
    artifact?: string
    regression?: string
  }
}
export interface ProblemResponse {
  ok?: boolean
  instruction?: string
  detail?: ProblemDetail
}

// Keep a single total cap, including failed attempts. With a cap of one,
// only a single case can run. A group needs two previous judgments.
export function groupBudget(limit: number) {
  return limit < 2 ? 0 : Math.max(1, Math.floor(limit / 5))
}
