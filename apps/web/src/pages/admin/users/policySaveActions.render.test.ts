import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PolicyDraftFrame, PolicySaveActions } from './policyDraftFrame'
import {
  ADMIN_ROLE_ID, DEFAULT_ADMIN_ROLE, DEFAULT_GUEST_ROLE, GUEST_ROLE_ID, normalizeAccessPolicyResp,
  type AccessPolicy, type AccessPolicyResp,
} from './policyFlow'
import { UsersPage, WeLinkPeople } from './UsersPage'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

// 草稿状态由用例直接注入：这里只验证各状态下的渲染，不触发真实的读取与保存。
const ctx = vi.hoisted(() => ({
  current: {
    view: null as AccessPolicyResp | null,
    draft: null as AccessPolicy | null,
    loading: false,
    loadError: null as string | null,
    saving: false,
    stale: false,
    auditKey: 0,
    update: () => {},
    load: async () => {},
    save: async () => {},
    refreshAudit: () => {},
    refreshAgentRegistry: async () => {},
  },
}))
vi.mock('./policyDraftContext', () => ({ usePolicyDraft: () => ctx.current }))

/**
 * 页面内保存入口与去掉顶部保存条后的框架（node 环境静态渲染，不执行副作用）：
 * 没有未保存改动时不出现；有改动时给「保存权限策略」与「撤销改动」；
 * 保存条隐藏后，读取失败 / 策略被他人更新时的重载按钮并入对应提示，保证仍可恢复。
 */

const NEW = 't00123456'

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: {},
    blocked: [],
    roles: { [GUEST_ROLE_ID]: { ...DEFAULT_GUEST_ROLE }, [ADMIN_ROLE_ID]: { ...DEFAULT_ADMIN_ROLE } },
    adminBindings: {},
    ...patch,
  }
}

/** 已保存策略为 saved，当前草稿为 draft。 */
function set(draft: AccessPolicy, saved: AccessPolicy = draft, patch: Record<string, unknown> = {}) {
  const view = normalizeAccessPolicyResp({ ok: true, revision: 'r1', configured: true, policy: saved, agents: [], agentRegistryStatus: 'ready' })
  ctx.current = { ...ctx.current, draft, view, loading: false, loadError: null, saving: false, stale: false, ...patch } as typeof ctx.current
}

const count = (html: string, needle: string): number => html.split(needle).length - 1
const actions = (): string => renderToStaticMarkup(createElement(PolicySaveActions))
const page = (statusBar?: boolean): string => renderToStaticMarkup(createElement(PolicyDraftFrame,
  { showOverview: false, statusBar, children: createElement('p', null, '名单内容') }))

/** 从告警标题起到下一个告警前的片段：保存条隐藏后，重载按钮应并入对应告警。 */
function alertBlock(html: string, title: string): string {
  const start = html.indexOf(title)
  expect(start, title).toBeGreaterThan(-1)
  const next = html.indexOf('role="alert"', start)
  return next === -1 ? html.slice(start) : html.slice(start, next)
}

beforeEach(() => set(policy()))

describe('PolicySaveActions', () => {
  it('没有未保存改动时不渲染', () => {
    expect(actions()).toBe('')
  })

  it('有未保存改动时给「保存权限策略」与「撤销改动」，可保存时不禁用', () => {
    set(policy({ people: { [NEW]: GUEST_ROLE_ID } }), policy())
    const html = actions()
    expect(html).toContain('撤销改动')
    expect(html).toContain('>保存权限策略</button>')
    expect(html).not.toContain(' disabled=""')
  })

  it('重新加载在途：「撤销改动」转圈并显示「加载中…」，两个按钮都禁用', () => {
    set(policy({ people: { [NEW]: GUEST_ROLE_ID } }), policy(), { loading: true })
    const html = actions()
    expect(html).toContain('加载中…')
    expect(count(html, ' disabled=""')).toBe(2)
  })

  it('保存中显示「保存中…」，「撤销改动」一并禁用', () => {
    set(policy({ people: { [NEW]: GUEST_ROLE_ID } }), policy(), { saving: true })
    expect(actions()).toContain('保存中…')
    expect(count(actions(), ' disabled=""')).toBe(2)
  })

  it('策略被他人更新、重新加载失败或草稿有错时保存禁用，「撤销改动」仍可用', () => {
    const changed = policy({ people: { [NEW]: GUEST_ROLE_ID } })
    for (const patch of [{ stale: true }, { loadError: '网络异常' }]) {
      set(changed, policy(), patch)
      expect(count(actions(), ' disabled=""'), JSON.stringify(patch)).toBe(1)
    }
    set(policy({ people: { [NEW]: 'missing-role' } }), policy())
    expect(count(actions(), ' disabled=""')).toBe(1)
  })
})

