import { describe, expect, it } from 'vitest'
import {
  ADMIN_ROLE_ID,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  deriveOperatorPush,
  normalizeAccessPolicyResp,
  type AccessPolicy,
  type AccessRole,
} from './policyFlow'
import {
  auditActionLabel,
  errorText,
  operatorPushBadge,
  permissionOverview,
  policyIsUsable,
  pushChannelLine,
  pushPendingText,
  splitAuditTime,
} from './policyView'

/** 权限配置页展示模型的口径锁定（node 环境，不渲染组件）。 */

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: {},
    blocked: [],
    roles: {
      guest: { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      admin: { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } },
    },
    adminBindings: {},
    ...patch,
  }
}

/** 与服务端一致：candidates 是已保存的人员白名单（规范化工号）。 */
const CANDIDATES = ['a00000001', 'h00914276', 'z00100001']
const OPERATORS = [{ id: 1, username: 'root' }, { id: 2, username: 'backup' }]

function response(patch: Record<string, unknown> = {}) {
  return normalizeAccessPolicyResp({
    ok: true,
    revision: 'r1',
    configured: true,
    candidates: CANDIDATES,
    operators: OPERATORS,
    requestingUserId: 1,
    ...patch,
  })
}

const pushRole: AccessRole = { name: '值班', push: { scope: 'selected', recipients: ['a00000001'], immediate: true }, capabilities: { agent: true, behaviorPrompt: '' } }

describe('policyIsUsable / permissionOverview：统计卡数值', () => {
  it('只有已配置且校验有效的策略才按其展示授权', () => {
    expect(policyIsUsable({ configured: true, invalid: false })).toBe(true)
    expect(policyIsUsable({ configured: false, invalid: false })).toBe(false)
    expect(policyIsUsable({ configured: true, invalid: true })).toBe(false)
  })

  it('白名单、角色数按草稿策略计数；可主动推送的角色只算开了即时派发且范围不止原路回复的角色', () => {
    const view = response({
      policy: policy({
        people: { h00914276: ADMIN_ROLE_ID, a00000001: 'guest', z00100001: 'duty' },
        adminBindings: { '1': 'z00100001' },
        roles: {
          ...policy().roles,
          duty: pushRole,
          reply: { ...pushRole, name: '只回复', push: { scope: 'reply_only', recipients: [], immediate: true } },
          off: { ...pushRole, name: '未开启', push: { scope: 'selected', recipients: [], immediate: false } },
        },
      }),
    })
    const items = permissionOverview(view)
    expect(items.map(item => item.label)).toEqual(['白名单人数', '角色数', '可主动推送的角色', '我可主动发给'])
    expect(items.map(item => item.value)).toEqual([3, 5, 1, 2]) // 可发给：本人 + 角色勾选的 a00000001
    expect(items.map(item => item.unit)).toEqual(['人', '', '', '人'])
    expect(items.find(item => item.key === 'pushRoles')!.emphasized).toBe(true)
    expect(items.filter(item => item.emphasized).map(item => item.key)).toEqual(['pushRoles'])
  })

  it('没有可主动推送的角色时不强调；策略未配置或无效时「我可主动发给」为 0', () => {
    const quiet = response({ policy: policy({ people: { h00914276: ADMIN_ROLE_ID }, adminBindings: { '1': 'h00914276' } }) })
    expect(permissionOverview(quiet).map(item => item.value)).toEqual([1, 2, 0, 0])
    const bound = response({ policy: policy({ people: { h00914276: 'duty' }, adminBindings: { '1': 'h00914276' }, roles: { ...policy().roles, duty: pushRole } }) })
    expect(permissionOverview(bound).find(item => item.key === 'mine')!.value).toBe(1)
    expect(permissionOverview(response({ configured: false, policy: bound.policy })).find(item => item.key === 'mine')!.value).toBe(0)
    expect(permissionOverview(response({ invalid: true, policy: bound.policy })).find(item => item.key === 'mine')!.value).toBe(0)
  })
})

