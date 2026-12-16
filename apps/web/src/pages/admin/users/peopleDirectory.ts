/**
 * 消息路由页「人员名单」的纯逻辑：工号语法、名单行、筛选、目录索引、加人 / 拉黑前的联动提示，
 * 以及角色成员区的候选过滤与姓名解析降级提示。
 *
 * 口径：群聊与私聊共用这一份工号名单——黑名单静默拒收，白名单可对话，名单外只收固定提示；
 * 黑名单优先于白名单。姓名 / 部门只在展示时按工号在线解析，绝不写回策略。
 * 不依赖 React / DOM / fetch，单测在 node 环境直接覆盖。
 */
import {
  GUEST_ROLE_ID,
  assignPersonRole,
  blockPerson,
  normId,
  unblockPerson,
  type AccessPolicy,
  type PolicyOperator,
} from './policyFlow'
import type { PushEmployee } from '../push/pushApi'

/** 与服务端 normalizePersonId 一致的 WeLink 工号语法（归一小写后校验）。 */
export const PERSON_ID = /^(?:[a-z]00\d{6}|ew3\d{7}|6\d{7}|wx\d{6})$/

/** 合法工号归一成小写；不合法返回 null。 */
export function normalizePersonId(value: string): string | null {
  const id = normId(value)
  return PERSON_ID.test(id) ? id : null
}

export type PersonStatus = 'whitelisted' | 'blocked'

export interface PersonRow {
  /** 归一后的小写工号，作行键与目录索引键。 */
  id: string
  status: PersonStatus
  /** 只在草稿里、尚未保存。 */
  unsaved: boolean
}

/** 白名单在前、黑名单在后。同一工号同时出现在两份名单属脏数据（保存校验会拦），按黑名单展示。 */
export function personRows(policy: AccessPolicy, saved?: AccessPolicy | null): PersonRow[] {
  const base = saved ?? policy
  const savedWhite = new Set(Object.keys(base.people).map(normId))
  const savedBlocked = new Set(base.blocked.map(normId))
  const rows = new Map<string, PersonRow>()
  for (const raw of Object.keys(policy.people)) {
    const id = normId(raw)
    if (!rows.has(id)) rows.set(id, { id, status: 'whitelisted', unsaved: !savedWhite.has(id) })
  }
  for (const raw of policy.blocked) {
    const id = normId(raw)
    rows.set(id, { id, status: 'blocked', unsaved: !savedBlocked.has(id) })
  }
  return [...rows.values()]
}

export type PersonFilter = 'all' | PersonStatus
export interface PersonQuery { filter: PersonFilter; text: string }
export type PersonDirectory = ReadonlyMap<string, PushEmployee>

/** 工号（小写）→ 目录信息；没有 WeLink 账号的目录项无法对应名单，丢弃。 */
export function employeeIndex(employees: readonly PushEmployee[]): Map<string, PushEmployee> {
  const index = new Map<string, PushEmployee>()
  for (const employee of employees) {
    const id = normalizePersonId(employee.account)
    if (id && !index.has(id)) index.set(id, employee)
  }
  return index
}

/** 表内搜索：工号始终可搜；目录解析到姓名后，姓名 / 员工号 / 部门也可搜（大小写不敏感）。 */
export function filterPersonRows(rows: readonly PersonRow[], query: PersonQuery, directory: PersonDirectory): PersonRow[] {
  const text = normId(query.text)
  return rows.filter(row => {
    if (query.filter !== 'all' && row.status !== query.filter) return false
    if (!text || row.id.includes(text)) return true
    const employee = directory.get(row.id)
    return Boolean(employee && [employee.name, employee.employeeNo, employee.department].some(value => normId(value).includes(text)))
  })
}

/** 当前名单里的全部工号（白名单 ∪ 黑名单，已归一），用于批量解析姓名 / 部门。 */
export function personAccounts(policy: AccessPolicy): string[] {
  return personRows(policy).map(row => row.id)
}

export interface PersonChange { policy: AccessPolicy; id: string; changed: boolean }

/** 该工号在 policy.people 里的原始键（写法可能不是小写）；不在白名单返回 undefined。 */
export function personKey(policy: AccessPolicy, id: string): string | undefined {
  return Object.keys(policy.people).find(key => normId(key) === normId(id))
}

/** 加入白名单（默认游客）：已在黑名单的先解除；已在白名单的不改动（保留原角色）。 */
export function addToWhitelist(policy: AccessPolicy, rawId: string): PersonChange | null {
  const id = normalizePersonId(rawId)
  if (!id) return null
  const key = personKey(policy, id)
  const blocked = policy.blocked.some(x => normId(x) === id)
  if (key !== undefined && !blocked) return { policy, id, changed: false }
  let next = policy
  if (blocked) next = unblockPerson(next, id)
  if (key === undefined) next = assignPersonRole(next, id, GUEST_ROLE_ID)
  return { policy: next, id, changed: true }
}

