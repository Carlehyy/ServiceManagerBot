import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AssistantsBody } from './AssistantsPage'
import {
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  UNASSIGNED_AGENT,
  agentAssignedRole,
  agentAssignmentOptions,
  assignAgentToRole,
  normalizeAccessPolicyResp,
  validatePolicyDraft,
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
 * 助手配置页主体的渲染回归（node 环境静态渲染，不执行副作用）：
 * 已登记助手的下拉选项、分配规则、登记表状态与未配置提示、
 * 需要处理的绑定与未绑定角色卡。共享草稿上下文用替身注入快照。
 */

const store = vi.hoisted(() => ({
  state: null as { view: AccessPolicyResp; draft: AccessPolicy } | null,
}))

vi.mock('./policyDraftContext', () => ({
  usePolicyDraft: () => store.state,
}))

const CAPS: RoleCapabilities = { agent: false, behaviorPrompt: '' }
const NO_PUSH: RolePush = { scope: 'reply_only', recipients: [], immediate: false }
const AGENTS: PolicyAgent[] = [
  { id: 'reviewer-bot', name: '复核助手' },
  { id: 'writer', name: 'writer' },
  { id: 'audit', name: '审计 Agent' },
]
const READY: AgentRegistryView = { agents: AGENTS, agentRegistryStatus: 'ready' }

function role(name: string, patch: Partial<AccessRole> = {}): AccessRole {
  return { name, push: { ...NO_PUSH }, capabilities: { ...CAPS }, ...patch }
}

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: { h00914276: 'reviewer' },
    blocked: [],
    roles: {
      guest: { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      admin: { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } },
      reviewer: role('复核'),
      duty: role('值班', { agentId: 'writer', capabilities: { agent: true, behaviorPrompt: '' } }),
    },
    adminBindings: {},
    ...patch,
  }
}

function render(draft: AccessPolicy, registry: AgentRegistryView = READY, configured = true): string {
  const view = normalizeAccessPolicyResp({ ok: true, revision: 'r1', configured, policy: draft, ...registry })
  store.state = { view, draft }
  return renderToStaticMarkup(createElement(AssistantsBody))
}

describe('已登记的助手表：分配下拉', () => {
  it('每个已登记助手一行：名称 + 公开 ID + 有效徽标；分配控件的当前值反映草稿里的绑定', () => {
    const draft = policy()
    const html = render(draft)
    expect(html).toContain('已登记的助手')
    expect(html).toContain('复核助手')
    expect(html).toContain('reviewer-bot')
    expect(html).toContain('审计 Agent')
    expect(html).toContain('有效')
    // duty 绑定了 writer：writer 行当前值是 duty，其余是未分配。
    expect(AGENTS.map(agent => agentAssignedRole(draft, agent.id))).toEqual([UNASSIGNED_AGENT, 'duty', UNASSIGNED_AGENT])
    // 每行一个 shadcn Select 触发器，可访问名称与原生下拉时期一致
    expect(html.match(/data-slot="select-trigger"/g)).toHaveLength(AGENTS.length)
    expect(html).toContain('助手 复核助手 的分配角色')
    expect(html).toContain('助手 审计 Agent 的分配角色')
  })

  it('长远程目录和模型完整显示在可换行的运行位置列，不改变角色分配', () => {
    const draft = policy()
    const view = normalizeAccessPolicyResp({ ok: true, revision: 'r1', configured: true, policy: draft, ...READY })
    store.state = { view, draft }
    const cwd = `/home/demo/${'workspace-'.repeat(12)}project`
    const html = renderToStaticMarkup(createElement(AssistantsBody, { workspace: {
      revision: 'r1', status: 'ready', defaultCwd: '/tmp/work',
      hosts: [{ id: 'dev', kind: 'ssh', name: '开发机', target: 'demo.invalid' }],
      presets: [{ id: 'codex', name: 'Codex', remote: true, installed: false }],
      profiles: [{ id: 'writer', name: 'writer', preset: 'codex', hostId: 'dev', cwd, model: 'demo/model' }],
    } }))
    const location = html.match(/<td\b[^>]*>.*?<\/td>/gs)?.find(cell => cell.includes(cwd))
    expect(location).toContain('SSH · 开发机')
    expect(location).toContain(`${cwd} · demo/model`)
    expect(location).toMatch(/<td\b[^>]*\bwhitespace-normal\b/)
    expect(location).toContain('wrap-anywhere')
    // Radix Select 的选项不落在静态标记里，当前值用同一套分配模型核对。
    expect(agentAssignedRole(draft, 'writer')).toBe('duty')
  })

  it('下拉选项：未分配 + 可分配角色（内置管理员在前、自定义按 id 排序），游客不可分配', () => {
    const draft = policy()
    // writer 正在 duty 上：选项模型直接锁定顺序、文案与禁用状态
    expect(agentAssignmentOptions(draft, 'writer')).toEqual([
      { value: UNASSIGNED_AGENT, disabled: false, label: '未分配' },
      { value: 'admin', disabled: false, label: '管理员' },
      { value: 'duty', disabled: false, label: '值班' },
      { value: 'reviewer', disabled: false, label: '复核' },
    ])
    expect(agentAssignmentOptions(draft, 'writer').some(option => option.value === 'guest')).toBe(false)
  })

  it('已被其他角色绑定的角色禁用并标注占用者；正在该助手上的角色不受影响', () => {
    const draft = policy()
    for (const agent of AGENTS) {
      const options = agentAssignmentOptions(draft, agent.id)
      expect(options).toHaveLength(4)
      const duty = options.find(option => option.value === 'duty')!
      if (agent.id === 'writer') {
        expect(duty).toMatchObject({ disabled: false, label: '值班' })
      } else {
        expect(duty).toMatchObject({ disabled: true, label: '值班（已绑定 writer）' })
      }
    }
  })

  it('分配后可改派或解除，原角色的问答能力随之关闭', () => {
    const saved = policy()
    const assigned = assignAgentToRole(saved, 'reviewer-bot', 'admin')
    expect(assigned.roles.admin).toMatchObject({ agentId: 'reviewer-bot', capabilities: { agent: true } })
    expect(assigned.roles.duty).toBe(saved.roles.duty)
    const moved = assignAgentToRole(assigned, 'reviewer-bot', 'reviewer')
    expect(moved.roles.reviewer).toMatchObject({ agentId: 'reviewer-bot', capabilities: { agent: true } })
    expect(moved.roles.admin?.agentId).toBeUndefined()
    expect(moved.roles.admin?.capabilities.agent).toBe(false)
    const view = normalizeAccessPolicyResp({ policy: assigned, ...READY })
    expect(validatePolicyDraft(moved, view)).toEqual([])
    const unbound = assignAgentToRole(moved, 'reviewer-bot', null)
    expect(unbound.roles.reviewer?.agentId).toBeUndefined()
    expect(unbound.roles.reviewer?.capabilities.agent).toBe(false)
  })

  it('保留已被其他助手占用的角色，并拒绝分配给游客', () => {
    const saved = policy()
    expect(assignAgentToRole(saved, 'audit', 'duty')).toBe(saved)
    expect(assignAgentToRole(saved, 'writer', 'guest')).toBe(saved)
  })
})

