import { describe, expect, it } from 'vitest'
import {
  ADMIN_ROLE_ID,
  GUEST_ROLE_ID,
  assignPersonRole,
  blockPerson,
  composeRecipientsLine,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  deleteRole,
  deriveOperatorPush,
  migrationApplyRole,
  newCustomRole,
  normalizeAccessPolicy,
  normalizeAccessPolicyResp,
  removePerson,
  sanitizePolicyForSave,
  selectableRecipients,
  splitInstructionRecipients,
  stableRoleId,
  unblockPerson,
  validatePolicyDraft,
  type AccessPolicy,
  type PolicyOperator,
} from './policyFlow'

/** 访问策略页纯逻辑口径锁定（node 环境，不渲染组件、不依赖 DOM）。 */

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: {},
    blocked: [],
    roles: {
      [GUEST_ROLE_ID]: { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      [ADMIN_ROLE_ID]: { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities, tools: [...DEFAULT_ADMIN_ROLE.capabilities.tools] } },
    },
    adminBindings: {},
    ...patch,
  }
}

const OPERATORS: PolicyOperator[] = [
  { id: 1, username: 'root' },
  { id: 2, username: 'backup' },
]

const CANDIDATES = ['h00914276', 'a00000001', 'z00100001']

describe('normalizeAccessPolicy：容错规范化', () => {
  it('空/脏数据回落安全缺省，内置 guest/admin 必在', () => {
    const p = normalizeAccessPolicy(null)
    expect(p.version).toBe(1)
    expect(p.people).toEqual({})
    expect(p.blocked).toEqual([])
    expect(Object.keys(p.roles).sort()).toEqual(['admin', 'guest'])
    expect(p.roles.admin!.capabilities.tools).toEqual(['read', 'grep', 'find', 'ls', 'glob'])
    expect(p.roles.admin!.capabilities.agent).toBe(true)
    expect(p.roles.admin!.push.immediate).toBe(false)
    expect(p.roles.guest!.capabilities.agent).toBe(false)
  })

  it('保留自定义角色并规范化非法枚举与未知工具；名单去重去空', () => {
    const p = normalizeAccessPolicy({
      version: 1,
      people: { h00914276: 'admin', '': 'admin' },
      blocked: ['x1', 'x1', ' x1 ', ''],
      roles: {
        guest: { name: '游客', push: { scope: 'wrong', recipients: 'not-array' }, capabilities: { tools: ['read', 'bash', 'read'], workspace: 'oops' } },
        admin: { name: '管理员', push: { scope: 'self' }, capabilities: {} },
        reviewer: { name: '复核', push: { scope: 'selected', recipients: ['h00914276', 'h00914276'] }, capabilities: { tools: ['grep'] } },
      },
      adminBindings: { '1': 'h00914276', '9': 123 },
    })
    expect(p.people).toEqual({ h00914276: 'admin' })
    expect(p.blocked).toEqual(['x1'])
    expect(p.roles.guest!.push.scope).toBe('reply_only')
    expect(p.roles.guest!.capabilities.tools).toEqual(['read'])
    expect(p.roles.guest!.capabilities.workspace).toBe('none')
    expect(p.roles.admin!.push.scope).toBe('self')
    expect(p.roles.reviewer!.push.recipients).toEqual(['h00914276'])
    expect(p.adminBindings).toEqual({ '1': 'h00914276' })
  })

  it('normalizeAccessPolicyResp：响应容错，字段缺口回落空/缺省', () => {
    const resp = normalizeAccessPolicyResp({ ok: true, revision: 'r1', candidates: ['A1 ', 'a1'], configured: false })
    expect(resp.revision).toBe('r1')
    expect(resp.candidates).toEqual(['A1']) // 规范化工号去重（大小写不敏感）
    expect(resp.candidates).not.toContain('a1')
    expect(resp.configured).toBe(false)
    expect(resp.invalid).toBe(false)
    expect(resp.operators).toEqual([])
    expect(resp.migration.people).toEqual([])
    expect(resp.policy.roles.guest).toBeDefined()
    const dirty = normalizeAccessPolicyResp({ policy: { roles: { x: 'nope' } }, migration: { people: [{ id: 'u1', sources: ['admins'], suggestedRole: 'admin' }, { id: '', sources: [] }], tasks: [{ id: 't1', label: 'L', reason: 'R' }] } })
    expect(dirty.migration.people).toEqual([{ id: 'u1', sources: ['admins'], suggestedRole: 'admin' }])
    expect(dirty.migration.tasks).toEqual([{ id: 't1', label: 'L', reason: 'R' }])
    expect(dirty.policy.roles.x!.name).toBe('x')
  })
})

