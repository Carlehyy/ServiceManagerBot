import { isValidCron } from './cron'

/**
 * 定时任务的「频率预设 → cron」纯前端换算。
 *
 * 口径：与 apps/smbot/src/features/scheduler.ts 的 croner 5 段表达式一致（分 时 日 月 周），
 * 周日 = 0、周一 = 1 … 周六 = 6；不引入任何新依赖，也不在浏览器里推算下次执行时间
 * （下次执行时间由后端 /schedule/preview 计算，避免本地时区/规则漂移）。
 */

export type FrequencyPreset = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom'

export interface ScheduleSpec {
  preset: FrequencyPreset
  /** 0–59 */
  minute: number
  /** 0–23 */
  hour: number
  /** 0–6（周日 = 0） */
  weekday: number
  /** 1–31；29–31 在小月会被 croner 跳过 */
  dayOfMonth: number
  /** preset=custom 时的原始表达式 */
  customCron: string
}

export const PRESET_LABELS: Record<FrequencyPreset, string> = {
  hourly: '每小时',
  daily: '每天',
  weekdays: '每工作日',
  weekly: '每周',
  monthly: '每月',
  custom: '自定义',
}

/** cron 的星期编号：周日 = 0 … 周六 = 6。 */
export const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 用于「每周X」文案：去掉标签自带的「周」，避免拼成「每周周六」。 */
function weekdayShort(index: number): string {
  return (WEEKDAY_LABELS[index] ?? '—').replace(/^周/, '')
}

export const DEFAULT_SPEC: Readonly<ScheduleSpec> = Object.freeze({
  preset: 'daily',
  minute: 0,
  hour: 9,
  weekday: 1,
  dayOfMonth: 1,
  customCron: '0 9 * * *',
})

export function defaultScheduleSpec(): ScheduleSpec {
  return { ...DEFAULT_SPEC }
}

