import { describe, expect, it } from 'vitest'
import {
  addToBlocklist,
  addToWhitelist,
  employeeIndex,
  filterPersonRows,
  memberCandidates,
  memberDirectoryHint,
  normalizePersonId,
  pendingMemberCount,
  personAccounts,
  personDependencies,
  personKey,
  personRows,
  roleMembers,
} from './peopleDirectory'
import {
  ADMIN_ROLE_ID,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_GUEST_ROLE,
  GUEST_ROLE_ID,
  type AccessPolicy,
  type PolicyOperator,
} from './policyFlow'

/**
 * 人员名单纯逻辑口径锁定（node 环境，不渲染组件、不依赖 DOM）：
 * 群聊与私聊共用一份工号名单，黑名单优先；姓名 / 部门只作展示，任何加人动作都不把目录信息写回策略。
 */

// 合成工号（不是真实账号）：ID 另有大小写、首尾空白、截断 / 延长等变体。
const ID = 't00990001'
const OTHER = 't00100001'
const THIRD = 'wx123456'

function policy(patch: Partial<AccessPolicy> = {}): AccessPolicy {
  return {
    version: 1,
    people: {},
    blocked: [],
    roles: {
      [GUEST_ROLE_ID]: { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } },
      [ADMIN_ROLE_ID]: { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } },
      reviewer: { name: '复核员', push: { scope: 'reply_only', recipients: [], immediate: false }, capabilities: { agent: true, behaviorPrompt: '' } },
    },
    adminBindings: {},
    ...patch,
  }
}

const OPERATORS: PolicyOperator[] = [{ id: 1, username: 'root' }, { id: 2, username: 'ops' }]
const employee = (account: string, name: string, department = '') => ({ account, name, employeeNo: '', department })

describe('normalizePersonId：与服务端一致的工号语法', () => {
  it('归一成小写并接受全部工号形态', () => {
    expect(normalizePersonId(' T00990001 ')).toBe(ID)
    expect(normalizePersonId('T00100001')).toBe(OTHER)
    expect(normalizePersonId('EW31234567')).toBe('ew31234567')
    expect(normalizePersonId('61234567')).toBe('61234567')
    expect(normalizePersonId('WX123456')).toBe(THIRD)
  })

  it('不合法的输入返回 null（不猜测、不截断）', () => {
    for (const bad of ['', '  ', 'n001', 't0099000', 't009900011', 't0099000a', '张三', 't00990001,x']) {
      expect(normalizePersonId(bad), bad).toBeNull()
    }
  })
})

describe('personRows / personAccounts：一张表的行', () => {
  it('白名单在前、黑名单在后；待保存按已保存快照判定', () => {
    const draft = policy({ people: { [ID]: GUEST_ROLE_ID, [OTHER]: ADMIN_ROLE_ID }, blocked: [THIRD] })
    const saved = policy({ people: { [ID]: GUEST_ROLE_ID }, blocked: [] })
    expect(personRows(draft, saved)).toEqual([
      { id: ID, status: 'whitelisted', unsaved: false },
      { id: OTHER, status: 'whitelisted', unsaved: true },
      { id: THIRD, status: 'blocked', unsaved: true },
    ])
    expect(personAccounts(draft)).toEqual([ID, OTHER, THIRD])
  })

  it('同一工号同时出现在两份名单属脏数据：只出一行，按黑名单展示（运行时黑名单优先）', () => {
    const rows = personRows(policy({ people: { [ID]: GUEST_ROLE_ID }, blocked: [ID] }))
    expect(rows).toEqual([{ id: ID, status: 'blocked', unsaved: false }])
  })

  it('空策略没有行；不传快照时全部视为已保存', () => {
    expect(personRows(policy())).toEqual([])
    expect(personRows(policy({ blocked: [THIRD] }))).toEqual([{ id: THIRD, status: 'blocked', unsaved: false }])
  })
})

