/**
 * 手动派发的展示模型（纯函数，不依赖 React / DOM）：
 * 把派发结果（成功 / 被拒）转成卡片里常驻显示的结论、原因与下一步指引；不可发送时的提示同样带指引链接。
 *
 * 被拒原因与服务端 admin/dispatch.ts 的 DispatchDenyReason 一一对应，经 /dispatch 失败响应的
 * code（dispatch_<reason>）识别；没有已知 code 的失败按接口返回的信息展示，不猜测原因。
 * 单测在 node 环境直接覆盖（dispatchView.test.ts）。
 */
import type { OperatorPushView } from './policyFlow'
import { PUSH_REASON_TEXT } from './policyView'

export type DispatchDenyReason =
  | 'confirm_missing'
  | 'invalid_recipient'
  | 'empty_text'
  | 'text_too_long'
  | 'actor_not_allowed'
  | 'push_not_allowed'
  | 'recipient_not_allowed'
  | 'recipient_out_of_scope'
  | 'channel_unavailable'
  | 'policy_not_configured'
  | 'source_revoked'
  | 'send_failed'

/** 下一步指引：显示文字 + 要跳转到的配置页路由。 */
export interface DispatchGuide {
  label: string
  path: string
}

const GUIDE = {
  roles: { label: '去角色配置调整', path: '/roles' },
  people: { label: '去用户配置核对', path: '/users' },
} as const satisfies Record<string, DispatchGuide>

/** 每种被拒原因：一句话说明，以及能就地处理的下一步指引。 */
export const DISPATCH_DENY_TEXT: Record<DispatchDenyReason, { detail: string; guide: DispatchGuide | null }> = {
  confirm_missing: { detail: '发送前需要勾选确认，并明确收件人与内容。', guide: null },
  invalid_recipient: { detail: '收件人必须是人员名单里的有效完整工号。', guide: null },
  empty_text: { detail: '消息内容不能为空。', guide: null },
  text_too_long: { detail: '消息内容超过 6000 字，请精简或分条发送。', guide: null },
  actor_not_allowed: {
    // 后台不再提供绑定入口：绑定由机主经权限策略（adminBindings）维护，没有可跳转的就地处理页面。
    detail: '当前后台账号没有绑定有效的 WeLink 工号，无法以本人身份发起派发。工号绑定由机主在权限策略里维护。',
    guide: null,
  },
  push_not_allowed: {
    detail: '绑定工号所在的角色没有开启即时派发。',
    guide: GUIDE.roles,
  },
  recipient_not_allowed: {
    detail: '收件人不在生效的人员名单里（未列名，或已被拉黑）。',
    guide: GUIDE.people,
  },
  recipient_out_of_scope: {
    detail: '收件人不在当前角色的即时推送范围内。',
    guide: GUIDE.roles,
  },
  channel_unavailable: {
    detail: '派发通道未启用：当前进程没有接入受控投递通道，需要检查服务装配后重启。',
    guide: null,
  },
  policy_not_configured: {
    detail: '权限策略未配置或已失效，保存有效的权限策略后才能派发。',
    guide: GUIDE.people,
  },
  source_revoked: {
    // 触发原因可能是登录失效、解绑或策略变更三者之一，指向单一分区反而误导，只说明现状。
    detail: '发送途中授权被撤销（登录失效、工号被解绑或策略已变更）。已发出的部分无法撤回，其余内容没有发出。',
    guide: null,
  },
  send_failed: {
    detail: '服务经理Bot 没有连上 WeLink 网关，或网关拒收了这条消息。可稍后重试，持续失败请检查网关。',
    guide: null,
  },
}

export interface DispatchResultView {
  tone: 'success' | 'error'
  /** 一句话结论。 */
  title: string
  /** 原因或补充说明。 */
  detail: string
  guide: DispatchGuide | null
}

const pad = (value: number) => String(value).padStart(2, '0')

/** 从失败里取被拒原因：服务端在 code 里给 dispatch_<reason>；不是已知原因返回 null。 */
export function dispatchDenyReason(error: unknown): DispatchDenyReason | null {
  const code = (error as { code?: unknown } | null)?.code
  const reason = typeof code === 'string' && code.startsWith('dispatch_') ? code.slice('dispatch_'.length) : ''
  return Object.hasOwn(DISPATCH_DENY_TEXT, reason) ? (reason as DispatchDenyReason) : null
}

/** 发送成功：收件人与发送时间常驻显示。 */
export function dispatchSuccessView(recipient: string, at: Date): DispatchResultView {
  return {
    tone: 'success',
    title: `已发送给 ${recipient}`,
    detail: `${pad(at.getHours())}:${pad(at.getMinutes())} 经服务经理Bot 发出私聊，已记入「交办动作审计」。`,
    guide: null,
  }
}

/** 发送失败：已知原因给出说明与指引；未知失败只转述接口返回的信息，不猜测原因。 */
export function dispatchFailureView(error: unknown, fallback: string): DispatchResultView {
  const reason = dispatchDenyReason(error)
  if (reason) return { tone: 'error', title: '未发送', ...DISPATCH_DENY_TEXT[reason] }
  return {
    tone: 'error',
    title: '未发送',
    detail: error instanceof Error && error.message ? error.message : fallback,
    guide: null,
  }
}

export interface DispatchBlockHint {
  text: string
  guide: DispatchGuide | null
}

/** 当前账号不能主动发送时的提示：按当前账号推送权限的被拦原因，说明差在哪一步、该去哪里处理。 */
export function dispatchBlockHint(push: OperatorPushView, state: { usable: boolean; paused: boolean }): DispatchBlockHint {
  if (state.paused) return { text: '策略正在加载、保存或已被其他会话更新，处理完成后再派发。', guide: null }
  if (!state.usable) {
    return { text: '还没有可用的已保存策略。保存权限策略后，才能按绑定工号所在角色的推送权限派发。', guide: null }
  }
  const reason = push.immediate.reason
  switch (reason) {
    case 'unbound':
      return { text: '当前后台账号尚未绑定工号，无法发起派发。工号绑定由机主在权限策略里维护。', guide: null }
    case 'unassigned':
      return { text: '绑定的工号没有有效角色（不在人员名单里，或已被拉黑）。', guide: GUIDE.people }
    case 'immediate_off':
      return { text: '绑定工号所在的角色没有开启即时派发。', guide: GUIDE.roles }
    case 'reply_only':
      return { text: '角色的推送范围为「仅原路回复」，不能主动发起私聊。', guide: GUIDE.roles }
    default:
      return { text: PUSH_REASON_TEXT[reason] ?? PUSH_REASON_TEXT[''], guide: null }
  }
}