describe('stableRoleId：稳定自定义 ID 生成', () => {
  it('ASCII 名转 slug；冲突追加序号；避开保留 ID', () => {
    expect(stableRoleId('Reviewer', [])).toBe('reviewer')
    expect(stableRoleId('Build & Deploy!', [])).toBe('build-deploy')
    expect(stableRoleId('reviewer', ['reviewer'])).toBe('reviewer-2')
    expect(stableRoleId('reviewer', ['reviewer', 'reviewer-2'])).toBe('reviewer-3')
    expect(stableRoleId('guest', [])).toBe('guest-2')
    expect(stableRoleId('team', [])).toBe('team-2')
  })

  it('生成的 ID 符合服务端长度、首字母和保留字限制', () => {
    const name = 'A'.repeat(60)
    const id = stableRoleId(name, [])
    const next = stableRoleId(name, [id])
    expect(id).toMatch(/^[a-z][a-z0-9_-]{0,47}$/)
    expect(next).toMatch(/^[a-z][a-z0-9_-]{0,47}$/)
    expect(next.endsWith('-2')).toBe(true)
    expect(stableRoleId('123 Review', [])).toBe('role-123-review')
    expect(stableRoleId('constructor', [])).toBe('constructor-2')
  })

  it('中文名回落 role 前缀；newCustomRole 默认全关（fail-closed）', () => {
    expect(stableRoleId('复核', [])).toBe('role')
    expect(stableRoleId('复核', ['role'])).toBe('role-2')
    const created = newCustomRole('复核', ['role'])
    expect(created.id).toBe('role-2')
    expect(created.role.push).toEqual({ scope: 'reply_only', recipients: [], immediate: false, scheduled: false })
    expect(created.role.capabilities).toEqual({ agent: false, schedule: false, tools: [], workspace: 'none', behaviorPrompt: '' })
  })
})

describe('validatePolicyDraft：保存前严格校验', () => {
  it('policy.people 即人员白名单（不做候选来源校验）；收件人只认已保存白名单；绑定值须在人员名单', () => {
    const base = policy({
      people: { h00914276: 'admin', ghost: 'guest' },
      roles: {
        ...policy().roles,
        reviewer: { name: '复核', push: { scope: 'selected', recipients: ['z00100001', 'nobody'], immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: ['read'], workspace: 'read', behaviorPrompt: '' } },
      },
      adminBindings: { '1': 'h00914276', '2': 'stranger', '99': 'h00914276', root: 'h00914276' },
    })
    const errors = validatePolicyDraft(base, { candidates: CANDIDATES, operators: OPERATORS })
    expect(errors.some(e => e.includes('人员 ghost'))).toBe(false) // people 即白名单：不在 candidates 也不报错
    expect(errors.some(e => e.includes('nobody 不在已保存的人员白名单'))).toBe(true)
    expect(errors.some(e => e.includes('99 不在现有用户列表'))).toBe(true)
    expect(errors.some(e => e.includes('root 不在现有用户列表'))).toBe(true)
    expect(errors.some(e => e.includes('stranger 不在人员名单'))).toBe(true)
  })

  it('未知角色、缺名、拉黑并存、绑定已拉黑均报错；干净草案无错', () => {
    const errors = validatePolicyDraft(
      policy({ people: { h00914276: 'team', a00000001: 'admin' }, blocked: ['a00000001'], adminBindings: { '1': 'a00000001' }, roles: { ...policy().roles, broken: { name: '', push: { scope: 'reply_only', recipients: [], immediate: false, scheduled: false }, capabilities: { agent: false, schedule: false, tools: [], workspace: 'none', behaviorPrompt: '' } } } }),
      { candidates: CANDIDATES, operators: OPERATORS },
    )
    expect(errors.some(e => e.includes('指向未知角色 team'))).toBe(true)
    expect(errors.some(e => e.includes('broken 缺少名称'))).toBe(true)
    expect(errors.some(e => e.includes('a00000001 已拉黑，不能同时保留角色指派'))).toBe(true)
    expect(errors.some(e => e.includes('root 绑定的 a00000001 已拉黑'))).toBe(true)
    const clean = validatePolicyDraft(policy({ people: { h00914276: 'admin' }, adminBindings: { '1': 'h00914276' } }), { candidates: CANDIDATES, operators: OPERATORS })
    expect(clean).toEqual([])
  })

  it('sanitizePolicyForSave 兜底固定游客零能力（不改名字与推送）', () => {
    const dirty = policy()
    dirty.roles.guest = { name: '游客', push: { scope: 'selected', recipients: ['h00914276'], immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: ['read'], workspace: 'write', behaviorPrompt: 'x' } }
    const clean = sanitizePolicyForSave(dirty)
    expect(clean.roles.guest!.capabilities).toEqual({ agent: false, schedule: false, tools: [], workspace: 'none', behaviorPrompt: '' })
    expect(clean.roles.guest!.push).toEqual(dirty.roles.guest!.push)
    const untouched = policy()
    expect(sanitizePolicyForSave(untouched)).toBe(untouched) // 已干净时原样返回（同一引用）
  })
})