describe('filterPersonRows：表内搜索与状态筛选', () => {
  const draft = policy({ people: { [ID]: GUEST_ROLE_ID, [OTHER]: GUEST_ROLE_ID }, blocked: [THIRD] })
  const rows = personRows(draft)
  const directory = employeeIndex([employee(ID, '张三', '网络运维部'), employee(THIRD, '李四', '财经')])

  it('空搜索词返回全部；状态筛选只留对应名单', () => {
    expect(filterPersonRows(rows, { filter: 'all', text: '' }, directory)).toHaveLength(3)
    expect(filterPersonRows(rows, { filter: 'blocked', text: '' }, directory).map(row => row.id)).toEqual([THIRD])
    expect(filterPersonRows(rows, { filter: 'whitelisted', text: '' }, directory)).toHaveLength(2)
  })

  it('工号始终可搜（目录不可用也可用）', () => {
    expect(filterPersonRows(rows, { filter: 'all', text: 'T001' }, new Map()).map(row => row.id)).toEqual([OTHER])
    expect(filterPersonRows(rows, { filter: 'all', text: 'wx123456' }, new Map()).map(row => row.id)).toEqual([THIRD])
  })

  it('解析到姓名后，姓名 / 部门也可搜（大小写不敏感）', () => {
    expect(filterPersonRows(rows, { filter: 'all', text: '张三' }, directory).map(row => row.id)).toEqual([ID])
    expect(filterPersonRows(rows, { filter: 'all', text: '财经' }, directory).map(row => row.id)).toEqual([THIRD])
    // 未解析到目录信息的人不会因为搜索词而误命中
    expect(filterPersonRows(rows, { filter: 'all', text: '王五' }, directory)).toEqual([])
  })

  it('状态筛选与搜索同时生效', () => {
    expect(filterPersonRows(rows, { filter: 'blocked', text: '张三' }, directory)).toEqual([])
    expect(filterPersonRows(rows, { filter: 'whitelisted', text: '网络' }, directory).map(row => row.id)).toEqual([ID])
  })
})

describe('employeeIndex：目录信息按工号索引', () => {
  it('没有合法 WeLink 账号的目录项丢弃；重复账号取第一条', () => {
    const index = employeeIndex([employee(ID, '张三'), employee('not-an-id', '无账号'), employee('T00990001', '重复项')])
    expect([...index.keys()]).toEqual([ID])
    expect(index.get(ID)?.name).toBe('张三')
  })
})

describe('addToWhitelist：加入白名单', () => {
  it('新人员默认游客并标记为有变化；目录信息不写回策略', () => {
    const result = addToWhitelist(policy(), ` ${ID.toUpperCase()} `)
    expect(result).toEqual({ policy: policy({ people: { [ID]: GUEST_ROLE_ID } }), id: ID, changed: true })
  })

  it('已在白名单：原样返回（保留原角色），不算有变化', () => {
    const base = policy({ people: { [ID]: ADMIN_ROLE_ID } })
    expect(addToWhitelist(base, ID)).toEqual({ policy: base, id: ID, changed: false })
  })

  it('在黑名单：先解除再加入（游客）', () => {
    const result = addToWhitelist(policy({ blocked: [ID] }), ID)
    expect(result!.policy.blocked).toEqual([])
    expect(result!.policy.people).toEqual({ [ID]: GUEST_ROLE_ID })
    expect(result!.changed).toBe(true)
  })

  it('已在白名单且键的写法不是小写：不产生第二个键', () => {
    const base = policy({ people: { [ID.toUpperCase()]: ADMIN_ROLE_ID } })
    const result = addToWhitelist(base, ID)
    expect(result!.changed).toBe(false)
    expect(Object.keys(result!.policy.people)).toEqual([ID.toUpperCase()])
  })

  it('不合法的工号返回 null', () => {
    expect(addToWhitelist(policy(), 'n001')).toBeNull()
  })
})

