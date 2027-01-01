// Column ids and chart keys are positional. Headers and cells are always data.
export type Field = { index: number; name: string; kind: 'number' | 'date' | 'text'; unit: string; mixed?: boolean }
export type RecordRow = { cells: string[]; values: (bigint | undefined)[] }
export type Order = { index: number; desc: boolean }
export const operators = {
  contains: '包含', equal: '等于', gt: '大于', lt: '小于', between: '区间（含边界）',
  valid: '有效值', invalid: '缺失或无效', empty: '为空', filled: '非空',
}
export type Filter = { index: number; op: keyof typeof operators; from: string; to: string }

// Fixed-point arithmetic keeps financial totals exact, including after sorting.
// Preserve up to 12 fractional places and don't coerce ids or expressions.
const units = /^(?:%|元|万元|亿元|美元|欧元|港元|人民币|CNY|USD|EUR|件|个|份|单|人|人次|台|次|项|条|套|张|笔|户|天|日|小时|分钟|秒|毫秒|分|本|辆|家|万|亿|kg|km|ms|KB|MB|GB|TB|吨|千克|米|公里|小时\/人|人天|人日|人月|万件|万台|万元\/人|元\/人|元\/件|kWh|Mbps|bps|km\/h|GB\/s|℃|°C|平方米)$/
const aliases = new Map([['¥', '元'], ['￥', '元'], ['CNY', '元'], ['人民币', '元'], ['％', '%'], ['USD', '美元'], ['EUR', '欧元']])
const canonical = (unit: string) => aliases.get(unit) ?? unit

function amount(input: string) {
  const match = /^([+-]?)([¥￥$€]?)\s*([+-]?)((?:0|[1-9]\d{0,11}|[1-9]\d{0,2}(?:,\d{3}){1,3}))(?:\.(\d{1,12}))?\s*([^\d\s,.-]*)$/u.exec(input.trim())
  if (!match) return
  const [, sign, currency, other, integer, decimals = '', suffix] = match
  if ((sign && other) || (currency && suffix) || (suffix && !units.test(canonical(suffix)))) return
  const value = BigInt(integer.replaceAll(',', '') + decimals.padEnd(12, '0'))
  return { value: (sign || other) === '-' ? -value : value, unit: canonical(currency || suffix) }
}

export function decimal(value: bigint) {
  const digits = (value < 0n ? -value : value).toString().padStart(13, '0')
  const tail = digits.slice(-12).replace(/0+$/, '')
  return (value < 0n ? '-' : '') + digits.slice(0, -12) + (tail ? '.' + tail : '')
}

function day(input: string) {
  const text = input.trim().replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/, '$1-$2-$3')
  const m = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(text)
  if (!m) return
  const year = Number(m[1]), month = Number(m[3]), date = Number(m[4])
  const d = new Date(Date.UTC(year, month - 1, date))
  if (year < 1000 || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== date || d.getUTCFullYear() !== year) return
  return BigInt(d.getTime())
}

function headerUnit(name: string) {
  const suffix = name.match(/[（(]\s*([^()（）]+?)\s*[）)]\s*$/)?.[1] ?? name.match(/[%％]$/)?.[0]
  if (!suffix) return ''
  const unit = canonical(suffix)
  return units.test(unit) || ['$','€'].includes(unit) ? unit : ''
}

export function missingUnitLabel({ name, unit }: Field) {
  return name.endsWith('（' + unit + '）') || headerUnit(name) === unit ? '' : unit
}

export function analyze(rows: string[][], chartUnit?: string) {
  const count = rows.reduce((n, row) => Math.max(n, row.length), 0)
  const data: RecordRow[] = rows.slice(1).map(cells => ({ cells, values: [] }))
  const names = Array.from({ length: count }, (_, i) => rows[0][i]?.trim() || '列 ' + (i + 1))
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  const fields = names.map((raw, index): Field => {
    const name = counts.get(raw) === 1 ? raw : raw + ' · 列 ' + (index + 1)
    const text: Field = { index, name, kind: 'text', unit: '' }
    // A source chart explicitly defines its categories and unit, even for year labels or custom units.
    if (chartUnit !== undefined && index === 0) return text
    if (chartUnit === undefined && /(?:编号|序号|编码|手机|电话|工号|单号|账号|邮编|证件号|身份证|(?:^|[^a-z])id)$/i.test(raw)) return text
    const declared = chartUnit ?? headerUnit(raw)
    const found = new Set<string>()
    let dates = 0
    for (const row of data) {
      const cell = row.cells[index] ?? ''
      const n = amount(cell)
      if (n) {
        found.add(n.unit || declared)
        row.values[index] = n.value
      } else {
        const value = day(cell)
        if (value !== undefined) { dates++; row.values[index] = value }
      }
    }
    if (declared && found.size) found.add(declared)
    if (found.size + Number(!!dates) > 1) {
      for (const row of data) row.values[index] = undefined
      return { ...text, mixed: true }
    }
    if (dates) return { index, name, kind: 'date', unit: '' }
    if (!found.size) return text
    return { index, name, kind: 'number', unit: [...found][0] }
  })
  return { fields, data }
}

export function filterValue(field: Field, input: string) {
  if (field.kind === 'date') return day(input)
  const parsed = amount(input)
  return parsed && (!parsed.unit || parsed.unit === field.unit) ? parsed.value : undefined
}

export function filterError(field: Field, filter: Filter) {
  if (['empty', 'filled', 'valid', 'invalid'].includes(filter.op)) return ''
  if (!filter.from.trim()) return '请填写筛选值'
  if (filter.op === 'contains' || field.kind === 'text') return ''
  const start = filterValue(field, filter.from)
  const end = filter.op === 'between' ? filterValue(field, filter.to) : start
  if (start === undefined || end === undefined) return field.kind === 'date' ? '请填写有效日期' : '请填写与本列单位一致的数值'
  return start > end ? '起始值不能大于结束值' : ''
}