const INT_RE = /^\d+$/

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function ensureInt(value: number, min: number, max: number, name: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name}需为 ${min}–${max} 的整数`)
  }
}

/**
 * 把频率预设换算成 5 段 cron。
 * custom 原样返回（由调用方用 isValidCron 做合法性校验）；
 * 数值越界抛 RangeError，便于表单直接展示。
 */
export function buildCron(spec: ScheduleSpec): string {
  switch (spec.preset) {
    case 'hourly':
      ensureInt(spec.minute, 0, 59, '分钟')
      return `${spec.minute} * * * *`
    case 'daily':
      ensureInt(spec.minute, 0, 59, '分钟')
      ensureInt(spec.hour, 0, 23, '小时')
      return `${spec.minute} ${spec.hour} * * *`
    case 'weekdays':
      ensureInt(spec.minute, 0, 59, '分钟')
      ensureInt(spec.hour, 0, 23, '小时')
      return `${spec.minute} ${spec.hour} * * 1-5`
    case 'weekly':
      ensureInt(spec.minute, 0, 59, '分钟')
      ensureInt(spec.hour, 0, 23, '小时')
      ensureInt(spec.weekday, 0, 6, '星期')
      return `${spec.minute} ${spec.hour} * * ${spec.weekday}`
    case 'monthly':
      ensureInt(spec.minute, 0, 59, '分钟')
      ensureInt(spec.hour, 0, 23, '小时')
      ensureInt(spec.dayOfMonth, 1, 31, '日期')
      return `${spec.minute} ${spec.hour} ${spec.dayOfMonth} * *`
    case 'custom':
      return spec.customCron.trim()
    default:
      throw new RangeError('未知的频率预设')
  }
}

function parseField(field: string, min: number, max: number): number | null {
  if (!INT_RE.test(field)) return null
  const n = Number(field)
  return n >= min && n <= max ? n : null
}

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
}

function weekdayValue(field: string): number | null {
  if (INT_RE.test(field)) {
    const n = Number(field)
    return n >= 0 && n <= 6 ? n : null
  }
  return DOW_NAMES[field.toLowerCase()] ?? null
}

function customSpec(raw: string): ScheduleSpec {
  return {
    preset: 'custom',
    minute: DEFAULT_SPEC.minute,
    hour: DEFAULT_SPEC.hour,
    weekday: DEFAULT_SPEC.weekday,
    dayOfMonth: DEFAULT_SPEC.dayOfMonth,
    customCron: raw,
  }
}

/** 把已有 cron 反解成表单预设；无法精确表达时回退为 custom（保留原始表达式）。 */
export function scheduleSpecFromCron(cron: unknown): ScheduleSpec {
  const raw = typeof cron === 'string' ? cron.trim() : ''
  if (!raw || !isValidCron(raw)) return customSpec(raw)

  const fields = raw.split(/\s+/)
  // 6 段（最前为秒）不在预设能力内，按自定义保留，避免静默改语义。
  if (fields.length !== 5) return customSpec(raw)

  const minuteField = fields[0]
  const hourField = fields[1]
  const domField = fields[2]
  const monthField = fields[3]
  const dowField = fields[4]

  const minute = parseField(minuteField, 0, 59)
  if (minute === null || monthField !== '*') return customSpec(raw)

  if (domField === '*' && dowField === '*') {
    if (hourField === '*') {
      return { preset: 'hourly', minute, hour: 0, weekday: 1, dayOfMonth: 1, customCron: raw }
    }
    const hour = parseField(hourField, 0, 23)
    if (hour !== null) {
      return { preset: 'daily', minute, hour, weekday: 1, dayOfMonth: 1, customCron: raw }
    }
    return customSpec(raw)
  }

  const hour = parseField(hourField, 0, 23)
  if (hour === null) return customSpec(raw)

  if (domField === '*') {
    if (dowField === '1-5') {
      return { preset: 'weekdays', minute, hour, weekday: 1, dayOfMonth: 1, customCron: raw }
    }
    const weekday = weekdayValue(dowField)
    if (weekday !== null) {
      return { preset: 'weekly', minute, hour, weekday, dayOfMonth: 1, customCron: raw }
    }
    return customSpec(raw)
  }

  if (dowField === '*') {
    const dayOfMonth = parseField(domField, 1, 31)
    if (dayOfMonth !== null) {
      return { preset: 'monthly', minute, hour, weekday: 1, dayOfMonth, customCron: raw }
    }
  }

  return customSpec(raw)
}

/** 表单预览用的人类可读描述；无法识别时返回空串（调用方回退展示原始 cron）。 */
export function describeSpec(spec: ScheduleSpec): string {
  if (spec.preset === 'custom') {
    return spec.customCron.trim() ? `自定义（${spec.customCron.trim()}）` : '自定义'
  }
  try {
    const cron = buildCron(spec)
    const parsed = scheduleSpecFromCron(cron)
    if (parsed.preset !== spec.preset) return ''
    const time = `${pad2(spec.hour)}:${pad2(spec.minute)}`
    switch (spec.preset) {
      case 'hourly':
        return `每小时第 ${spec.minute} 分`
      case 'daily':
        return `每天 ${time}`
      case 'weekdays':
        return `每个工作日（周一至周五）${time}`
      case 'weekly':
        return `每周${weekdayShort(spec.weekday)} ${time}`
      case 'monthly':
        return `每月 ${spec.dayOfMonth} 日 ${time}`
    }
  } catch {
    return ''
  }
  return ''
}

/**
 * 人类可读的 cron 描述（任务列表用）。
 * 常见 5 段表达式给出自然语言；其它合法表达式回退「自定义 cron 表达式」。
 */
export function describeCron(cron: unknown): string {
  const raw = typeof cron === 'string' ? cron.trim() : ''
  if (!raw || !isValidCron(raw)) return ''

  const parsed = scheduleSpecFromCron(raw)
  if (parsed.preset !== 'custom') return describeSpec(parsed)

  const fields = raw.split(/\s+/)
  if (fields.length !== 5) return '自定义 cron 表达式'

  const [minuteField, hourField, domField, monthField, dowField] = fields
  if (monthField !== '*') return '自定义 cron 表达式'

  // 每 N 分钟（仅全天每小时的简单形式）
  const step = /^\*\/(\d+)$/.exec(minuteField)
  if (step && hourField === '*' && domField === '*' && dowField === '*') {
    const n = Number(step[1])
    if (n >= 1) return `每 ${n} 分钟`
  }

  const minute = parseField(minuteField, 0, 59)
  if (minute === null) return '自定义 cron 表达式'

  if (hourField === '*' && domField === '*' && dowField === '*') {
    return `每小时第 ${minute} 分`
  }

  const hour = parseField(hourField, 0, 23)
  if (hour === null) return '自定义 cron 表达式'
  const time = `${pad2(hour)}:${pad2(minute)}`

  if (domField === '*' && dowField === '*') return `每天 ${time}`
  if (domField === '*' && dowField === '1-5') return `每个工作日（周一至周五）${time}`

  if (domField === '*') {
    const weekday = weekdayValue(dowField)
    if (weekday !== null) return `每周${weekdayShort(weekday)} ${time}`
  }

  if (dowField === '*') {
    const dayOfMonth = parseField(domField, 1, 31)
    if (dayOfMonth !== null) return `每月 ${dayOfMonth} 日 ${time}`
  }

  return '自定义 cron 表达式'
}