describe('addToBlocklist：加入黑名单', () => {
  it('清掉角色、收件人引用与后台绑定后加入黑名单（保存校验要求）', () => {
    const base = policy({
      people: { [ID]: ADMIN_ROLE_ID, [OTHER]: GUEST_ROLE_ID },
      roles: {
        ...policy().roles,
        reviewer: { name: '复核员', push: { scope: 'selected', recipients: [ID], immediate: true }, capabilities: { agent: true, behaviorPrompt: '' } },
      },
      adminBindings: { '1': ID, '2': OTHER },
    })
    const result = addToBlocklist(base, ID)!
    expect(result.id).toBe(ID)
    expect(result.changed).toBe(true)
    expect(result.policy.blocked).toEqual([ID])
    expect(result.policy.people).toEqual({ [OTHER]: GUEST_ROLE_ID })
    expect(result.policy.roles.reviewer!.push.recipients).toEqual([])
    expect(result.policy.adminBindings).toEqual({ '2': OTHER })
  })

  it('连续编辑时按归一后的工号拉黑，保留之前添加的其他人，移回时只恢复游客身份', () => {
    const saved = policy({ people: { [ID.toUpperCase()]: ADMIN_ROLE_ID }, adminBindings: { '1': ID } })
    const white = addToWhitelist(saved, OTHER)!.policy
    const both = addToBlocklist(white, THIRD)!.policy
    const blocked = addToBlocklist(both, ID)!.policy
    expect(blocked.people).toEqual({ [OTHER]: GUEST_ROLE_ID })
    expect(blocked.blocked).toEqual([THIRD, ID])
    expect(blocked.adminBindings).toEqual({})
    const restored = addToWhitelist(blocked, ID)!.policy
    expect(restored.people).toEqual({ [OTHER]: GUEST_ROLE_ID, [ID]: GUEST_ROLE_ID })
    expect(restored.blocked).toEqual([THIRD])
    expect(restored.adminBindings).toEqual({})
    expect(saved.adminBindings).toEqual({ '1': ID })
  })

  it('已在黑名单且无关联：不算有变化', () => {
    const result = addToBlocklist(policy({ blocked: [THIRD] }), THIRD)
    expect(result!.changed).toBe(false)
    expect(result!.policy.blocked).toEqual([THIRD])
  })

  it('不合法的工号返回 null', () => {
    expect(addToBlocklist(policy(), '')).toBeNull()
  })
})

describe('personDependencies：拉黑 / 移除前要提示的关联授权', () => {
  it('普通游客没有关联', () => {
    expect(personDependencies(policy({ people: { [ID]: GUEST_ROLE_ID } }), OPERATORS, ID)).toEqual([])
  })

  it('列出非游客角色、推送收件人与后台绑定（绑定带后台账号名）', () => {
    const base = policy({
      people: { [ID]: 'reviewer' },
      roles: {
        ...policy().roles,
        reviewer: { name: '复核员', push: { scope: 'selected', recipients: [ID], immediate: true }, capabilities: { agent: true, behaviorPrompt: '' } },
      },
      adminBindings: { '1': ID, '9': ID },
    })
    expect(personDependencies(base, OPERATORS, ID)).toEqual([
      '角色「复核员」',
      '角色「复核员」的推送收件人',
      '后台账号 root 的工号绑定',
      '后台账号 9 的工号绑定',
    ])
  })
})