describe('删除/拉黑联动清理与角色删除回游客', () => {
  it('blockPerson 清指派/收件人/绑定并入黑名单；unblock 只移黑名单', () => {
    const base = policy({
      people: { h00914276: 'admin' },
      roles: {
        ...policy().roles,
        reviewer: { name: '复核', push: { scope: 'selected', recipients: ['h00914276', 'a00000001'], immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: ['read'], workspace: 'read', behaviorPrompt: '' } },
      },
      adminBindings: { '1': 'h00914276', '2': 'z00100001' },
    })
    const blocked = blockPerson(base, 'h00914276')
    expect(blocked.blocked).toEqual(['h00914276'])
    expect(blocked.people).toEqual({})
    expect(blocked.roles.reviewer!.push.recipients).toEqual(['a00000001'])
    expect(blocked.adminBindings).toEqual({ '2': 'z00100001' })
    expect(blockPerson(blocked, 'h00914276').blocked).toEqual(['h00914276']) // 幂等
    const unblocked = unblockPerson(blocked, 'h00914276')
    expect(unblocked.blocked).toEqual([])
    expect(unblocked.adminBindings).toEqual({ '2': 'z00100001' }) // 解除拉黑不自动恢复被清掉的绑定
  })

  it('removePerson 连黑名单一起清；拉黑/未知角色下 assignPersonRole 不自动扩大', () => {
    const base = policy({ people: { h00914276: 'admin' }, blocked: ['h00914276'], adminBindings: { '1': 'h00914276' } })
    // 已拉黑的人被显式指派：保持原样（blocked 优先，不扩大）
    expect(assignPersonRole(base, 'h00914276', 'admin')).toBe(base)
    expect(assignPersonRole(base, 'a00000001', 'team')).toBe(base)
    const removed = removePerson(base, 'h00914276')
    expect(removed.blocked).toEqual([])
    expect(removed.adminBindings).toEqual({})
    expect(assignPersonRole(removed, 'a00000001', 'admin').people.a00000001).toBe('admin')
  })

  it('deleteRole：内置不可删；自定义删除后成员回游客', () => {
    const base = policy({
      people: { h00914276: 'reviewer', a00000001: 'reviewer', z00100001: 'admin' },
      roles: { ...policy().roles, reviewer: { name: '复核', push: { scope: 'reply_only', recipients: [], immediate: false, scheduled: false }, capabilities: { agent: true, schedule: true, tools: [], workspace: 'none', behaviorPrompt: '' } } },
    })
    expect(deleteRole(base, GUEST_ROLE_ID)).toBe(base)
    expect(deleteRole(base, ADMIN_ROLE_ID)).toBe(base)
    expect(deleteRole(base, 'nope')).toBe(base)
    const next = deleteRole(base, 'reviewer')
    expect(next.roles.reviewer).toBeUndefined()
    expect(next.people).toEqual({ h00914276: GUEST_ROLE_ID, a00000001: GUEST_ROLE_ID, z00100001: 'admin' })
  })
})

describe('迁移建议落地', () => {
  it('迁移首存一律游客：不采用建议角色，也不自动新建角色', () => {
    expect(migrationApplyRole()).toBe(GUEST_ROLE_ID)
    const base = policy()
    expect(base.roles.team).toBeUndefined() // team 保留不用，迁移也不创建
  })
})