describe('登记表状态与未配置提示', () => {
  it('登记文件不存在：说明需登记，表格不可用', () => {
    const html = render(policy(), { agents: [], agentRegistryStatus: 'missing' })
    expect(html).toContain('尚未登记 ACP 助手')
    expect(html).toContain('新增助手')
    expect(html).not.toContain('<select')
  })

  it('登记文件无效：按错误提示，同样没有可分配的助手', () => {
    const html = render(policy(), { agents: [], agentRegistryStatus: 'invalid' })
    expect(html).toContain('ACP 登记配置无效')
    expect(html).toContain('登记表不可用，暂无可分配的助手')
  })

  it('策略未配置时说明角色暂不能使用助手', () => {
    const html = render(policy(), undefined, false)
    expect(html).toContain('角色暂不能使用助手')
    expect(html).toContain('尚未保存权限策略')
  })
})

describe('需要处理的绑定与未绑定角色', () => {
  it('未登记的绑定列出角色、助手与原因，并提供解除入口', () => {
    const html = render(policy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'ghost' }) } }))
    expect(html).toContain('需要处理的绑定')
    expect(html).toContain('ghost')
    expect(html).toContain('未登记')
    expect(html).toContain('解除')
  })

  it('游客误存绑定的行标注内置 · 游客并给出原因；同一助手被两个角色绑定时双方都算重复', () => {
    const html = render(policy({
      roles: {
        ...policy().roles,
        guest: role('游客', { agentId: 'audit' }),
        admin: role('管理员', { agentId: 'audit', capabilities: { agent: true, behaviorPrompt: '' } }),
      },
    }))
    expect(html).toContain('内置 · 游客')
    expect(html).toContain('游客角色不能绑定 ACP 助手')
    expect(html).toContain('同一个 ACP 助手')
  })

  it.each(['missing', 'invalid'] as const)('登记表 %s 时仍可找到存量绑定和解除入口', (agentRegistryStatus) => {
    const html = render(policy(), { agents: [], agentRegistryStatus })
    expect(html).toContain('需要处理的绑定')
    expect(html).toContain('writer')
    expect(html).toContain('解除')
  })

  it('未绑定助手的角色列出名称，全员绑定后给收尾说明', () => {
    const partial = render(policy())
    expect(partial).toContain('未绑定助手的角色')
    expect(partial).toContain('复核')
    expect(partial).toContain('管理员')
    expect(partial).not.toContain('全部角色均已绑定助手')
    const all = render(policy({
      roles: {
        ...policy().roles,
        admin: role('管理员', { agentId: 'audit', capabilities: { agent: true, behaviorPrompt: '' } }),
        reviewer: role('复核', { agentId: 'reviewer-bot', capabilities: { agent: true, behaviorPrompt: '' } }),
      },
    }))
    expect(all).toContain('全部角色均已绑定助手')
  })
})
