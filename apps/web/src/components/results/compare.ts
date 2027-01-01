import Papa from 'papaparse'
import { unitOf } from '@/components/ai-content/chartData'
import { analyze, decimal } from '@/components/ai-content/tableAnalysis'
import { figures, type Figure } from './blocks'

export type Change = { label: string; from?: string; to?: string; delta?: string }
export type Comparison = { before?: Figure; after?: Figure; changes: Change[]; notes: string[] }

function parse(name: string, text: string): Figure[] {
  if (/\.(?:md|markdown)$/i.test(name)) return figures(text).filter(f => !f.diagram)
  if (!/\.(csv|tsv)$/i.test(name)) return []
  const { data, errors } = Papa.parse<string[]>(text, {
    delimiter: /\.csv$/i.test(name) ? ',' : '\t', skipEmptyLines: true,
  })
  return !errors.length && data[0]?.length ? [{ kind: '表格', title: name, section: [], rows: data }] : []
}

// Match under the same section path, independent of ordering. Never zip unrelated
// tables or substitute a similar-looking label when a key cannot be verified.
function identity(f: Figure) {
  return JSON.stringify([f.kind, f.section, f.chart?.title])
}

function groups(items: Figure[]) {
  const result = new Map<string, Figure[]>()
  for (const item of items) {
    const key = identity(item)
    const list = result.get(key) ?? []
    list.push(item)
    result.set(key, list)
  }
  return result
}

function unique(keys: string[]) {
  return keys.every(Boolean) && new Set(keys).size === keys.length
}

function matrix(f: Figure) {
  const [header, ...rows] = f.rows
  const columns = header.map(s => s.trim())
  const keys = rows.map(row => row[0]?.trim())
  if (header.length < 2 || rows.some(row => row.length !== header.length) || !unique(columns) || !unique(keys)) return
  return { columns, ids: new Map(columns.map((c,i) => [c, i])), rows: new Map(keys.map((k,i) => [k, rows[i]])) }
}

// Compare one metric at a time. A two-column KPI table can mix currency and
// percentages down the same column. Share the fixed-point parser with analysis.
function difference(column: string, a: string, b: string, chartUnit?: string, rowUnit?: string) {
  const { fields, data } = analyze([['',column],['',a],['',b]],chartUnit)
  const field = fields[1]
  const x = data[0].values[1], y = data[1].values[1]
  if (field.mixed || (rowUnit && field.unit && field.unit !== rowUnit)) return { mixed: true }
  if (field.kind !== 'number' || x === undefined || y === undefined) return {}
  const unit = field.unit || rowUnit || ''
  const value = y - x
  return { delta: (value > 0n ? '+' : '') + decimal(value) + (unit === '%' ? ' 个百分点' : unit) }
}

function compare(before: Figure, after: Figure): Comparison {
  const changes: Change[] = []
  const notes = new Set<string>()
  const skip = (reason: string) => ({ before, after, changes: [], notes: [reason + '，请核对两版原值'] })
  const left = matrix(before), right = matrix(after)
  if (!left || !right) return skip('行名或列名重复、缺失，或行列不齐')
  if (left.columns[0] !== right.columns[0]) return skip('首列标识变化')
  if (/^(序号|行号|#|编号顺序|排名|No\.?)$/i.test(left.columns[0])) return skip('首列是顺序号')
  const chartUnit = before.chart && unitOf(before.chart)
  if (chartUnit !== (after.chart && unitOf(after.chart))) return skip('图表单位变化')
  if (before.chart?.version !== after.chart?.version) return skip('系列口径变化')
  const scopes = (columns: string[]) => columns.slice(1).filter(c =>
    /^(?:计量单位|单位|币种|货币|统计口径|口径|统计范围|统计期间|数据范围|unit|currency)$/i.test(c))
  const dimensions = chartUnit === undefined ? [...new Set([...scopes(left.columns),...scopes(right.columns)])] : []
  const columnType = before.chart ? '系列' : '列'
  const common: string[] = []
  for (const name of left.columns.slice(1)) {
    if (right.ids.has(name)) common.push(name)
    else notes.add('移除' + columnType + ' · ' + name)
  }
  for (const name of right.columns.slice(1)) if (!left.ids.has(name)) notes.add('新增' + columnType + ' · ' + name)
  if (notes.size) notes.add('仅比较同名字段，请核对单位和统计口径')
  for (const [key, row] of left.rows) {
    const next = right.rows.get(key)
    if (!next) {
      changes.push({ label: key, from: row.slice(1).join(' · ') })
      continue
    }
    const scopeChanged = dimensions.some(name => {
      const i = left.ids.get(name), j = right.ids.get(name)
      return i === undefined || j === undefined || !row[i].trim() || row[i].trim() !== next[j].trim()
    })
    if (scopeChanged) notes.add('单位或口径不明确，相关行不计算差额')
    const unitName = dimensions.find(name => /^(?:计量单位|单位|币种|货币|unit|currency)$/i.test(name))
    const unit = unitName && !scopeChanged ? row[left.ids.get(unitName)!].trim() : undefined
    for (const col of common) {
      const from = row[left.ids.get(col)!], to = next[right.ids.get(col)!]
      if (from === to) continue
      const { delta, mixed } = scopeChanged || dimensions.includes(col) ? {} : difference(col, from, to, chartUnit, unit)
      if (mixed) notes.add('同一指标单位或类型变化，仅显示原值')
      changes.push({ label: key + ' · ' + col, from, to, delta })
    }
  }
  for (const [key, row] of right.rows) if (!left.rows.has(key)) changes.push({ label: key, to: row.slice(1).join(' · ') })
  return { before, after, changes, notes: [...notes] }
}

export function compareFigures(name: string, old: string, current: string) {
  const a = groups(parse(name,old)), b = groups(parse(name,current))
  const declarations = (text: string) => JSON.stringify(text.split(/\r?\n/).filter(line =>
    /^[-*#>\s]*(?:计量单位|单位|币种|统计口径|口径|统计范围|数据范围|统计期间)\s*[*：:]/.test(line)))
  const changed = declarations(old) !== declarations(current)
  const result: Comparison[] = []
  for (const key of new Set([...a.keys(),...b.keys()])) {
    const left = a.get(key) ?? [], right = b.get(key) ?? []
    if (left.length === 1 && right.length === 1) result.push(changed
      ? { before:left[0], after:right[0], changes:[], notes:['单位或统计口径声明变化，请核对两版原值'] }
      : compare(left[0],right[0]))
    else for (let i = 0; i < Math.max(left.length,right.length); i++) result.push({
      before:left[i], after:right[i], changes:[], notes: [
        left.length && right.length ? '同章节存在多个同名图表或表格，仅按原顺序展示，请核对口径'
          : (left.length ? '仅基准版存在' : '仅对照版存在') + '，请核对章节和指标名称',
      ],
    })
  }
  return result
}