describe('selectableRecipients：收件候选只取已保存白名单并过滤本草稿已拉黑/已删人员', () => {
  it('过滤已拉黑与草稿中已删除的人员；新增未保存人员需保存后才能勾选', () => {
    const p = policy({
      people: { h00914276: 'admin', a00000001: GUEST_ROLE_ID },
      blocked: ['a00000001'],
    })
    // z00100001 在已保存白名单（candidates）但已从本草稿人员名单删除 → 不可选
    expect(selectableRecipients(CANDIDATES, p)).toEqual(['h00914276'])
    const fresh = policy({ people: { h00914276: 'admin', newcomer: 'guest' } })
    // newcomer 是本草稿新增、尚未保存（不在服务端 candidates）→ 不可选
    expect(selectableRecipients(CANDIDATES, fresh)).toEqual(['h00914276'])
  })
})

describe('人员记录保留：选游客不删除记录', () => {
  it('assignPersonRole 选 guest 写显式游客记录；拉黑/未知角色仍不扩大', () => {
    const base = policy({ people: { h00914276: 'admin' } })
    const next = assignPersonRole(base, 'h00914276', GUEST_ROLE_ID)
    expect(next.people.h00914276).toBe(GUEST_ROLE_ID) // 保留记录，不删除
    expect(Object.keys(next.people)).toEqual(['h00914276'])
  })
})

describe('deriveOperatorPush：当前登录账号的推送范围', () => {
  function pushPolicy(scope: 'reply_only' | 'self' | 'selected', immediate: boolean, scheduled: boolean, recipients: string[] = []): AccessPolicy {
    const p = policy({
      people: { h00914276: 'reviewer', a00000001: 'guest', z00100001: 'guest', b00000002: 'guest' },
      adminBindings: { '1': 'h00914276' },
      roles: {
        ...policy().roles,
        reviewer: { name: '复核', push: { scope, recipients, immediate, scheduled }, capabilities: { agent: true, schedule: true, tools: [], workspace: 'none', behaviorPrompt: '' } },
      },
    })
    return p
  }

  it('未绑定/无法识别账号一律禁用', () => {
    const unbound = deriveOperatorPush(policy({ people: { h00914276: 'admin' } }), OPERATORS, 1, CANDIDATES)
    expect(unbound.boundId).toBeNull()
    expect(unbound.immediate).toEqual({ allowed: false, recipients: [], reason: 'unbound' })
    expect(unbound.scheduled.reason).toBe('unbound')
    const unknown = deriveOperatorPush(pushPolicy('selected', true, true), OPERATORS, 99, CANDIDATES)
    expect(unknown.immediate.reason).toBe('no_operator')
  })

  it('immediate/scheduled 关闭或范围仅被动回复时禁用', () => {
    expect(deriveOperatorPush(pushPolicy('selected', false, true), OPERATORS, 1, CANDIDATES).immediate.reason).toBe('immediate_off')
    expect(deriveOperatorPush(pushPolicy('selected', true, false), OPERATORS, 1, CANDIDATES).scheduled.reason).toBe('scheduled_off')
    expect(deriveOperatorPush(pushPolicy('reply_only', true, true), OPERATORS, 1, CANDIDATES).immediate.reason).toBe('reply_only')
  })

  it('self 只发本人；selected 包含本人及明确勾选的有效白名单成员', () => {
    const self = deriveOperatorPush(pushPolicy('self', true, true), OPERATORS, 1, CANDIDATES)
    expect(self.immediate).toEqual({ allowed: true, recipients: ['h00914276'], reason: '' })
    const p = pushPolicy('selected', true, true, ['a00000001', 'A00000001', 'z00100001', 'b00000002', 'gone'])
    p.blocked = ['z00100001']
    const selected = deriveOperatorPush(p, OPERATORS, 1, [...CANDIDATES, 'gone'])
    expect(selected.immediate.recipients).toEqual(['h00914276', 'a00000001'])
    expect(selected.scheduled.recipients).toEqual(['h00914276', 'a00000001'])
    expect(deriveOperatorPush(pushPolicy('selected', true, true), OPERATORS, 1, CANDIDATES).immediate.recipients).toEqual(['h00914276'])
  })

  it('只以稳定 ID 读取绑定，账号改名后有效，工号撤权后禁用', () => {
    const p = pushPolicy('self', true, true)
    const renamed = [{ id: 1, username: 'renamed' }, { id: 2, username: 'root' }]
    expect(deriveOperatorPush(p, renamed, 1, CANDIDATES).immediate.recipients).toEqual(['h00914276'])
    p.adminBindings.root = 'h00914276'
    expect(deriveOperatorPush(p, renamed, 2, CANDIDATES).immediate.reason).toBe('unbound')
    delete p.people.h00914276
    expect(deriveOperatorPush(p, renamed, 1, CANDIDATES).immediate).toEqual({ allowed: false, recipients: [], reason: 'unassigned' })
  })

  it('在册游客保留角色，默认禁用推送', () => {
    const guest = deriveOperatorPush(policy({ people: { z00100001: 'guest' }, adminBindings: { '1': 'z00100001' } }), OPERATORS, 1, CANDIDATES)
    expect(guest.roleId).toBe(GUEST_ROLE_ID)
    expect(guest.immediate.allowed).toBe(false)
    expect(guest.immediate.reason).toBe('immediate_off')
  })
})

