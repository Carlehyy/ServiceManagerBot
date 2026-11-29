/**
 * 前端本地 cron 表达式校验：按 apps/smbot/src/features/scheduler.ts 里
 * isValidCron 的语义自实现（不 import 后端代码 / croner 依赖）。
 * 规则：至少 5 个空白分隔字段（分 时 日 月 周；允许第 6 个「秒」在最前），
 * 每个字段支持 *、数字、英文名称（月/周）、区间（a-b）、逗号列表与步长（/n）。
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DOWS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

interface FieldSpec {
  min: number
  max: number
  names?: string[]
}

const FIVE: FieldSpec[] = [
  { min: 0, max: 59 }, // 分
  { min: 0, max: 23 }, // 时
  { min: 1, max: 31 }, // 日
  { min: 1, max: 12, names: MONTHS }, // 月
  { min: 0, max: 7, names: DOWS }, // 周（0 与 7 均为周日）
]

/** 单个原子（数字或名称）解析为数值；不在合法范围返回 null。 */
function atomValue(atom: string, spec: FieldSpec): number | null {
  if (/^\d+$/.test(atom)) {
    const n = Number(atom)
    return n >= spec.min && n <= spec.max ? n : null
  }
  const i = (spec.names ?? []).indexOf(atom.toLowerCase())
  return i >= 0 ? i + spec.min : null
}

/** 一段如 `5`、`* 斜杠 n 步长`、`1-5/2`、`sun,jan` 的列表项是否合法。 */
function itemOk(item: string, spec: FieldSpec): boolean {
  const slash = item.indexOf('/')
  let base = item
  if (slash >= 0) {
    base = item.slice(0, slash)
    const step = item.slice(slash + 1)
    if (!/^\d+$/.test(step) || Number(step) < 1) return false
  }
  if (base === '*') return true
  const dash = base.indexOf('-')
  if (dash >= 0) {
    const a = atomValue(base.slice(0, dash), spec)
    const b = atomValue(base.slice(dash + 1), spec)
    return a !== null && b !== null && a <= b
  }
  return atomValue(base, spec) !== null
}

function fieldOk(field: string, spec: FieldSpec): boolean {
  return field !== '' && field.split(',').every(item => item !== '' && itemOk(item, spec))
}

export function isValidCron(expr: unknown): boolean {
  if (typeof expr !== 'string' || !expr.trim()) return false
  const fields = expr.trim().split(/\s+/)
  if (fields.length < 5 || fields.length > 6) return false
  const specs = fields.length === 6 ? [{ min: 0, max: 59 }, ...FIVE] : FIVE
  return fields.every((f, i) => fieldOk(f, specs[i]))
}
