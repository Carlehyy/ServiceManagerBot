import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PolicyRolesCard, RoleAgentSection } from './PolicyEditor'
import {
  ADMIN_ROLE_ID,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  GUEST_ROLE_ID,
  normalizeAccessPolicyResp,
  roleAgentOptions,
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
 * 角色配置表与「配置」弹窗里助手绑定的渲染回归（node 环境静态渲染，不执行副作用）：
 * 锁定角色表（角色 / 成员 / 助手 / 主动推送 / 操作）与瘦形口径的摘要展示；
 * 助手列显示登记名称并标记需处理的绑定，分配 / 改绑 / 解除在各角色的配置里（RoleAgentSection）。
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

function renderSection(draft: AccessPolicy, roleId: string, registry: AgentRegistryView = { agents: AGENTS, agentRegistryStatus: 'ready' }): string {
  return renderToStaticMarkup(createElement(RoleAgentSection, { draft, view: snapshot(draft, registry), update: noop, roleId }))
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

  it('成员数按草稿人员清点；助手列显示登记名称：游客不可用、绑定显示助手名、未绑定未绑定', () => {
    const html = renderCard()
    // reviewer 1 人、duty 1 人、guest 1 人（成员列是纯数字单元格）。
    expect(html.match(/<td[^>]*class="[^"]*font-numeric[^"]*">1<\/td>/g)).toHaveLength(3)
    const cells = [...html.matchAll(/<td[^>]*class="[^"]*text-xs text-muted-foreground[^"]*"[^>]*>([^<]*)<\/td>/g)].map(match => match[1])
    expect(cells).toContain('不可用') // 游客
    expect(cells).toContain('复核助手') // reviewer → reviewer-bot
    expect(cells.filter(cell => cell === '未绑定')).toHaveLength(3) // 管理员、值班、未开启
    // 绑定的助手 ID 落在单元格的 title 上，便于核对。
    expect(html).toContain('title="reviewer-bot"')
  })

  it('有问题的绑定在助手列就地标出「需处理」，提示进「配置」解除', () => {
    const draft = policy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'ghost', capabilities: { agent: true, behaviorPrompt: '' } }) } })
    const html = renderCard(draft)
    expect(html).toContain('ghost（需处理）')
    expect(html).toContain('text-destructive')
    expect(html).not.toContain('ghost（未登记') // 表格只给标记，问题全文在配置弹窗里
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

  it('说明改为在「配置」里绑定助手；表格里的配置入口齐全', () => {
    const html = renderCard()
    expect(html).toContain('点「配置」绑定助手')
    expect(html).toContain('保存仍在顶部「保存权限策略」统一生效')
    expect(html).not.toContain('助手的分配在助手配置页')
    // 静态渲染不打开弹窗，但表格里的配置入口齐全。
    expect(html.match(/aria-label="配置 /g)).toHaveLength(5)
  })

  it('登记表不可用不影响角色表渲染：助手列仍按草稿的显式绑定展示', () => {
    const html = renderToStaticMarkup(createElement(PolicyRolesCard, {
      draft: policy(), view: snapshot(policy(), { agents: [], agentRegistryStatus: 'missing' }), update: noop, roleId: 'admin', onRoleChange: noop,
    }))
    expect(html).toContain('reviewer-bot（需处理）') // 登记表读不到，存量绑定回落 ID 并标记待处理
    expect(html).toContain('未绑定')
  })
})

describe('RoleAgentSection：配置里的助手绑定', () => {
  it('非游客角色提供绑定下拉，可访问名称带角色名；说明改选即改绑、重复不可占用', () => {
    const html = renderSection(policy(), 'reviewer')
    expect(html).toContain('绑定助手')
    expect(html).toContain('aria-label="角色 复核 的绑定助手"')
    expect(html).toContain('data-slot="select-trigger"')
    expect(html).toContain('保存权限策略且助手上线后')
    expect(html).toContain('改选即改绑')
    expect(html).toContain('不可选')
    // 有效绑定（reviewer → reviewer-bot 已登记）不出现解除入口。
    expect(html).not.toContain('解除绑定')
  })

  it('未登记的存量绑定给出问题全文，并提供就地「解除绑定」', () => {
    const draft = policy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'ghost', capabilities: { agent: true, behaviorPrompt: '' } }) } })
    const html = renderSection(draft, 'reviewer')
    expect(html).toContain('角色 reviewer 绑定了未登记的 ACP 助手 ghost')
    expect(html).toContain('解除绑定')
    // 未登记的当前绑定仍保留为下拉选项，便于核对（选项模型）。
    expect(roleAgentOptions(draft, { agents: AGENTS, agentRegistryStatus: 'ready' }, 'reviewer'))
      .toContainEqual({ value: 'ghost', label: 'ghost（未登记）', disabled: false })
  })

  it('同一助手被两个角色绑定时双方提示重复；第三方视角的下拉禁用该助手并注明占用者', () => {
    const draft = policy({ roles: { ...policy().roles, duty: role('值班', { agentId: 'reviewer-bot', capabilities: { agent: true, behaviorPrompt: '' } }) } })
    const html = renderSection(draft, 'duty')
    expect(html).toContain('同一个 ACP 助手')
    // 站在管理员（第三方）角度：reviewer-bot 已被占用，不可再选。
    expect(roleAgentOptions(draft, { agents: AGENTS, agentRegistryStatus: 'ready' }, 'admin').find(option => option.value === 'reviewer-bot'))
      .toMatchObject({ disabled: true, label: '复核助手（已绑定 复核）' })
  })

  it('游客不可绑定：误存的存量绑定就地提示并可解除，不渲染下拉', () => {
    const draft = policy({ roles: { ...policy().roles, guest: role('游客', { agentId: 'writer' }) } })
    const html = renderSection(draft, GUEST_ROLE_ID)
    expect(html).toContain('游客不绑定助手')
    expect(html).toContain('存量绑定')
    expect(html).toContain('解除绑定')
    expect(html).not.toContain('data-slot="select-trigger"')
  })

  it('登记表无效：说明暂无可选助手，存量绑定仍给解除入口；缺失时引导去助手配置登记', () => {
    const invalid = renderSection(policy(), 'reviewer', { agents: [], agentRegistryStatus: 'invalid' })
    expect(invalid).toContain('ACP 登记配置无效')
    expect(invalid).toContain('解除绑定')
    expect(invalid).not.toContain('href="/assistants"')
    const missing = renderSection(policy(), 'reviewer', { agents: [], agentRegistryStatus: 'missing' })
    expect(missing).toContain('尚未登记 ACP 助手')
    expect(missing).toContain('href="/assistants"')
  })
})