describe('推送管控：白名单内的恶意用户 A 不能发给未授权的领导', () => {
  const LEADER = 'leader001'
  const candidates = ['a00000001', 'b00000002', LEADER]
  function maliciousPolicy(recipients: string[] = ['b00000002']): AccessPolicy {
    return policy({
      people: { a00000001: 'member', b00000002: 'guest', [LEADER]: 'guest' },
      adminBindings: { '1': 'a00000001' },
      roles: {
        ...policy().roles,
        member: { name: '普通成员', push: { scope: 'selected', recipients, immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: [], workspace: 'none', behaviorPrompt: '' } },
      },
    })
  }

  it('A 的可选收件人只有本人和被授权的 B；领导即使在白名单也不可选', () => {
    const view = deriveOperatorPush(maliciousPolicy(), OPERATORS, 1, candidates)
    expect(view.boundId).toBe('a00000001')
    expect(view.immediate.allowed).toBe(true)
    expect(view.immediate.recipients).toContain('a00000001')
    expect(view.immediate.recipients).toContain('b00000002')
    expect(view.immediate.recipients).not.toContain(LEADER)
  })

  it('角色的范围为「仅原路回复」时，A 不能主动发给任何人', () => {
    const p = maliciousPolicy()
    p.roles.member!.push = { scope: 'reply_only', recipients: [], immediate: false, scheduled: false }
    const view = deriveOperatorPush(p, OPERATORS, 1, candidates)
    expect(view.immediate.allowed).toBe(false)
    expect(view.immediate.recipients).toEqual([])
  })

  it('领导被移除或拉黑后，即使曾被写入收件范围也会被联动过滤', () => {
    const withLeader = maliciousPolicy([LEADER])
    expect(deriveOperatorPush(withLeader, OPERATORS, 1, candidates).immediate.recipients).toContain(LEADER)
    const removed = removePerson(withLeader, LEADER)
    expect(removed.roles.member!.push.recipients).not.toContain(LEADER)
    expect(selectableRecipients(candidates, removed)).not.toContain(LEADER)
    expect(deriveOperatorPush(removed, OPERATORS, 1, candidates).immediate.recipients).not.toContain(LEADER)
  })
})

describe('定时任务「收件人：」行拆分与合成', () => {
  it('容忍行首空白/列表符/全半角冒号，多行合并去重', () => {
    const src = '汇总昨天的构建结果\n  收件人：h00914276, a00000001\n- 收件人：h00914276；z00100001\n•收件人:a00000001\n正常正文'
    const { body, recipients } = splitInstructionRecipients(src)
    expect(body).toBe('汇总昨天的构建结果\n正常正文')
    expect(recipients).toEqual(['h00914276', 'a00000001', 'z00100001'])
  })

  it('句中收件人不识别；无收件人行原样返回', () => {
    const { body, recipients } = splitInstructionRecipients('把结果发给收件人：h00914276\n正文')
    expect(recipients).toEqual([])
    expect(body).toBe('把结果发给收件人：h00914276\n正文')
  })

  it('composeRecipientsLine 合成独立一行并去重；空返回 null；与拆分可往返', () => {
    expect(composeRecipientsLine([' h00914276 ', 'h00914276', 'a00000001'])).toBe('收件人：h00914276,a00000001')
    expect(composeRecipientsLine([])).toBeNull()
    const line = composeRecipientsLine(['h00914276', 'a00000001'])!
    const { body, recipients } = splitInstructionRecipients(`正文\n${line}`)
    expect(body).toBe('正文')
    expect(recipients).toEqual(['h00914276', 'a00000001'])
  })
})