export function selectRows(data: RecordRow[], fields: Field[], query: string, filters: Filter[]) {
  const search = query.trim().toLowerCase()
  const predicates = filters.map(filter => {
    const { index, op, from, to } = filter
    const field = fields[index]
    const start = filterValue(field, from), end = filterValue(field, to)
    const keyword = from.trim().toLowerCase()
    return (row: RecordRow) => {
      const cell = (row.cells[index] ?? '').trim()
      const value = row.values[index]
      if (op === 'empty') return !cell
      if (op === 'filled') return !!cell
      if (op === 'invalid') return value === undefined
      if (op === 'valid') return value !== undefined
      if (op === 'contains') return cell.toLowerCase().includes(keyword)
      if (field.kind === 'text') return cell.toLowerCase() === keyword
      if (value === undefined || start === undefined) return false
      if (op === 'between') return end !== undefined && value >= start && value <= end
      return op === 'gt' ? value > start : op === 'lt' ? value < start : value === start
    }
  })
  return data.filter(row => (!search || row.cells.some(value => value.toLowerCase().includes(search))) &&
    predicates.every(accept => accept(row)))
}

const collator = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' })
export function orderRows(data: RecordRow[], fields: Field[], order?: Order) {
  if (!order) return data
  const { index, desc } = order
  const numeric = fields.find(f => f.index === index)?.kind !== 'text'
  return [...data].sort((a, b) => {
    const x = a.values[index], y = b.values[index]
    if (numeric && (x === undefined || y === undefined)) return Number(x === undefined) - Number(y === undefined)
    const result = numeric ? (x === y ? 0 : x! < y! ? -1 : 1) : collator.compare(a.cells[index] ?? '', b.cells[index] ?? '')
    return desc ? -result : result
  })
}

export function projectRows(rows: RecordRow[], fields: Field[], header: string[]) {
  const pick = (cells: string[]) => fields.map(f => cells[f.index] ?? '')
  return [pick(header), ...rows.map(row => pick(row.cells))]
}

export function statistics(rows: RecordRow[], field: Field) {
  let count = 0, sum = 0n, min = 0n, max = 0n
  if (field.kind !== 'number') return
  for (const row of rows) {
    const v = row.values[field.index]
    if (v === undefined) continue
    if (!count || v < min) min = v
    if (!count || v > max) max = v
    count++
    sum += v
  }
  if (!count) return
  const n = BigInt(count)
  const average = (sum + (sum < 0n ? -n : n) / 2n) / n
  return { count, sum: decimal(sum), average: decimal(average), min: decimal(min), max: decimal(max) }
}

export const chartTypes = {
  bar: '柱状图', line: '折线图', area: '面积图', horizontal: '横向条形图',
  stacked: '堆叠柱状图', percent: '百分比堆叠图', combo: '柱线组合图',
}
export type ChartType = keyof typeof chartTypes

export function buildPlot(rows: RecordRow[], category: Field, series: Field[], type: ChartType) {
  if (!rows.length) return { error: '没有可绘制的数据，请调整筛选条件' }
  if (rows.length > 60) return { error: '图表最多展示 60 行，请先筛选数据' }
  if (!series.length || series.length > 5 || series.some(f => f.kind !== 'number' || f.index === category.index))
    return { error: '请选择与分类字段不同的 1 至 5 个数值列' }
  const units = [...new Set(series.map(f => f.unit))]
  const stacked = type === 'stacked' || type === 'percent'
  if ((stacked || type === 'combo') && series.length < 2) return { error: '此图形至少需要两个数值列' }
  if (units.length > 2) return { error: '最多同时比较两种单位，请减少系列' }
  if (units.length > 1 && type !== 'combo') return { error: '不同单位请使用柱线组合图，分别读取左右轴' }
  const percent = type === 'percent'
  const axes = percent ? ['%'] : units
  const lines = series.map((f, i) => type === 'combo' && (units.length === 2 ? f.unit === units[1] : i === series.length - 1))
  const points = []
  const heading = series.map(f => missingUnitLabel(f) ? f.name + '（' + f.unit + '）' : f.name)
  const matrix = [[category.name, ...heading, ...(percent ? series.map(f => f.name + '占比（%）') : [])]]
  for (const [i, row] of rows.entries()) {
    const label = row.cells[category.index]?.trim()
    if (!label) return { error: '第 ' + (i + 1) + ' 行分类为空，请更换分类或筛选非空行' }
    const raw: number[] = []
    const texts: string[] = []
    for (const field of series) {
      const value = row.values[field.index]
      if (value === undefined) return { error: '第 ' + (i + 1) + ' 行「' + field.name + '」缺失或无效，请先筛选有效值' }
      const text = decimal(value)
      if (text.replace(/^-?0*\.?0*/, '').replace('.', '').length > 15) return { error: '数值精度超出图表范围，请在表格中核对' }
      raw.push(Number(text))
      texts.push(text)
    }
    const total = raw.reduce((a, b) => a + b, 0)
    if (percent && (!total || raw.some(n => n < 0))) return { error: '百分比堆叠要求每行合计大于零且没有负数' }
    const values = percent ? raw.map(n => Number((n * 100 / total).toFixed(8))) : raw
    points.push({ label, values })
    matrix.push([label, ...texts, ...(percent ? values.map(String) : [])])
  }
  return { points, axes, lines, matrix }
}
export type Plot = Extract<ReturnType<typeof buildPlot>, { points: unknown }>
