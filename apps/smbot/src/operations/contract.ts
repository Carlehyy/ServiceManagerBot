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
  since: number
  days: number
  issues: Issue[]
  samples: SampleRow[]
  analysis: {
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
  status: "已发起" | "成功" | "格式错误" | "引用无效" | "超时" | "限流" | "调用失败" | "上下文变化"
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
