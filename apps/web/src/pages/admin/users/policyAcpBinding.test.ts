import { describe, expect, it } from 'vitest'
import {
  ADMIN_ROLE_ID,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  GUEST_ROLE_ID,
  UNASSIGNED_AGENT,
  acpBindingFaults,
  assignPersonRole,
  blockPerson,
  deleteRole,
  normalizeAccessPolicy,
  normalizeAccessPolicyResp,
  removePerson,
  roleAgentOptions,
  sanitizePolicyForSave,
  setRoleAgent,
  unblockPerson,
  validatePolicyDraft,
  withAgentRegistry,
  type AccessPolicy,
  type AccessRole,
  type AgentRegistryView,
  type PolicyAgent,
  type RoleCapabilities,
  type RolePush,
} from './policyFlow'
import { readPolicySnapshot } from './policySnapshot'

/**
 * 角色显式绑定 ACP 助手的纯逻辑口径锁定（node 环境，不渲染组件）：
 * 快照里的登记表、绑定的增删与保留、保存前校验。
 * 契约：AccessRole.agentId 可省略，省略即未绑定；绑定/解除一并维护 capabilities.agent；
 * 服务端只接受已登记且未被复用的助手，并限定在内置管理员与自定义角色上（游客不可绑定）。
 */

const CAPS: RoleCapabilities = { agent: false, behaviorPrompt: '' }
const NO_PUSH: RolePush = { scope: 'reply_only', recipients: [], immediate: false }

function role(name: string, patch: Partial<AccessRole> = {}): AccessRole {
  return { name, push: { ...NO_PUSH }, capabilities: { ...CAPS }, ...patch }
}

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: {},
    blocked: [],
    roles: {
      [GUEST_ROLE_ID]: { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      [ADMIN_ROLE_ID]: { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } },
    },
    adminBindings: {},
    ...patch,
  }
}

/** 绑定了 reviewer-bot 的自定义角色 reviewer。 */
function boundPolicy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return policy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'reviewer-bot' }) }, ...patch })
}

const AGENTS: PolicyAgent[] = [
  { id: 'reviewer-bot', name: '复核助手' },
  { id: 'writer', name: 'writer' },
  { id: 'audit', name: '审计 Agent' },
]

function registry(agents: PolicyAgent[] = AGENTS, agentRegistryStatus: AgentRegistryView['agentRegistryStatus'] = 'ready'): AgentRegistryView {
  return { agents, agentRegistryStatus }
}

const INPUT = { candidates: [], operators: [] }

describe('快照：ACP 登记表', () => {
  it('读取已登记的助手与登记表状态', () => {
    const resp = normalizeAccessPolicyResp({ agents: AGENTS, agentRegistryStatus: 'ready' })
    expect(resp.agents).toEqual(AGENTS)
    expect(resp.agentRegistryStatus).toBe('ready')
    expect(normalizeAccessPolicyResp({ agentRegistryStatus: 'invalid' }).agentRegistryStatus).toBe('invalid')
    expect(normalizeAccessPolicyResp({ agentRegistryStatus: 'missing' }).agentRegistryStatus).toBe('missing')
  })

  it('脏数据容错：非法或重复的 ID 丢弃，名称缺失回落为 ID', () => {
    const resp = normalizeAccessPolicyResp({
      agents: [
        { id: 'ok-agent', name: ' 正常 ' },
        { id: 'ok-agent', name: '重复' },
        { id: 'Bad-ID', name: '大写' },
        { id: '1abc', name: '数字开头' },
        { id: 'a'.repeat(49), name: '超长' },
        { id: 42, name: '类型错误' },
        'nope',
        null,
        { id: 'nameless' },
      ],
    })
    expect(resp.agents).toEqual([{ id: 'ok-agent', name: '正常' }, { id: 'nameless', name: 'nameless' }])
  })

  it('没有登记表信息时按登记文件不存在处理：没有可分配助手', () => {
    const resp = normalizeAccessPolicyResp({})
    expect(resp.agents).toEqual([])
    expect(resp.agentRegistryStatus).toBe('missing')
    expect(normalizeAccessPolicyResp({ agentRegistryStatus: 'broken' }).agentRegistryStatus).toBe('missing')
  })

  it('读取策略快照时带出登记表，且不受重试影响', async () => {
    const snapshot = await readPolicySnapshot(async () => ({
      ok: true,
      revision: 'r1',
      policy: { version: 1, people: {}, blocked: [], roles: {}, adminBindings: {} },
      agents: [{ id: 'reviewer-bot', name: '复核助手' }],
      agentRegistryStatus: 'ready',
    }))
    expect(snapshot.agents).toEqual([{ id: 'reviewer-bot', name: '复核助手' }])
    expect(snapshot.agentRegistryStatus).toBe('ready')
  })

  it('快照不再包含 migration.tasks（后端已删除该字段）', () => {
    const resp = normalizeAccessPolicyResp({ migration: { people: [], blocked: [], groups: { allowed: [], blocked: [] }, tasks: [{ id: 't1', label: '旧任务', reason: 'x' }] } })
    expect(resp.migration).toEqual({ people: [], blocked: [], groups: { allowed: [], blocked: [] } })
  })
})

