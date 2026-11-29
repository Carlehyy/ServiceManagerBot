import type { RunRecipient } from './api'

export type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'warning' | 'info' | 'outline'

export function asString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return '请求失败，请稍后重试'
}

/** 耗时展示：毫秒 → 人类可读；缺失返回 —。 */
export function fmtDuration(value: unknown): string {
  const ms = asNumber(value)
  if (ms === undefined || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
}

/** 执行状态固定展示后端原值：ok / failed / timeout / skipped_overlap。 */
export function runStatusVariant(status: unknown): BadgeVariant {
  switch (asString(status)) {
    case 'ok':
      return 'default'
    case 'failed':
    case 'timeout':
      return 'destructive'
    case 'skipped_overlap':
      return 'warning'
    default:
      return 'secondary'
  }
}

/** 收件人投递状态：sent / failed / skipped；也兼容汇总状态 ok/partial/none。 */
export function deliveryStatusVariant(status: unknown): BadgeVariant {
  switch (asString(status)) {
    case 'sent':
    case 'ok':
      return 'default'
    case 'failed':
      return 'destructive'
    case 'skipped':
    case 'partial':
      return 'warning'
    case 'none':
      return 'secondary'
    default:
      return 'outline'
  }
}

export interface DeliveryCounts {
  sent: number
  failed: number
  skipped: number
  other: number
}

/** 汇总一条执行记录的收件人投递结果，用于列表里的「已发送 X · 失败 Y · 未发送 Z」。 */
export function deliveryCounts(recipients: RunRecipient[]): DeliveryCounts {
  const counts: DeliveryCounts = { sent: 0, failed: 0, skipped: 0, other: 0 }
  for (const recipient of recipients) {
    switch (recipient.status) {
      case 'sent':
        counts.sent++
        break
      case 'failed':
        counts.failed++
        break
      case 'skipped':
        counts.skipped++
        break
      default:
        counts.other++
    }
  }
  return counts
}

export function runRecipients(raw: unknown): RunRecipient[] {
  if (!Array.isArray(raw)) return []
  const out: RunRecipient[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim()) out.push({ id: item.trim(), status: 'unknown' })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = asString(row.id) || asString(row.recipient) || asString(row.user)
    if (!id) continue
    out.push({
      id,
      status: asString(row.status) || 'unknown',
      error: asString(row.error) || undefined,
    })
  }
  return out
}

/** 任务声明里的收件人（兼容字符串数组 / 对象数组 / 逗号分隔字符串）。 */
export function declaredRecipientIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map(item => {
        if (typeof item === 'string') return item.trim()
        if (item && typeof item === 'object') {
          const row = item as Record<string, unknown>
          return asString(row.id) || asString(row.recipient) || asString(row.user)
        }
        return ''
      })
      .filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw.split(/[,，;；\s]+/).map(x => x.trim()).filter(Boolean)
  }
  return []
}

/**
 * scheduler_state.json 的任务状态：兼容 { tasks: { id: {...} } } 与平铺 { id: {...} }，
 * 只保留对象值，避免把 timezone 等根字段误当任务状态。
 */
export function schedulerStateTasks(state: unknown): Record<string, Record<string, unknown>> {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {}
  const root = state as Record<string, unknown>
  const nested = root.tasks
  const source = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : root
  const out: Record<string, Record<string, unknown>> = {}
  for (const [id, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[id] = value as Record<string, unknown>
    }
  }
  return out
}
