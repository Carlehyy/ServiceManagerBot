export const types = ['bar', 'line', 'area', 'pie', 'donut', 'progress', 'metric'] as const
type Comparison = {
  version: 2
  type: 'bar' | 'line' | 'area'
  series: string[]
  points: { label: string; values: number[] }[]
}
export type ChartSpec = { title: string; unit?: string } & (Comparison | {
  version: 1
  type: typeof types[number]
  points: { label: string; value: number }[]
})

function label(text: unknown, max: number) {
  return typeof text === 'string' && text.length <= max && !!text.trim() && !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(text)
}

function unique(names: string[], max: number) {
  return names.every(name => label(name, max)) && new Set(names.map(name => name.trim())).size === names.length
}

const validNumber = (n: number) => Number.isFinite(n) && Math.abs(n) <= 1e12

// Only display data is allowed. Names are never property paths, styles or actions.
export function parseChart(source: string): ChartSpec | undefined {
  if (source.length > 12000) return
  try {
    const spec: ChartSpec = JSON.parse(source)
    const fields = ['version', 'type', 'title', 'unit', 'points']
    if (spec.version === 2) fields.push('series')
    if (!label(spec.title, 96) || spec.unit !== undefined && !label(spec.unit, 12) ||
        Object.keys(spec).some(k => !fields.includes(k)) ||
        !Array.isArray(spec.points) || !spec.points.length || spec.points.length > 60 ||
        !unique(spec.points.map(p => p.label), 64)) return
    if (spec.version === 2) {
      const { series, points } = spec
      if (!['bar', 'line', 'area'].includes(spec.type) || !Array.isArray(series) ||
          series.length < 2 || series.length > 5 || !unique(series, 24)) return
      return points.every(p => Object.keys(p).length === 2 && Array.isArray(p.values) &&
        p.values.length === series.length && p.values.every(validNumber)) ? spec : undefined
    }
    if (spec.version !== 1 || !types.includes(spec.type)) return
    const { points, type } = spec
    const radial = type === 'pie' || type === 'donut'
    if (radial && (points.length > 12 || points.every(p => p.value === 0))) return
    if (type === 'progress' && spec.unit && spec.unit !== '%') return
    for (const p of points) {
      if (Object.keys(p).length !== 2 || !validNumber(p.value) ||
          radial && p.value < 0 || type === 'progress' && (p.value < 0 || p.value > 100)) return
    }
    return spec
  } catch { return }
}

export const unitOf = (spec: ChartSpec) => spec.type === 'progress' ? '%' : spec.unit || ''

// Always use the complete matrix for tables and exports, regardless of the visible legend.
export function chartTable(spec: ChartSpec): [string[], ...string[][]] {
  const unit = unitOf(spec)
  const names = spec.version === 2 ? spec.series : ['数值']
  return [
    ['类别', ...names.map(name => unit ? name + '（' + unit + '）' : name)],
    ...spec.points.map(p => [p.label, ...('values' in p ? p.values : [p.value]).map(String)]),
  ]
}

// Require an explicit row per category and a named value for every series.
// Never infer the order of unlabelled numbers or borrow units from another row.
function matchesInput(spec: ChartSpec & Comparison, question: string) {
  const rows = new Map<string, string[]>()
  const categories = new Set(spec.points.map(p => p.label))
  for (const line of question.split(/[，,、；;。\n]/u)) {
    const cells = line.trim().split(/[\s：:=]+/u)
    const start = cells.findIndex(cell => categories.has(cell))
    if (start < 0) continue
    const key = cells[start]!
    if (rows.has(key)) return false
    if (start > 0 && !/[：:]\s*$/u.test(line.slice(0, line.indexOf(key)))) return false
    rows.set(key, cells.slice(start + 1))
  }
  return spec.points.every(p => {
    const cells = rows.get(p.label)
    if (!cells || cells.length !== spec.series.length * 2) return false
    const pairs = new Map<string, string>()
    for (let i = 0; i < cells.length; i += 2) pairs.set(cells[i]!, cells[i + 1]!)
    return spec.series.every((name, i) => {
      const pair = pairs.get(name)?.match(/^([+-]?\d+(?:\.\d+)?)([^\d\s.]{0,12})$/u)
      return pair && Number(pair[1]) === p.values[i] && pair[2] === (spec.unit ?? '')
    })
  })
}

// Require literal label/value pairs in the preceding user turn. No substring
// matches on longer labels, decimals or units, and no trust in model attribution.
export function chartSource(spec: ChartSpec, question: string) {
  if (spec.version === 2) return matchesInput(spec, question) ? '数据点来自本轮输入' : '模型生成 · 数据未核实'
  const pairs = new Map<string, { value: number; unit: string }>()
  const ambiguous = new Set<string>()
  for (const part of question.split(/[，,、；;。\n]/u)) {
    const match = part.trim().match(/(?:^|[：:])\s*([^：:=\s]{1,64})(?:\s*[：:=]\s*|\s+)([+-]?\d+(?:\.\d+)?)\s*([^\d\s.]{0,12})$/u)
    if (!match) continue
    const key = match[1]!
    if (pairs.has(key)) ambiguous.add(key)
    pairs.set(key, { value: Number(match[2]), unit: match[3]! })
  }
  const unit = unitOf(spec)
  return spec.points.every(p => !ambiguous.has(p.label) && pairs.get(p.label)?.value === p.value && pairs.get(p.label)?.unit === unit)
    ? '数据点来自本轮输入' : '模型生成 · 数据未核实'
}