describe('规范化：agentId 原样保留', () => {
  it('保留绑定（包括登记表里已不存在的助手），没有绑定时不留字段', () => {
    const p = normalizeAccessPolicy({ roles: { reviewer: { name: '复核', agentId: 'ghost', capabilities: {} } } })
    expect(p.roles.reviewer!.agentId).toBe('ghost')
    for (const dirty of [undefined, '', null, 7]) {
      const clean = normalizeAccessPolicy({ roles: { reviewer: { name: '复核', agentId: dirty } } })
      expect(clean.roles.reviewer!.agentId).toBeUndefined()
      expect(Object.hasOwn(clean.roles.reviewer!, 'agentId')).toBe(false)
    }
  })

  it('后端规范化后的旧全量形状（含退休字段）也能容错读取为瘦形', () => {
    const p = normalizeAccessPolicy({
      roles: { reviewer: { name: '复核', agentId: 'reviewer-bot', push: { scope: 'self', recipients: ['a00000001'], immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: ['read'], workspace: 'read', behaviorPrompt: '旧提示' } } },
    })
    expect(p.roles.reviewer).toEqual({ name: '复核', agentId: 'reviewer-bot', push: { scope: 'self', recipients: ['a00000001'], immediate: true }, capabilities: { agent: true, behaviorPrompt: '旧提示' } })
  })
})

describe('setRoleAgent：显式分配、改绑与解除', () => {
  it('绑定时一并置 agent=true，名称、行为提示与推送原样保留', () => {
    const base = policy({
      people: { h00914276: 'reviewer' },
      roles: { ...policy().roles, reviewer: role('复核', { push: { scope: 'self', recipients: [], immediate: true }, capabilities: { agent: false, behaviorPrompt: '保持简洁' } }) },
    })
    const next = setRoleAgent(base, 'reviewer', 'reviewer-bot')
    expect(next.roles.reviewer).toEqual({ ...base.roles.reviewer!, agentId: 'reviewer-bot', capabilities: { agent: true, behaviorPrompt: '保持简洁' } })
    expect(next.people).toBe(base.people)
    expect(next.roles.admin).toBe(base.roles.admin)
    expect(base.roles.reviewer!.agentId).toBeUndefined() // 不改原草稿
  })

  it('解除绑定时移除 agentId 字段本身并置 agent=false；改绑直接替换', () => {
    const bound = boundPolicy({ roles: { ...boundPolicy().roles, reviewer: role('复核', { agentId: 'reviewer-bot', capabilities: { agent: true, behaviorPrompt: '' } }) } })
    const unbound = setRoleAgent(bound, 'reviewer', null)
    expect(unbound.roles.reviewer).toEqual(role('复核'))
    expect(Object.hasOwn(unbound.roles.reviewer!, 'agentId')).toBe(false)
    expect(unbound.roles.reviewer!.capabilities.agent).toBe(false)
    expect(JSON.stringify(unbound)).not.toContain('agentId')
    expect(setRoleAgent(bound, 'reviewer', 'writer').roles.reviewer!.agentId).toBe('writer')
    expect(setRoleAgent(bound, 'reviewer', 'writer').roles.reviewer!.capabilities.agent).toBe(true)
  })

  it('没有变化或角色不存在时原样返回同一份草稿', () => {
    const bound = boundPolicy({ roles: { ...boundPolicy().roles, reviewer: role('复核', { agentId: 'reviewer-bot', capabilities: { agent: true, behaviorPrompt: '' } }) } })
    const unbound = policy({ roles: { ...policy().roles, reviewer: role('复核') } })
    expect(setRoleAgent(bound, 'reviewer', 'reviewer-bot')).toBe(bound)
    expect(setRoleAgent(unbound, 'reviewer', null)).toBe(unbound)
    expect(setRoleAgent(bound, 'reviewer', null)).not.toBe(bound)
    expect(setRoleAgent(bound, 'nope', null)).toBe(bound)
    expect(setRoleAgent(bound, 'nope', 'writer')).toBe(bound)
  })
})

