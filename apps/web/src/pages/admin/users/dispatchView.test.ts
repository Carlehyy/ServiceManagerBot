import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  DISPATCH_DENY_TEXT,
  dispatchBlockHint,
  dispatchDenyReason,
  dispatchFailureView,
  dispatchSuccessView,
  type DispatchDenyReason,
} from './dispatchView'
import { ADMIN_ROLE_ID, DEFAULT_ADMIN_ROLE, DEFAULT_GUEST_ROLE, deriveOperatorPush, type AccessPolicy, type RolePush } from './policyFlow'

/** 手动派发展示模型的口径锁定（node 环境，不渲染组件）：结果常驻文案、被拒原因到指引的映射、不可发送时的提示。 */

const NO_PUSH: RolePush = { scope: 'reply_only', recipients: [], immediate: false }
const ACTOR = 'a00001001'
const PEER = '60001002'

function policy(push: Partial<RolePush> = {}, people: Record<string, string> = { [ACTOR]: ADMIN_ROLE_ID, [PEER]: 'guest' }): AccessPolicy {
  return {
    version: 1,
    people,
    blocked: [],
    roles: {
      guest: { ...DEFAULT_GUEST_ROLE, push: { ...NO_PUSH }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      admin: { ...DEFAULT_ADMIN_ROLE, push: { scope: 'reply_only', recipients: [], immediate: false, ...push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } },
    },
    adminBindings: { '1': ACTOR },
  }
}

const candidates = [ACTOR, PEER]
const pushOf = (p: AccessPolicy, operatorId: number | undefined = 1) => deriveOperatorPush(p, [{ id: 1, username: 'admin' }], operatorId, candidates)
const denied = (reason: DispatchDenyReason) => new ApiError('服务端文案', 403, `dispatch_${reason}`)

describe('手动派发结果：成功', () => {
  it('成功结果显示收件人与发送时间，不带指引', () => {
    const view = dispatchSuccessView(PEER, new Date(2026, 11, 11, 9, 5))
    expect(view).toEqual({
      tone: 'success',
      title: `已发送给 ${PEER}`,
      detail: '09:05 经服务经理Bot 发出私聊，已记入「交办动作审计」。',
      guide: null,
    })
  })
})

describe('手动派发结果：被拒', () => {
  it('每种被拒原因都有说明；需要改配置的原因指向对应的配置页', () => {
    const expectedGuides: Partial<Record<DispatchDenyReason, { label: string; path: string }>> = {
      actor_not_allowed: { label: '去绑定工号', path: '/users' },
      push_not_allowed: { label: '去角色配置调整', path: '/roles' },
      recipient_out_of_scope: { label: '去角色配置调整', path: '/roles' },
      recipient_not_allowed: { label: '去用户配置核对', path: '/users' },
      policy_not_configured: { label: '去用户配置核对', path: '/users' },
    }
    for (const [reason, entry] of Object.entries(DISPATCH_DENY_TEXT) as Array<[DispatchDenyReason, { detail: string; guide: unknown }]>) {
      expect(entry.detail, reason).not.toBe('')
      expect(dispatchDenyReason(denied(reason)), reason).toBe(reason)
      expect(dispatchFailureView(denied(reason), '回落文案'), reason).toEqual({ tone: 'error', title: '未发送', ...entry })
      expect(entry.guide, reason).toEqual(expectedGuides[reason] ?? null)
    }
  })

  it('指引只指向用户配置与角色配置两个页面，不会把人带到站外', () => {
    const paths = new Set(Object.values(DISPATCH_DENY_TEXT).flatMap(entry => (entry.guide ? [entry.guide.path] : [])))
    expect([...paths].sort()).toEqual(['/roles', '/users'].sort())
  })

  it('不在推送范围内时说明原因并指向角色配置；被拒文案不照搬服务端的内部措辞', () => {
    const view = dispatchFailureView(denied('recipient_out_of_scope'), '回落文案')
    expect(view.detail).toContain('不在当前角色的即时推送范围内')
    expect(view.detail).not.toContain('服务端文案')
    expect(view.guide?.path).toBe('/roles')
  })

  it('没有已知 code 的失败只转述接口信息；没有信息时用调用方的回落文案', () => {
    expect(dispatchDenyReason(new ApiError('发送失败：网关未连接', 500))).toBeNull()
    expect(dispatchFailureView(new ApiError('发送失败：网关未连接', 500), '派发失败')).toEqual({
      tone: 'error', title: '未发送', detail: '发送失败：网关未连接', guide: null,
    })
    // 形似 code 但原因未登记：不猜测
    expect(dispatchDenyReason(new ApiError('x', 403, 'dispatch_future_reason'))).toBeNull()
    expect(dispatchDenyReason(new ApiError('x', 403, 'models_revision_conflict'))).toBeNull()
    expect(dispatchFailureView(new Error(''), '派发失败，请稍后重试。').detail).toBe('派发失败，请稍后重试。')
    expect(dispatchFailureView('boom', '派发失败').detail).toBe('派发失败')
  })
})

describe('不可发送时的提示', () => {
  const usable = { usable: true, paused: false }

  it('未绑定、角色未开启、仅原路回复、工号无有效角色：各给出去向', () => {
    // 请求方不在后台账号列表里：无法识别当前登录账号
    const unidentified = deriveOperatorPush(policy({ ...NO_PUSH }), [{ id: 1, username: 'admin' }], 2, candidates)
    expect(unidentified.immediate.reason).toBe('no_operator')
    expect(dispatchBlockHint(unidentified, usable)).toEqual({ text: '无法识别当前登录账号。', guide: null })
    expect(dispatchBlockHint(pushOf({ ...policy(), adminBindings: {} }), usable)).toEqual({
      text: '当前后台账号尚未绑定工号。绑定后，由该工号所在角色的推送设置决定能发给谁。',
      guide: { label: '去绑定工号', path: '/users' },
    })
    expect(dispatchBlockHint(pushOf(policy({ ...NO_PUSH })), usable)).toEqual({
      text: '绑定工号所在的角色没有开启即时派发。',
      guide: { label: '去角色配置调整', path: '/roles' },
    })
    expect(dispatchBlockHint(pushOf(policy({ ...NO_PUSH, immediate: true })), usable)).toEqual({
      text: '角色的推送范围为「仅原路回复」，不能主动发起私聊。',
      guide: { label: '去角色配置调整', path: '/roles' },
    })
    expect(dispatchBlockHint(pushOf(policy({ ...NO_PUSH, scope: 'self', immediate: true }, { [PEER]: 'guest' })), usable)).toEqual({
      text: '绑定的工号没有有效角色（不在人员名单里，或已被拉黑）。',
      guide: { label: '去用户配置核对', path: '/users' },
    })
  })

  it('暂停（加载、保存、冲突）与没有可用策略时只说明现状，不给会落空的指引', () => {
    const allowed = pushOf(policy({ ...NO_PUSH, scope: 'selected', recipients: [PEER], immediate: true }))
    expect(allowed.immediate.allowed).toBe(true)
    expect(dispatchBlockHint(allowed, { usable: true, paused: true })).toEqual({ text: '策略正在加载、保存或已被其他会话更新，处理完成后再派发。', guide: null })
    expect(dispatchBlockHint(allowed, { usable: false, paused: false })).toEqual({
      text: '还没有可用的已保存策略。保存权限策略后，才能按绑定工号所在角色的推送权限派发。',
      guide: null,
    })
    // 暂停优先于其他状态
    expect(dispatchBlockHint(pushOf(policy({ ...NO_PUSH })), { usable: false, paused: true }).guide).toBeNull()
  })
})