describe('当前账号的推送权限：徽标、通道文案与待配置说明', () => {
  const base = policy({ people: { h00914276: 'duty', a00000001: 'guest' }, adminBindings: { '1': 'h00914276' }, roles: { ...policy().roles, duty: pushRole } })

  it('策略无效 → 策略无效；未配置 → 未配置', () => {
    const view = response({ policy: base })
    expect(operatorPushBadge({ ...view, invalid: true }, deriveOperatorPush(base, OPERATORS, 1, CANDIDATES))).toEqual({ label: '策略无效', tone: 'destructive' })
    expect(operatorPushBadge({ ...view, configured: false }, deriveOperatorPush(base, OPERATORS, 1, CANDIDATES))).toEqual({ label: '未配置', tone: 'warning' })
  })

  it('即时派发已开为已授权，未开为未授权（仅剩即时一条通道）', () => {
    const view = response({ policy: base })
    expect(operatorPushBadge(view, deriveOperatorPush(base, OPERATORS, 1, CANDIDATES))).toEqual({ label: '已授权', tone: 'success' })
    expect(operatorPushBadge(view, deriveOperatorPush(policy({ people: { h00914276: 'guest' }, adminBindings: { '1': 'h00914276' } }), OPERATORS, 1, CANDIDATES))).toEqual({ label: '未授权', tone: 'neutral' })
  })

  it('待配置说明区分「从未保存」与「已保存但无效」；可用时为 null', () => {
    expect(pushPendingText({ configured: true, invalid: false })).toBeNull()
    expect(pushPendingText({ configured: false, invalid: false })).toBe('还没保存权限设置。')
    expect(pushPendingText({ configured: true, invalid: true })).toBe('已保存的权限策略无效。')
  })

  it('通道文案：待配置 / 已授权 / 未授权并给出原因', () => {
    const push = deriveOperatorPush(base, OPERATORS, 1, CANDIDATES)
    expect(pushChannelLine('即时派发', push.immediate, null)).toEqual({ state: 'allowed', text: '即时派发已授权' })
    expect(pushChannelLine('即时派发', push.immediate, '还没保存权限设置。')).toEqual({ state: 'pending', text: '即时派发：还没保存权限设置。' })
    const unbound = deriveOperatorPush(base, OPERATORS, 2, CANDIDATES)
    expect(pushChannelLine('即时派发', unbound.immediate, null)).toEqual({ state: 'blocked', text: '即时派发未授权：当前后台账号尚未绑定工号。' })
    const replyOnly = deriveOperatorPush(policy({ ...base, roles: { ...base.roles, duty: { ...pushRole, push: { ...pushRole.push, scope: 'reply_only' } } } }), OPERATORS, 1, CANDIDATES)
    expect(pushChannelLine('即时派发', replyOnly.immediate, null).text).toBe('即时派发未授权：角色的推送范围为「仅原路回复」。')
    expect(pushChannelLine('即时派发', deriveOperatorPush(base, OPERATORS, 99, CANDIDATES).immediate, null).text).toBe('即时派发未授权：无法识别当前登录账号。')
  })

  it('每条拦截原因都有对应文案，不会出现空说明', () => {
    const reasons = ['no_operator', 'unbound', 'unassigned', 'immediate_off', 'reply_only'] as const
    const seen = new Set([
      ...reasons.map(reason => pushChannelLine('即时派发', { allowed: false, recipients: [], reason }, null).text),
      pushChannelLine('即时派发', { allowed: false, recipients: [], reason: '' }, null).text,
    ])
    expect(seen.size).toBe(reasons.length + 1)
    for (const text of seen) expect(text).toMatch(/^[\u4e00-\u9fa5]+未授权：.+。$/u)
  })
})

describe('审计记录展示：动作名与时间', () => {
  it('已登记的动作码给出中文名；未登记的原样显示且不猜测', () => {
    expect(auditActionLabel('dispatch')).toEqual({ label: '发送私聊', known: true })
    expect(auditActionLabel('access-policy-update')).toEqual({ label: '保存权限策略', known: true })
    expect(auditActionLabel(' schedule-task-create ')).toEqual({ label: '创建定时任务', known: true })
    expect(auditActionLabel('mcp-dispatch')).toEqual({ label: 'MCP 发送私聊', known: true })
    expect(auditActionLabel('mcp-token-create')).toEqual({ label: '签发 MCP 令牌', known: true })
    expect(auditActionLabel('mcp-token-revoke')).toEqual({ label: '撤销 MCP 令牌', known: true })
    expect(auditActionLabel('pm2 restart smbot')).toEqual({ label: '本机进程操作', known: true })
    expect(auditActionLabel('future-action')).toEqual({ label: 'future-action', known: false })
    expect(auditActionLabel('constructor')).toEqual({ label: 'constructor', known: false })
    expect(auditActionLabel('')).toEqual({ label: '', known: false })
  })

  it('时间按首个空格拆成日期与时刻；没有空格时整体当作时刻', () => {
    expect(splitAuditTime('2026-12-09 14:26:31')).toEqual({ date: '2026-12-09', time: '14:26:31' })
    expect(splitAuditTime(' 14:26 ')).toEqual({ date: '', time: '14:26' })
    expect(splitAuditTime('')).toEqual({ date: '', time: '' })
  })
})

describe('errorText：失败提示回落', () => {
  it('Error 用自带信息，其余情况回落到默认说明', () => {
    expect(errorText(new Error('服务暂不可用'), '派发失败')).toBe('服务暂不可用')
    expect(errorText('boom', '派发失败')).toBe('派发失败')
    expect(errorText(undefined, '审计加载失败')).toBe('审计加载失败')
    expect(errorText(null, '')).toBe('')
  })
})
