import { normId } from '../users/policyFlow'
import type { ScheduleAccessView, ScheduleIdentityView } from './format'

/**
 * 定时任务动作门禁（对齐 apps/smbot/src/admin/schedule.ts 当前合同）：
 * - 查看：恒开（列表/执行记录/只读对话框）。
 * - 编辑执行内容（instruction/cron/recipients/timeout/retries/重新启用 enabled→true）：
 *   仅任务可信 owner 本人（identity.owner === 登录绑定工号；admin origin 还须同一后台账号
 *   task.webOperatorId === access.operatorId）且 access.canManageAgentTasks（绑定 + schedule + agent）。
 * - 暂停（enabled→false）/ 删除：任意有效绑定编辑者（登录绑定工号即可）。
 * - 旧回归（非治理）：全部维持旧交互，不使用 canManageAgentTasks 等新字段推断权限。
 * - 无效身份记录不复活：identity.owner 为空（no_trusted_marker / owner_not_active /
 *   operator_binding_changed）时任何人不能编辑执行内容或重新启用。
 * access.schedule 只表示 schedule 能力；创建/编辑/启用门禁看 canManageAgentTasks（后端已交付）。
 */

export interface TaskActionGate {
  governed: boolean
  /** 当前登录已绑定有效工号（治理模式下暂停/删除的前提）。 */
  editorBound: boolean
  view: boolean
  /** 可编辑执行内容（含重新启用）；非 owner 视图走只读对话框，不发送 execution patch。 */
  editExecution: boolean
  /** 可暂停（enabled→false）。 */
  pause: boolean
  /** 可重新启用（enabled→true）：同编辑执行内容（owner + canManageAgentTasks）。 */
  enable: boolean
  /** 可删除。 */
  remove: boolean
  /** 任务当前被执行闸门暂停（identity.paused，区别于任务自身 enabled 开关）。 */
  paused: boolean
  /** 暂停说明（identity.note）。 */
  note: string
}

function safeOperatorId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/** 单个任务的动作门禁；task 为后端任务行（含 origin / webOperatorId），identity 为 GET identity 映射项（可缺省，缺省按无可信身份 fail-closed）。 */
export function taskActionGate(
  access: ScheduleAccessView,
  task: object,
  identity?: ScheduleIdentityView,
): TaskActionGate {
  const governed = access.governed
  const editorBound = Boolean(access.ownerLabel)
  const row = task as { origin?: unknown; webOperatorId?: unknown }
  const identityOwner = identity?.owner ?? ''
  const origin = identity?.origin ?? ''
  const taskOperatorId = safeOperatorId(row.webOperatorId)
  // admin origin 任务：可信 owner 还须同一后台账号（webOperatorId === 当前登录 operatorId）。
  const sameAccount = origin !== 'admin' || (taskOperatorId !== null && access.operatorId !== null && taskOperatorId === access.operatorId)
  const trustedOwner = Boolean(
    identityOwner && access.ownerLabel && normId(identityOwner) === normId(access.ownerLabel) && sameAccount,
  )
  // 创建/编辑/启用（governed）：可信 owner 且当前账号具备 schedule+agent（canManageAgentTasks；服务端保存时仍复检）。
  const manage = access.canManageAgentTasks === true
  const editExecution = !governed || (trustedOwner && manage)
  return {
    governed,
    editorBound,
    view: true,
    editExecution,
    pause: !governed || editorBound,
    enable: editExecution,
    remove: !governed || editorBound,
    paused: identity?.paused === true,
    note: identity?.note ?? '',
  }
}

/** 创建门禁：登录绑定工号 + canManageAgentTasks（schedule+agent；服务端创建时复检收件人）。非治理旧轨全开。 */
export function canCreateTask(access: ScheduleAccessView): { allowed: boolean; reason: string } {
  if (!access.governed) return { allowed: true, reason: '' }
  if (!access.ownerLabel) return { allowed: false, reason: '当前后台账号未绑定 WeLink 工号，不能创建定时任务（请在「用户配置 · 后台账号绑定」绑定）' }
  if (!access.canManageAgentTasks) return { allowed: false, reason: '当前账号角色的定时任务能力不足（需 schedule + agent），不能创建定时任务' }
  return { allowed: true, reason: '' }
}
