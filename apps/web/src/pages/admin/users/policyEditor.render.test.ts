import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PolicyRolesCard } from './PolicyEditor'
import {
  ADMIN_ROLE_ID,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  GUEST_ROLE_ID,
  normalizeAccessPolicyResp,
  type AccessPolicy,
  type AccessPolicyResp,
  type AccessRole,
  type AgentRegistryView,
  type PolicyAgent,
  type RoleCapabilities,
  type RolePush,
} from './policyFlow'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * 角色配置表的渲染回归（node 环境静态渲染，不执行副作用）：
 * 锁定角色表（角色 / 成员 / 助手 / 主动推送 / 操作）与瘦形口径的摘要展示；
 * 助手列只反映显式绑定状态，绑定的分配入口在助手配置页。
 */

const CAPS: RoleCapabilities = { agent: false, behaviorPrompt: '' }
const NO_PUSH: RolePush = { scope: 'reply_only', recipients: [], immediate: false }
const AGENTS: PolicyAgent[] = [
  { id: 'reviewer-bot', name: '复核助手' },
  { id: 'writer', name: 'writer' },
]

function role(name: string, patch: Partial<AccessRole> = {}): AccessRole {
  return { name, push: { ...NO_PUSH }, capabilities: { ...CAPS }, ...patch }
}

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: { h00914276: 'reviewer', a00000001: 'guest', z00100001: 'duty' },
    blocked: [],
    roles: {
      [GUEST_ROLE_ID]: { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      [ADMIN_ROLE_ID]: { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } },
      reviewer: role('复核', { agentId: 'reviewer-bot', capabilities: { agent: true, behaviorPrompt: '保持简洁' } }),
      duty: role('值班', { push: { scope: 'selected', recipients: ['a00000001'], immediate: true } }),
      off: role('未开启', { push: { scope: 'self', recipients: [], immediate: false } }),
    },
    adminBindings: {},
    ...patch,
  }
}

function snapshot(draft: AccessPolicy, registry: AgentRegistryView = { agents: AGENTS, agentRegistryStatus: 'ready' }): AccessPolicyResp {
  return normalizeAccessPolicyResp({ ok: true, revision: 'r1', configured: true, policy: draft, ...registry })
}

const noop = () => {}

function renderCard(draft: AccessPolicy = policy(), roleId = 'admin'): string {
  return renderToStaticMarkup(createElement(PolicyRolesCard, { draft, view: snapshot(draft), update: noop, roleId, onRoleChange: noop }))
}

describe('PolicyRolesCard：角色配置表', () => {
  it('照常列出全部角色，内置角色在前、自定义按名称排序，删除入口只给自定义角色', () => {
    const html = renderCard()
    for (const name of ['游客', '管理员', '复核', '值班', '未开启']) expect(html).toContain(name)
    for (const built of ['内置', '自定义']) expect(html).toContain(built)
    expect(html).toContain('aria-label="配置 复核"')
    expect(html).toContain('aria-label="删除 复核"')
    expect(html).not.toContain('aria-label="删除 管理员"')
    expect(html).not.toContain('aria-label="删除 游客"')
    expect(html).toContain('新建角色')
  })

  it('成员数按草稿人员清点；助手列只反映显式绑定：游客不可用、绑定已绑定、未绑定未绑定', () => {
    const html = renderCard()
    // reviewer 1 人、duty 1 人、guest 1 人（成员列是纯数字单元格）。
    expect(html.match(/<td[^>]*class="[^"]*font-numeric[^"]*">1<\/td>/g)).toHaveLength(3)
    const cells = [...html.matchAll(/<td[^>]*class="[^"]*text-xs text-muted-foreground[^"]*"[^>]*>([^<]*)<\/td>/g)].map(match => match[1])
    expect(cells).toContain('不可用') // 游客
    expect(cells).toContain('已绑定') // reviewer → reviewer-bot
    expect(cells.filter(cell => cell === '未绑定')).toHaveLength(3) // 管理员、值班、未开启
    // 绑定的助手 ID 落在单元格的 title 上，便于核对。
    expect(html).toContain('title="reviewer-bot"')
  })

  it('主动推送列：仅原路回复是灰字，开启即时是徽标，范围未开即时是「未开启」+ 范围', () => {
    const html = renderCard()
    expect(html).toContain('仅原路回复')
    expect(html.match(/>即时</g)).toHaveLength(1)
    expect(html).toContain('未开启')
    expect(html).toContain('仅本人')
    expect(html).toContain('指定成员')
    expect(html).not.toContain('定时')
  })

  it('说明指向助手配置页；未绑定的角色照常保留行为提示的编辑入口（弹窗打开后）', () => {
    const html = renderCard()
    expect(html).toContain('助手的分配在助手配置页')
    expect(html).toContain('保存仍在顶部「保存权限策略」统一生效')
    // 静态渲染不打开弹窗，但表格里的配置入口齐全。
    expect(html.match(/aria-label="配置 /g)).toHaveLength(5)
  })

  it('登记表不可用不影响角色表渲染：助手列仍按草稿的显式绑定展示', () => {
    const html = renderToStaticMarkup(createElement(PolicyRolesCard, {
      draft: policy(), view: snapshot(policy(), { agents: [], agentRegistryStatus: 'missing' }), update: noop, roleId: 'admin', onRoleChange: noop,
    }))
    expect(html).toContain('已绑定')
    expect(html).toContain('未绑定')
  })
})