describe('绑定在各类策略编辑后保持不变', () => {
  const base = boundPolicy({
    people: { h00914276: 'reviewer', a00000001: 'admin', z00100001: 'reviewer' },
    blocked: [],
    adminBindings: { '1': 'h00914276' },
  })
  const keep = (next: AccessPolicy) => expect(next.roles.reviewer!.agentId).toBe('reviewer-bot')

  it('人员的新增、移除、拉黑与解除拉黑不会改动角色绑定', () => {
    keep(removePerson(base, 'z00100001'))
    keep(blockPerson(base, 'h00914276'))
    keep(unblockPerson(blockPerson(base, 'h00914276'), 'h00914276'))
    keep(assignPersonRole(base, 'b00000002', 'reviewer'))
  })

  it('删除其他角色、保存前兜底、读写往返都不会改动角色绑定', () => {
    keep(deleteRole({ ...base, roles: { ...base.roles, other: role('其他') } }, 'other'))
    keep(sanitizePolicyForSave(base))
    keep(normalizeAccessPolicy(JSON.parse(JSON.stringify(base)) as unknown))
    expect(normalizeAccessPolicyResp({ policy: base }).policy.roles.reviewer!.agentId).toBe('reviewer-bot')
  })

  it('编辑行为提示、推送或名称（编辑器的展开式修改）后绑定仍在', () => {
    const current = base.roles.reviewer!
    keep({ ...base, roles: { ...base.roles, reviewer: { ...current, capabilities: { ...current.capabilities, behaviorPrompt: '新提示' } } } })
    keep({ ...base, roles: { ...base.roles, reviewer: { ...current, push: { ...current.push, scope: 'selected', recipients: ['a00000001'] } } } })
    keep({ ...base, roles: { ...base.roles, reviewer: { ...current, name: '新名称' } } })
  })
})