describe('PolicyDraftFrame statusBar', () => {
  it('默认保留顶部保存条；statusBar=false 时不再输出保存条，仍渲染页面内容', () => {
    const withBar = page()
    expect(withBar).toContain('<h2')
    expect(withBar).toContain('保存将提交当前权限策略草稿')
    expect(withBar).toContain('重新加载策略')
    const withoutBar = page(false)
    expect(withoutBar).toContain('名单内容')
    expect(withoutBar).not.toContain('保存将提交当前权限策略草稿')
    expect(withoutBar).not.toContain('重新加载策略')
  })

  it('保存条隐藏后，读取失败与策略被他人更新的提示里带重载按钮；显示保存条时不重复', () => {
    set(policy(), policy(), { loadError: '网络异常' })
    expect(count(alertBlock(page(false), '权限策略重新加载失败'), '</button>')).toBe(1)
    expect(count(alertBlock(page(), '权限策略重新加载失败'), '</button>')).toBe(0)

    set(policy(), policy(), { stale: true })
    expect(count(alertBlock(page(false), '策略已被其他会话更新'), '</button>')).toBe(1)
    expect(count(alertBlock(page(), '策略已被其他会话更新'), '</button>')).toBe(0)
  })

  it('并入告警的重载按钮：有未保存改动时说明会放弃草稿，在途时转圈', () => {
    set(policy({ people: { [NEW]: GUEST_ROLE_ID } }), policy(), { loadError: '网络异常' })
    expect(alertBlock(page(false), '权限策略重新加载失败')).toContain('放弃草稿并重载')
    set(policy(), policy(), { loadError: '网络异常' })
    expect(alertBlock(page(false), '权限策略重新加载失败')).toContain('重新加载策略')
    set(policy({ people: { [NEW]: GUEST_ROLE_ID } }), policy(), { stale: true, loading: true })
    expect(alertBlock(page(false), '策略已被其他会话更新')).toContain('加载中…')
  })

  it('首次读取时的骨架屏不为已隐藏的保存条占位', () => {
    ctx.current = { ...ctx.current, view: null, draft: null, loading: true }
    expect(count(page(false), 'data-slot="skeleton"')).toBe(1)
    expect(count(page(), 'data-slot="skeleton"')).toBe(2)
  })
})

describe('UsersPage', () => {
  it('人员名单上方没有保存条和判定说明；无改动时标题右侧只有「添加人员」', () => {
    const html = renderToStaticMarkup(createElement(WeLinkPeople))
    const gateway = renderToStaticMarkup(createElement(UsersPage))
    expect(gateway).toContain('消息网关')
    expect(gateway).toContain('消息通道')
    expect(gateway).toContain('WeLink 名单')
    expect(gateway).not.toContain('添加人员')
    expect(html).toContain('人员名单')
    expect(html).toContain('添加人员')
    for (const gone of ['保存将提交当前权限策略草稿', '重新加载策略', '收到消息后如何判定', '保存权限策略', '撤销改动']) {
      expect(html, gone).not.toContain(gone)
    }
    expect(html.indexOf('data-slot="empty"')).toBeGreaterThan(html.indexOf('人员名单'))
    expect(html).not.toContain('data-slot="table"')
  })

  it('有未保存改动时，保存入口出现在人员名单标题右侧、「添加人员」之前', () => {
    set(policy({ people: { [NEW]: GUEST_ROLE_ID } }), policy())
    const html = renderToStaticMarkup(createElement(WeLinkPeople))
    const title = html.indexOf('人员名单')
    const save = html.indexOf('>保存权限策略</button>')
    const undo = html.indexOf('>撤销改动</button>')
    const add = html.indexOf('>添加人员</button>')
    expect(undo).toBeGreaterThan(title)
    expect(save).toBeGreaterThan(undo)
    expect(add).toBeGreaterThan(save)
    expect(html).not.toContain('保存将提交当前权限策略草稿')
  })
})