/** 加入黑名单：清角色指派、收件人引用与后台绑定（保存校验不允许绑定指向黑名单），再加入黑名单。 */
export function addToBlocklist(policy: AccessPolicy, rawId: string): PersonChange | null {
  const id = normalizePersonId(rawId)
  if (!id) return null
  const next = blockPerson(policy, id)
  return { policy: next, id, changed: JSON.stringify(next) !== JSON.stringify(policy) }
}

/**
 * 拉黑 / 移除会一并清掉的关联授权（非游客角色、收件人引用、后台账号的工号绑定），用于操作前提示。
 * 解除绑定后当前界面没有重新绑定的入口，提示里要说明这一点。
 */
export function personDependencies(policy: AccessPolicy, operators: readonly PolicyOperator[], id: string): string[] {
  const notices: string[] = []
  const key = personKey(policy, id)
  const roleId = key === undefined ? undefined : policy.people[key]
  if (roleId && roleId !== GUEST_ROLE_ID) notices.push(`角色「${policy.roles[roleId]?.name || roleId}」`)
  for (const [rid, role] of Object.entries(policy.roles)) {
    if (role.push.recipients.some(r => normId(r) === normId(id))) notices.push(`角色「${role.name || rid}」的推送收件人`)
  }
  for (const [operatorId, bound] of Object.entries(policy.adminBindings)) {
    if (normId(bound) !== normId(id)) continue
    notices.push(`后台账号 ${operators.find(op => String(op.id) === operatorId)?.username || operatorId} 的工号绑定`)
  }
  return notices
}

/** 角色成员的工号键：保持策略里的原始写法，改回游客时才能原位替换。 */
export function roleMembers(policy: AccessPolicy, roleId: string): string[] {
  const seen = new Set<string>()
  return Object.keys(policy.people).filter(key => {
    if (policy.people[key] !== roleId) return false
    const id = normId(key)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** 草稿白名单里未拉黑、且当前不在该角色的人（不论是否已保存）：返回策略里的原始键，按归一工号去重。 */
function eligibleMembers(policy: AccessPolicy, roleId: string): string[] {
  const members = new Set(roleMembers(policy, roleId).map(normId))
  const blocked = new Set(policy.blocked.map(normId))
  const seen = new Set<string>()
  return Object.keys(policy.people).filter(key => {
    const id = normId(key)
    if (seen.has(id) || members.has(id) || blocked.has(id)) return false
    seen.add(id)
    return true
  })
}

/**
 * 可加入该角色的候选：已保存白名单（服务端 candidates）里未拉黑、且当前不在本角色的人。
 * 未保存的新人不在此列：服务端对上次保存时不在册的人一律落游客，同一次保存里分配的角色会被静默丢弃；
 * 保存后才进入候选（与收件人只认已保存白名单同一口径）。
 */
export function memberCandidates(policy: AccessPolicy, roleId: string, savedWhitelist: readonly string[]): string[] {
  const saved = new Set(savedWhitelist.map(normId))
  return eligibleMembers(policy, roleId).filter(key => saved.has(normId(key)))
}

/** 符合加入条件、但尚未保存而暂不能分配角色的人数：界面据此说明「为什么没有可加入的人」。 */
export function pendingMemberCount(policy: AccessPolicy, roleId: string, savedWhitelist: readonly string[]): number {
  const saved = new Set(savedWhitelist.map(normId))
  return eligibleMembers(policy, roleId).filter(key => !saved.has(normId(key))).length
}

/** 成员区用到的目录状态子集：status 与 usePeopleDirectory 同值域，people 只用来判断某个工号是否已解析。 */
export interface MemberDirectoryView {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'unsupported'
  people?: ReadonlyMap<string, unknown>
}

export interface MemberDirectoryHint { text: string; retry: boolean }

/**
 * 成员区的姓名解析提示。目录只用于展示，不可用不影响分配：成员回落为只显示工号。
 * 目录不可用时给出降级说明并保留人工重试；旧实例未接入该接口时只说明、不重试；
 * 还没开始解析或全部解析到时不提示。
 */
export function memberDirectoryHint(directory: MemberDirectoryView, ids: readonly string[]): MemberDirectoryHint | null {
  switch (directory.status) {
    case 'loading': return { text: '正在解析姓名…', retry: false }
    case 'unavailable': return { text: '员工目录暂不可用，成员暂只显示工号，不影响分配角色', retry: true }
    case 'unsupported': return { text: '当前实例未接入员工目录，成员只显示工号', retry: false }
    case 'ready': {
      const people = directory.people
      const unresolved = people ? new Set(ids.filter(id => !people.has(normId(id)))).size : 0
      return unresolved > 0 ? { text: `姓名与部门来自在线员工目录，${unresolved} 人未查到，只显示工号`, retry: false } : null
    }
    default: return null
  }
}