describe('validatePolicyDraft：保存前校验助手绑定', () => {
  const input = (registryView?: AgentRegistryView) => ({ ...INPUT, ...registryView })

  it('有效绑定不报错：内置管理员与自定义角色都可绑定，行为提示与主动推送照常保留', () => {
    const valid = boundPolicy({
      roles: {
        ...boundPolicy().roles,
        admin: role('管理员', { agentId: 'audit', capabilities: { agent: true, behaviorPrompt: '' } }),
        reviewer: role('复核', { agentId: 'reviewer-bot', capabilities: { ...CAPS, agent: true, behaviorPrompt: '保持简洁' }, push: { scope: 'selected', recipients: ['h00914276'], immediate: true } }),
      },
      people: { h00914276: 'reviewer' },
    })
    expect(validatePolicyDraft(valid, { ...INPUT, candidates: ['h00914276'], ...registry() })).toEqual([])
    expect(validatePolicyDraft(policy({ roles: { ...policy().roles, reviewer: role('复核') } }), input(registry()))).toEqual([])
  })

  it('ID 语法、未登记、登记表不可用分别给出与服务端一致的说明', () => {
    const syntax = validatePolicyDraft(boundPolicy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'Bad-ID' }) } }), input(registry()))
    expect(syntax).toEqual(['角色 reviewer 绑定的 ACP 助手 ID「Bad-ID」无效：须以小写字母开头，仅含小写字母、数字、下划线或连字符，最长 48 位'])
    expect(validatePolicyDraft(boundPolicy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'ghost' }) } }), input(registry())))
      .toContain('角色 reviewer 绑定了未登记的 ACP 助手 ghost')
    // 登记表不可用时服务端无从核对，即使条目还在也算不可校验。
    expect(validatePolicyDraft(boundPolicy(), input(registry(AGENTS, 'invalid')))).toEqual(['ACP 登记配置无效，无法校验角色 reviewer 的绑定'])
    expect(validatePolicyDraft(boundPolicy(), input(registry([], 'missing')))).toContain('角色 reviewer 绑定了未登记的 ACP 助手 reviewer-bot')
  })

  it.each(['missing', 'invalid'] as const)('登记表 %s 时仍可撤权或解绑，只拒绝未能核验的新绑定', (status) => {
    const unbound = policy({
      people: { a00000001: 'reviewer' },
      roles: { ...policy().roles, reviewer: role('复核') },
    })
    const saved = setRoleAgent(unbound, 'reviewer', 'reviewer-bot')
    const view = { ...INPUT, ...registry([], status), policy: saved }
    expect(validatePolicyDraft(blockPerson(saved, 'a00000001'), view)).toEqual([])
    expect(validatePolicyDraft(setRoleAgent(saved, 'reviewer', null), view)).toEqual([])
    expect(validatePolicyDraft(setRoleAgent(saved, 'reviewer', 'writer'), view)).toHaveLength(1)
  })

  it('同一个助手被多个角色绑定时，每个角色都指出与谁冲突', () => {
    const reused = boundPolicy({ roles: { ...boundPolicy().roles, duty: role('值班', { agentId: 'reviewer-bot' }) } })
    expect(validatePolicyDraft(reused, input(registry()))).toEqual([
      '角色 reviewer 与角色 duty 绑定了同一个 ACP 助手 reviewer-bot',
      '角色 duty 与角色 reviewer 绑定了同一个 ACP 助手 reviewer-bot',
    ])
  })

  it('游客不能绑定；内置管理员可以', () => {
    const guest = policy({ roles: { ...policy().roles, guest: role('游客', { agentId: 'writer' }) } })
    expect(validatePolicyDraft(guest, input(registry()))).toEqual(['游客角色不能绑定 ACP 助手'])
    const adminBound = policy({ roles: { ...policy().roles, admin: role('管理员', { agentId: 'audit' }) } })
    expect(validatePolicyDraft(adminBound, input(registry()))).toEqual([])
  })

  it('调用方未提供登记表时不核对登记，其余绑定规则照常', () => {
    expect(validatePolicyDraft(boundPolicy({ roles: { ...policy().roles, reviewer: role('复核', { agentId: 'ghost' }) } }), INPUT)).toEqual([])
    expect(validatePolicyDraft(policy({ roles: { ...policy().roles, guest: role('游客', { agentId: 'writer' }) } }), INPUT))
      .toEqual(['游客角色不能绑定 ACP 助手'])
  })

  it('绑定问题与其他草稿问题一并列出；未绑定的角色不受影响', () => {
    const draft = boundPolicy({
      people: { a00000001: 'ghost-role' },
      roles: { ...boundPolicy().roles, plain: role('普通') },
    })
    expect(validatePolicyDraft(draft, input(registry(AGENTS, 'invalid')))).toEqual([
      '人员 a00000001 指向未知角色 ghost-role',
      'ACP 登记配置无效，无法校验角色 reviewer 的绑定',
    ])
  })
})

describe('acpBindingFaults：助手页的绑定问题清单', () => {
  it('游客误存绑定时给出 guest 问题，管理员与自定义角色无此问题', () => {
    expect(acpBindingFaults(policy({ roles: { ...policy().roles, guest: role('游客', { agentId: 'writer' }) } }), registry(), GUEST_ROLE_ID).map(fault => fault.kind)).toEqual(['guest'])
    expect(acpBindingFaults(policy({ roles: { ...policy().roles, admin: role('管理员', { agentId: 'audit' }) } }), registry(), ADMIN_ROLE_ID)).toEqual([])
  })
})

