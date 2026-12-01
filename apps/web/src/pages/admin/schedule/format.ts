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

export interface ScheduleAccessView {
  governed: boolean
  /** 当前登录账号绑定信息（工号/用户名；形状向后兼容，缺失为空串）。 */
  ownerLabel: string
  /** 当前登录后台账号 ID（admin origin 任务的编辑条件：task.webOperatorId === operatorId）。 */
  operatorId: number | null
  /** 当前登录账号角色是否开启定时推送（governed 时收件人选择的先决条件）。 */
  schedule: boolean
  /** governed 下的创建/编辑/启用门禁（绑定工号 + schedule + agent，后端 canManageAgentTasks）；非治理旧轨不使用此字段。 */
  canManageAgentTasks: boolean
  /** 当前登录账号角色的定时推送收件候选（严格来自服务端推送范围）。 */
  candidates: string[]
}

/** GET /schedule access 块容错视图：governed + schedule 时收件人只能从候选里勾选。 */
export function scheduleAccessView(raw: unknown): ScheduleAccessView {
  const access = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const owner = access.owner
  let ownerLabel = ''
  if (typeof owner === 'string') ownerLabel = owner.trim()
  else if (owner && typeof owner === 'object') {
    const o = owner as Record<string, unknown>
    for (const key of ['boundId', 'welinkId', 'welink', 'id', 'username']) {
      if (typeof o[key] === 'string' && String(o[key]).trim()) { ownerLabel = String(o[key]).trim(); break }
    }
  }
  const operatorIdRaw = access.operatorId
  const operatorId = typeof operatorIdRaw === 'number' && Number.isSafeInteger(operatorIdRaw) ? operatorIdRaw : null
  const rawCandidates = Array.isArray(access.recipientCandidates)
    ? access.recipientCandidates.map(x => String(x ?? '').trim()).filter(Boolean)
    : []
  // 规范化工号大小写不敏感：去重（保留首个书写）。
  const candidates: string[] = []
  for (const id of rawCandidates) {
    if (!candidates.some(x => x.trim().toLowerCase() === id.trim().toLowerCase())) candidates.push(id)
  }
  return {
    governed: access.governed === true,
    ownerLabel,
    operatorId,
    schedule: access.schedule === true,
    canManageAgentTasks: access.canManageAgentTasks === true,
    candidates,
  }
}

export interface ScheduleIdentityView {
  owner: string
  reason: string
  origin: string
  paused: boolean
  /** 后端 gateTask 暂停分类：skipped_owner（无可信身份）/ skipped_denied（owner 已撤权）。 */
  pauseStatus?: string
  /** 暂停说明（如「任务 owner xxx 当前无 schedule 能力（已撤权），暂停执行」）。 */
  note?: string
}

/** 按任务 id 映射的 identity（{owner, reason, origin, paused, pauseStatus?, note?}）容错解析；位置兼容 access.identity 与顶层 identity。 */
export function scheduleIdentityMap(accessRaw: unknown, rootRaw: unknown): Record<string, ScheduleIdentityView> {
  const pick = (source: unknown): Record<string, ScheduleIdentityView> => {
    const src = (source && typeof source === 'object' && !Array.isArray(source) ? source : {}) as Record<string, unknown>
    const out: Record<string, ScheduleIdentityView> = {}
    for (const [taskId, value] of Object.entries(src)) {
      if (!taskId.trim()) continue
      const v = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>
      const view: ScheduleIdentityView = {
        owner: typeof v.owner === 'string' ? v.owner.trim() : '',
        reason: typeof v.reason === 'string' ? v.reason.trim() : '',
        origin: typeof v.origin === 'string' ? v.origin.trim() : '',
        paused: v.paused === true,
      }
      if (typeof v.pauseStatus === 'string' && v.pauseStatus.trim()) view.pauseStatus = v.pauseStatus.trim()
      if (typeof v.note === 'string' && v.note.trim()) view.note = v.note.trim()
      if (view.owner || view.reason || view.origin || view.paused) out[taskId] = view
    }
    return out
  }
  const access = (accessRaw && typeof accessRaw === 'object' && !Array.isArray(accessRaw) ? accessRaw : {}) as Record<string, unknown>
  const fromAccess = pick(access.identity)
  if (Object.keys(fromAccess).length > 0) return fromAccess
  const root = (rootRaw && typeof rootRaw === 'object' && !Array.isArray(rootRaw) ? rootRaw : {}) as Record<string, unknown>
  return pick(root.identity)
}

/** 预览响应里被拒绝的收件人 denied: [{id, reason}] 容错解析。 */
export function previewDenied(raw: unknown): Array<{ id: string; reason: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ id: string; reason: string }> = []
  for (const item of raw) {
    const v = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const id = String(v.id ?? '').trim()
    if (!id) continue
    out.push({ id, reason: String(v.reason ?? '').trim() })
  }
  return out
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
