export const types = ['bar', 'line', 'area', 'pie', 'donut', 'progress', 'metric'] as const
export type ChartSpec = {
  version: 1
  type: typeof types[number]
  title: string
  unit?: string
  points: { label: string; value: number }[]
}

function label(text: unknown, max: number) {
  return typeof text === 'string' && text.length <= max && !!text.trim() && !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(text)
}

// The source, styles, links and actions never come from the JSON.
export function parseChart(source: string): ChartSpec | undefined {
  if (source.length > 12000) return
  try {
    const spec: ChartSpec = JSON.parse(source)
    if (spec.version !== 1 || !types.includes(spec.type) || !label(spec.title, 96) ||
      Object.keys(spec).some(k => !['version', 'type', 'title', 'unit', 'points'].includes(k)) ||
      spec.unit !== undefined && !label(spec.unit, 12)) return
    const { points, type } = spec
    const radial = type === 'pie' || type === 'donut'
    if (!Array.isArray(points) || !points.length || points.length > (radial ? 12 : 60)) return
    if (type === 'progress' && spec.unit && spec.unit !== '%') return
    const seen = new Set<string>()
    for (const p of points) {
      if (Object.keys(p).length !== 2 || !label(p.label, 64) || seen.has(p.label.trim()) ||
          !Number.isFinite(p.value) || Math.abs(p.value) > 1e12 ||
          radial && p.value < 0 || type === 'progress' && (p.value < 0 || p.value > 100)) return
      seen.add(p.label.trim())
    }
    if (radial && points.every(p => p.value === 0)) return
    return spec
  } catch { return }
}

// Require literal label/value pairs in the preceding user turn. No substring
// matches on longer labels, decimals or units, and no trust in model attribution.
export function chartSource(spec: ChartSpec, question: string) {
  const pairs = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const part of question.split(/[，,、；;。\n]/u)) {
    const match = part.trim().match(/(?:^|[：:])\s*([^：:=\s]{1,64})(?:\s*[：:=]\s*|\s+)([+-]?\d+(?:\.\d+)?)\s*([^\d\s.]{0,12})$/u)
    if (!match) continue
    const key = match[1]!
    if (pairs.has(key)) ambiguous.add(key)
    pairs.set(key, Number(match[2]) + match[3]!)
  }
  const unit = spec.type === 'progress' ? '%' : spec.unit ?? ''
  return spec.points.every(p => !ambiguous.has(p.label) && pairs.get(p.label) === p.value + unit)
    ? '数据点来自本轮输入' : '模型生成 · 数据未核实'
}
