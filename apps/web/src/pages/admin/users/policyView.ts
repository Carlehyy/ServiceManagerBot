/**
 * 权限配置页的展示模型（纯函数，不依赖 React / DOM）：
 * 顶部统计卡数值、当前账号推送权限的徽标与通道文案、审计记录的动作名与时间拆分、失败提示的回落文案。
 *
 * 只做只读推导，授权口径仍以 policyFlow 的 deriveOperatorPush 为准；
 * 单测在 node 环境直接覆盖（policyView.test.ts）。
 */
import {
  deriveOperatorPush,
  type AccessPolicyResp,
  type OperatorPushView,
  type PushBlockReason,
  type PushChannelView,
} from './policyFlow'

export type PermissionOverviewKey = 'people' | 'roles' | 'pushRoles' | 'mine'

export interface PermissionOverviewItem {
  key: PermissionOverviewKey
  label: string
  value: number
  /** 跟在数值后的单位；没有单位时为空串。 */
  unit: string
  /** 用品牌红强调的数值：可主动推送的角色大于 0，即主动推送的风险敞口。 */
  emphasized: boolean
}

/** 已保存的权限策略能否按其展示授权（已配置且校验有效）。 */
export function policyIsUsable(view: Pick<AccessPolicyResp, 'configured' | 'invalid'>): boolean {
  return view.configured && !view.invalid
}

/** 顶部统计卡：白名单规模、角色数、主动推送的风险敞口，以及当前账号能发给谁。 */
export function permissionOverview(view: AccessPolicyResp): PermissionOverviewItem[] {
  const people = Object.keys(view.policy.people).length
  const roles = Object.keys(view.policy.roles).length
  const pushRoles = Object.values(view.policy.roles).filter(r => r.push.immediate && r.push.scope !== 'reply_only').length
  const mine = policyIsUsable(view)
    ? deriveOperatorPush(view.policy, view.operators, view.requestingUserId, view.candidates).immediate.recipients.length
    : 0
  return [
    { key: 'people', label: '白名单人数', value: people, unit: '人', emphasized: false },
    { key: 'roles', label: '角色数', value: roles, unit: '', emphasized: false },
    { key: 'pushRoles', label: '可主动推送的角色', value: pushRoles, unit: '', emphasized: pushRoles > 0 },
    { key: 'mine', label: '我可主动发给', value: mine, unit: '人', emphasized: false },
  ]
}

export type OperatorPushTone = 'success' | 'info' | 'neutral' | 'warning' | 'destructive'

export interface OperatorPushBadge {
  label: string
  tone: OperatorPushTone
}

/** 「当前账号的推送权限」标题旁的汇总徽标：即时派发已开为已授权。 */
export function operatorPushBadge(view: AccessPolicyResp, push: OperatorPushView): OperatorPushBadge {
  if (view.invalid) return { label: '策略无效', tone: 'destructive' }
  if (!view.configured) return { label: '未配置', tone: 'warning' }
  if (push.immediate.allowed) return { label: '已授权', tone: 'success' }
  return { label: '未授权', tone: 'neutral' }
}

/** 尚无可用策略时的说明：从未保存，或已保存的策略无效；可用时返回 null。 */
export function pushPendingText(view: Pick<AccessPolicyResp, 'configured' | 'invalid'>): string | null {
  if (view.invalid) return '已保存的权限策略无效。'
  return view.configured ? null : '还没保存权限设置。'
}

/** 推送被拦下时的原因，与 policyFlow 的 PushBlockReason 一一对应。 */
export const PUSH_REASON_TEXT: Record<PushBlockReason, string> = {
  no_operator: '无法识别当前登录账号。',
  unbound: '当前后台账号尚未绑定工号。',
  unassigned: '绑定的工号没有有效角色。',
  immediate_off: '角色的即时派发未开启。',
  reply_only: '角色的推送范围为「仅原路回复」。',
  '': '当前策略不允许主动推送。',
}

export type PushChannelState = 'allowed' | 'blocked' | 'pending'

export interface PushChannelLine {
  state: PushChannelState
  text: string
}

/** 单条推送通道的状态文案：没有可用策略时为待配置；已授权时直接说明；否则给出被拦下的原因。 */
export function pushChannelLine(label: string, channel: PushChannelView, pending: string | null): PushChannelLine {
  if (pending) return { state: 'pending', text: `${label}：${pending}` }
  if (channel.allowed) return { state: 'allowed', text: `${label}已授权` }
  return { state: 'blocked', text: `${label}未授权：${PUSH_REASON_TEXT[channel.reason] ?? PUSH_REASON_TEXT['']}` }
}

/** 审计动作码 → 中文动作名。未登记的动作码不猜测含义，原样显示。 */
const AUDIT_ACTION_LABELS: Record<string, string> = {
  dispatch: '发送私聊',
  'mcp-dispatch': 'MCP 发送私聊',
  'mcp-token-create': '签发 MCP 令牌',
  'mcp-token-revoke': '撤销 MCP 令牌',
  'access-policy-update': '保存权限策略',
  'acp-workspace-update': '保存助手与主机',
  'acp-test': '测试助手连接',
  'config-update': '保存名单与权限配置',
  'roles-update': '保存岗位与权限（旧接口）',
  'schedule-write': '写入任务表',
  'schedule-task-create': '创建定时任务',
  'schedule-task-update': '更新定时任务',
  'schedule-task-delete': '删除定时任务',
}

export interface AuditActionLabel {
  label: string
  /** false 表示动作码未登记，label 就是动作码本身。 */
  known: boolean
}

/** 审计记录的动作名：已登记的动作码给出中文名，动作码本身仍由界面一并显示。 */
export function auditActionLabel(action: string): AuditActionLabel {
  const code = action.trim()
  if (code.startsWith('pm2 ')) return { label: '本机进程操作', known: true }
  const label = Object.hasOwn(AUDIT_ACTION_LABELS, code) ? AUDIT_ACTION_LABELS[code] : undefined
  return label ? { label, known: true } : { label: code, known: false }
}

/** 审计时间「YYYY-MM-DD HH:mm:ss」拆成日期与时刻；没有空格时整体当作时刻，不猜测格式。 */
export function splitAuditTime(ts: string): { date: string; time: string } {
  const trimmed = ts.trim()
  const space = trimmed.indexOf(' ')
  return space === -1 ? { date: '', time: trimmed } : { date: trimmed.slice(0, space), time: trimmed.slice(space + 1) }
}

/** 接口失败时的提示文案：带上 Error 自带的信息，否则回落到调用方给的默认说明。 */
export function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}