describe('withAgentRegistry：只替换登记表', () => {
  it('已保存策略、版本、候选人与后台账号保持原样', () => {
    const view = normalizeAccessPolicyResp({ revision: 'r9', candidates: ['h00914276'], configured: true, operators: [{ id: 1, username: 'root' }], agents: AGENTS, agentRegistryStatus: 'ready' })
    const next = withAgentRegistry(view, registry([], 'invalid'))
    expect(next.agents).toEqual([])
    expect(next.agentRegistryStatus).toBe('invalid')
    const { agents: _agents, agentRegistryStatus: _status, ...rest } = next
    const { agents: agentsBefore, agentRegistryStatus: statusBefore, ...before } = view
    expect(rest).toEqual(before)
    expect(agentsBefore).toEqual(AGENTS)
    expect(statusBefore).toBe('ready')
    expect(view).toMatchObject({ revision: 'r9', candidates: ['h00914276'] })
  })
})

describe('roleAgentOptions：角色配置里的绑定下拉', () => {
  it('未绑定 + 已登记助手按登记顺序；已被其他角色绑定的助手禁用并注明占用角色', () => {
    const draft = policy({
      roles: {
        ...policy().roles,
        reviewer: role('复核'),
        duty: role('值班', { agentId: 'writer', capabilities: { agent: true, behaviorPrompt: '' } }),
      },
    })
    expect(roleAgentOptions(draft, registry(), 'reviewer')).toEqual([
      { value: UNASSIGNED_AGENT, label: '未绑定', disabled: false },
      { value: 'reviewer-bot', label: '复核助手', disabled: false },
      { value: 'writer', label: 'writer（已绑定 值班）', disabled: true },
      { value: 'audit', label: '审计 Agent', disabled: false },
    ])
  })

  it('自己绑定的助手不算被占用；未登记的当前绑定保留为选项并标注，便于就地核对', () => {
    const bound = boundPolicy()
    expect(roleAgentOptions(bound, registry(), 'reviewer').find(option => option.value === 'reviewer-bot'))
      .toMatchObject({ label: '复核助手', disabled: false })
    const ghost = boundPolicy({ roles: { ...boundPolicy().roles, reviewer: role('复核', { agentId: 'ghost' }) } })
    expect(roleAgentOptions(ghost, registry(), 'reviewer')).toEqual([
      { value: UNASSIGNED_AGENT, label: '未绑定', disabled: false },
      { value: 'ghost', label: 'ghost（未登记）', disabled: false },
      { value: 'reviewer-bot', label: '复核助手', disabled: false },
      { value: 'writer', label: 'writer', disabled: false },
      { value: 'audit', label: '审计 Agent', disabled: false },
    ])
  })

  it('登记表缺失或无效时没有可选助手，只剩未绑定（与未登记的当前绑定）', () => {
    expect(roleAgentOptions(policy(), registry([], 'missing'), ADMIN_ROLE_ID))
      .toEqual([{ value: UNASSIGNED_AGENT, label: '未绑定', disabled: false }])
    expect(roleAgentOptions(policy(), registry([], 'invalid'), ADMIN_ROLE_ID))
      .toEqual([{ value: UNASSIGNED_AGENT, label: '未绑定', disabled: false }])
  })

  it('同一助手被两个角色占用时，第三方视角注明首个占用角色（保存前校验另行拒绝）', () => {
    const reused = boundPolicy({ roles: { ...boundPolicy().roles, duty: role('值班', { agentId: 'reviewer-bot' }) } })
    expect(roleAgentOptions(reused, registry(), ADMIN_ROLE_ID).find(option => option.value === 'reviewer-bot'))
      .toMatchObject({ disabled: true, label: '复核助手（已绑定 复核）' })
    expect(validatePolicyDraft(reused, { ...INPUT, ...registry() })).toHaveLength(2)
  })
})
