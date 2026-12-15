import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DispatchCard } from './DispatchPanels'
import { ADMIN_ROLE_ID, DEFAULT_ADMIN_ROLE, DEFAULT_GUEST_ROLE, deriveOperatorPush, type AccessPolicy, type RolePush } from './policyFlow'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * 手动派发卡片的渲染回归（node 环境静态渲染，不执行副作用）：
 * 不可发送时按被拦原因给出提示和可点的指引链接；可发送时没有提示、没有结果块，发送按钮在勾选确认前保持禁用。
 * 发送后的结果文案由 dispatchView.test.ts 锁定。
 */

const NO_PUSH: RolePush = { scope: 'reply_only', recipients: [], immediate: false }
const ACTOR = 'a00001001'
const PEER = '60001002'

function policy(push: Partial<RolePush>, people: Record<string, string> = { [ACTOR]: ADMIN_ROLE_ID, [PEER]: 'guest' }, adminBindings: Record<string, string> = { '1': ACTOR }): AccessPolicy {
  return {
    version: 1,
    people,
    blocked: [],
    roles: {
      guest: { ...DEFAULT_GUEST_ROLE, push: { ...NO_PUSH }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      admin: { ...DEFAULT_ADMIN_ROLE, push: { ...NO_PUSH, ...push } },
    },
    adminBindings,
  }
}

function render(p: AccessPolicy, state: { usable?: boolean; paused?: boolean } = {}): string {
  const push = deriveOperatorPush(p, [{ id: 1, username: 'admin' }], 1, [ACTOR, PEER])
  return renderToStaticMarkup(createElement(DispatchCard, {
    push, usable: state.usable ?? true, paused: state.paused ?? false, focusRequest: 0, onDone: () => {},
  }))
}

function links(html: string): Array<[string, string]> {
  return [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/g)].map(match => [match[1]!, match[2]!])
}

function sendButton(html: string): string {
  return html.match(/<button[^>]*>(?:<svg[\s\S]*?<\/svg>)?(?:发送中…|发送私聊)<\/button>/)?.[0] ?? ''
}

describe('DispatchCard：可发送', () => {
  const allowed = policy({ ...NO_PUSH, scope: 'selected', recipients: [PEER], immediate: true })

  it('没有「当前不可发送」和指引链接；勾选确认前发送按钮禁用', () => {
    const html = render(allowed)
    expect(html).toContain('手动派发')
    expect(html).not.toContain('当前不可发送')
    expect(links(html)).toEqual([])
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('role="status"')
    expect(sendButton(html)).toMatch(/\sdisabled=""/)
    expect(html).toContain('id="permission-dispatch-recipient"')
    expect(html).toContain('id="permission-dispatch-confirm"')
  })

  it('策略暂停（加载、保存、冲突）期间同样不可发送，且提示里没有会落空的链接', () => {
    const html = render(allowed, { paused: true })
    expect(html).toContain('当前不可发送')
    expect(html).toContain('策略正在加载、保存或已被其他会话更新')
    expect(links(html)).toEqual([])
  })

  it('推送范围为仅本人时收件人是固定的只读输入框，而不是下拉', () => {
    // 静态渲染不执行副作用，所以只断言控件形态；默认收件人在挂载后才填入。
    const html = render(policy({ ...NO_PUSH, scope: 'self', immediate: true }))
    expect(html).not.toContain('当前不可发送')
    expect(html).toMatch(/<input[^>]*id="permission-dispatch-recipient"[^>]*readOnly=""/)
    expect(html).not.toMatch(/<input[^>]*id="permission-dispatch-recipient"[^>]*\sdisabled=""/)
    expect(html).not.toContain('data-slot="select-trigger"')
  })
})

describe('DispatchCard：不可发送时的提示与指引', () => {
  it('未绑定工号：说明由机主维护绑定，不再给跳转', () => {
    const html = render(policy({ ...NO_PUSH }, undefined, {}))
    expect(html).toContain('当前不可发送')
    expect(html).toContain('当前后台账号尚未绑定工号')
    expect(html).toContain('工号绑定由机主在权限策略里维护')
    expect(links(html)).toEqual([])
  })

  it('角色未开启即时派发、仅原路回复：指向角色配置', () => {
    const off = render(policy({ ...NO_PUSH }))
    expect(off).toContain('绑定工号所在的角色没有开启即时派发')
    expect(links(off)).toEqual([['/roles', '去角色配置调整']])
    const replyOnly = render(policy({ ...NO_PUSH, immediate: true }))
    expect(replyOnly).toContain('角色的推送范围为「仅原路回复」')
    expect(links(replyOnly)).toEqual([['/roles', '去角色配置调整']])
  })

  it('绑定的工号没有有效角色：指向用户配置核对人员名单', () => {
    const html = render(policy({ ...NO_PUSH, scope: 'self', immediate: true }, { [PEER]: 'guest' }))
    expect(html).toContain('绑定的工号没有有效角色')
    expect(links(html)).toEqual([['/users', '去用户配置核对']])
  })

  it('没有可用的已保存策略：说明现状，不给链接', () => {
    const html = render(policy({ ...NO_PUSH, scope: 'selected', recipients: [PEER], immediate: true }), { usable: false })
    expect(html).toContain('还没有可用的已保存策略')
    expect(links(html)).toEqual([])
  })
})