describe('roleMembers / memberCandidates / pendingMemberCount：角色成员区', () => {
  const NEWCOMER = '61234567'
  const draft = policy({
    people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID, [THIRD]: ADMIN_ROLE_ID },
    blocked: ['ew31234567'],
  })
  const saved = [ID, OTHER, THIRD]

  it('成员取白名单里归属该角色的人；候选是已保存白名单里未拉黑且不在本角色的人', () => {
    expect(roleMembers(draft, 'reviewer')).toEqual([ID])
    expect(memberCandidates(draft, 'reviewer', saved)).toEqual([OTHER, THIRD])
    // 游客的成员是所有游客；候选即其它角色的人
    expect(roleMembers(draft, GUEST_ROLE_ID)).toEqual([OTHER])
    expect(memberCandidates(draft, GUEST_ROLE_ID, saved)).toEqual([ID, THIRD])
    expect(pendingMemberCount(draft, 'reviewer', saved)).toBe(0)
  })

  it('刚加入草稿、尚未保存的人不能分配角色：服务端首存一律落游客，保存后才进入候选', () => {
    const unsaved = addToWhitelist(policy(), NEWCOMER)!.policy
    expect(memberCandidates(unsaved, ADMIN_ROLE_ID, [])).toEqual([])
    expect(pendingMemberCount(unsaved, ADMIN_ROLE_ID, [])).toBe(1)
    // 保存后进入已保存白名单，才可加入
    expect(memberCandidates(unsaved, ADMIN_ROLE_ID, [NEWCOMER])).toEqual([NEWCOMER])
    expect(pendingMemberCount(unsaved, ADMIN_ROLE_ID, [NEWCOMER])).toBe(0)
  })

  it('未保存的人不计入候选、只计入待保存人数；已保存的人照常可加入', () => {
    const mixed = policy({ people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID, [NEWCOMER]: GUEST_ROLE_ID } })
    expect(memberCandidates(mixed, 'reviewer', [ID, OTHER])).toEqual([OTHER])
    expect(pendingMemberCount(mixed, 'reviewer', [ID, OTHER])).toBe(1)
  })

  it('已保存名单按大小写不敏感匹配；草稿里已拉黑或已移除的人不出现', () => {
    expect(memberCandidates(policy({ people: { [OTHER]: GUEST_ROLE_ID } }), 'reviewer', [OTHER.toUpperCase()])).toEqual([OTHER])
    const blockedInDraft = policy({ people: { [ID]: 'reviewer', [OTHER]: GUEST_ROLE_ID }, blocked: [THIRD] })
    expect(memberCandidates(blockedInDraft, 'reviewer', saved)).toEqual([OTHER])
    expect(pendingMemberCount(blockedInDraft, 'reviewer', saved)).toBe(0)
    // 已保存的人在草稿里被移除：候选和待保存人数里都不再有
    const removed = policy({ people: { [ID]: 'reviewer' } })
    expect(memberCandidates(removed, 'reviewer', saved)).toEqual([])
    expect(pendingMemberCount(removed, 'reviewer', saved)).toBe(0)
  })

  it('键的写法保持策略原样，便于指派回游客时原位替换', () => {
    const mixed = policy({ people: { [ID.toUpperCase()]: 'reviewer' } })
    expect(roleMembers(mixed, 'reviewer')).toEqual([ID.toUpperCase()])
  })
})

describe('personKey：按归一化工号找原始键', () => {
  it('大小写不敏感；不在白名单返回 undefined', () => {
    const base = policy({ people: { [ID.toUpperCase()]: GUEST_ROLE_ID } })
    expect(personKey(base, ID)).toBe(ID.toUpperCase())
    expect(personKey(base, OTHER)).toBeUndefined()
  })
})

describe('memberDirectoryHint：成员区姓名解析的降级提示', () => {
  const ids = [ID, OTHER]
  const readyWith = (...employees: ReturnType<typeof employee>[]) => ({ status: 'ready' as const, people: new Map(employees.map(item => [item.account, item] as const)) })

  it('目录不可用：说明回落为只显示工号、不影响分配，并保留人工重试', () => {
    expect(memberDirectoryHint({ status: 'unavailable' }, ids)).toEqual({
      text: '员工目录暂不可用，成员暂只显示工号，不影响分配角色',
      retry: true,
    })
  })

  it('旧实例未接入该接口：只显示工号，不提供重试', () => {
    expect(memberDirectoryHint({ status: 'unsupported' }, ids)).toEqual({ text: '当前实例未接入员工目录，成员只显示工号', retry: false })
  })

  it('解析中提示进度；还没开始解析时不提示', () => {
    expect(memberDirectoryHint({ status: 'loading' }, ids)).toEqual({ text: '正在解析姓名…', retry: false })
    expect(memberDirectoryHint({ status: 'idle' }, ids)).toBeNull()
  })

  it('全部解析到时不提示；有人没查到时给出人数（按归一工号去重）', () => {
    expect(memberDirectoryHint(readyWith(employee(ID, '张三'), employee(OTHER, '李四')), ids)).toBeNull()
    expect(memberDirectoryHint(readyWith(employee(ID, '张三')), ids)).toEqual({ text: '姓名与部门来自在线员工目录，1 人未查到，只显示工号', retry: false })
    // 同一人的大小写写法只算一个；重复传入的工号也不重复计数
    expect(memberDirectoryHint(readyWith(employee(ID, '张三')), [ID, ID.toUpperCase(), OTHER, OTHER])?.text).toContain('1 人未查到')
    expect(memberDirectoryHint(readyWith(), ids)?.text).toContain('2 人未查到')
    expect(memberDirectoryHint(readyWith(), [])).toBeNull()
    // 目录状态就绪但没有解析结果对象：按无从判断处理，不提示
    expect(memberDirectoryHint({ status: 'ready' }, ids)).toBeNull()
  })
})
