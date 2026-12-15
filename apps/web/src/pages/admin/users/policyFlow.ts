/**
 * 访问策略（GET/PUT /api/admin/access-policy）页的纯逻辑：
 * 类型、容错规范化、保存前校验、删除/拉黑的联动清理、
 * 当前登录账号的派发范围推导、角色与已登记 ACP 助手的显式绑定。
 *
 * 策略合同（瘦形，服务端负责规范化补全其余字段）：
 * AccessRole = { name, agentId?, push: {scope, recipients, immediate},
 *                capabilities: {agent, behaviorPrompt} }
 * 绑定助手时一并置 capabilities.agent = true，解除绑定时一并置 false；
 * Agent 有效性按显式绑定（agentId）判定，UI 不写已退休的定时/工具/工作区等字段。
 *
 * 不依赖 React / DOM / fetch，单测在 node 环境直接覆盖；口径对齐服务端契约：
 * PUT 全量原子保存 {policy, revision}，409 stale，400 errors；
 * candidates 均为规范化工号（比较一律大小写不敏感）。
 */

export const POLICY_VERSION = 1 as const

export const PUSH_SCOPES = ['reply_only', 'self', 'selected'] as const
export type PushScope = (typeof PUSH_SCOPES)[number]

export interface RolePush {
  scope: PushScope
  /** 只允许私聊本人及显式勾选的有效白名单工号。 */
  recipients: string[]
  immediate: boolean
}

export interface RoleCapabilities {
  /** 是否允许使用 Agent 会话；由助手绑定的分配 / 解除一并维护。 */
  agent: boolean
  behaviorPrompt: string
}

export interface AccessRole {
  name: string
  /**
   * 显式绑定到该角色的 ACP 助手，取值为机主或后台登记的公开 ID。
   * 省略即未绑定；只有内置管理员与自定义角色可以绑定，游客不可绑定。
   */
  agentId?: string
  push: RolePush
  capabilities: RoleCapabilities
}

export interface AccessPolicy {
  version: 1
  /** 白名单工号 → 唯一角色 ID；新增时默认指派游客。 */
  people: Record<string, string>
  blocked: string[]
  roles: Record<string, AccessRole>
  /** 后台账号的稳定 ID（字符串）→ WeLink 工号。 */
  adminBindings: Record<string, string>
}

export interface MigrationPerson {
  id: string
  sources: string[]
  suggestedRole: string
}

export interface PolicyMigration {
  people: MigrationPerson[]
  blocked: string[]
  groups: { allowed: string[]; blocked: string[] }
  note?: string
}

export interface PolicyOperator {
  id: number
  username: string
}

export interface AccessPolicyResp {
  ok: true
  policy: AccessPolicy
  revision: string
  candidates: string[]
  migration: PolicyMigration
  operators: PolicyOperator[]
  configured: boolean
  invalid: boolean
  requestingUserId?: number
  /** 本机已登记、可供角色绑定的 ACP 助手；后台只拿到公开的 ID 与名称。 */
  agents: PolicyAgent[]
  /** ACP 登记表的状态：ready 可用，missing 登记文件不存在，invalid 登记文件无法解析。 */
  agentRegistryStatus: AgentRegistryStatus
}

/** ACP 助手的安全 ID 语法，与服务端一致：小写字母开头，其后仅含小写字母、数字、下划线或连字符，最长 48 位。 */
export const ACP_AGENT_ID = /^[a-z][a-z0-9_-]{0,47}$/

const AGENT_REGISTRY_STATUSES = ['ready', 'missing', 'invalid'] as const
export type AgentRegistryStatus = (typeof AGENT_REGISTRY_STATUSES)[number]

/** 本机已登记的 ACP 助手。 */
export interface PolicyAgent {
  id: string
  name: string
}

/** 策略快照里的 ACP 登记表。登记文件独立于策略，两次读取之间可能变化。 */
export interface AgentRegistryView {
  agents: PolicyAgent[]
  agentRegistryStatus: AgentRegistryStatus
}

export const GUEST_ROLE_ID = 'guest'
export const ADMIN_ROLE_ID = 'admin'
/** team 是保留 ID（旧 team 角色不迁移、不新建），UI 生成自定义 ID 时避开。 */
export const RESERVED_ROLE_IDS: readonly string[] = [GUEST_ROLE_ID, ADMIN_ROLE_ID, 'team']

/** 内置角色缺省内容：管理员默认允许 Agent、推送关；游客零能力、推送关。 */
export const DEFAULT_GUEST_ROLE: AccessRole = {
  name: '游客',
  push: { scope: 'reply_only', recipients: [], immediate: false },
  capabilities: { agent: false, behaviorPrompt: '' },
}
export const DEFAULT_ADMIN_ROLE: AccessRole = {
  name: '管理员',
  push: { scope: 'reply_only', recipients: [], immediate: false },
  capabilities: { agent: true, behaviorPrompt: '' },
}

export function normId(id: string): string {
  return id.trim().toLowerCase()
}

function idList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const id = String(item ?? '').trim()
    if (!id || seen.has(normId(id))) continue
    seen.add(normId(id))
    out.push(id)
  }
  return out
}

function normalizePush(raw: unknown): RolePush {
  const p = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  return {
    scope: PUSH_SCOPES.includes(p.scope as PushScope) ? (p.scope as PushScope) : 'reply_only',
    recipients: idList(p.recipients),
    immediate: p.immediate === true,
  }
}

function normalizeCapabilities(raw: unknown): RoleCapabilities {
  const c = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  return {
    agent: c.agent === true,
    behaviorPrompt: typeof c.behaviorPrompt === 'string' ? c.behaviorPrompt : '',
  }
}

function normalizeRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim()) continue
    if (typeof value === 'string' && value.trim()) out[key] = value
  }
  return out
}

/** 容错规范化：脏数据回落安全缺省（游客/管理员必在），不在此处做合法性判定。 */
export function normalizeAccessPolicy(raw: unknown): AccessPolicy {
  const p = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const roles: Record<string, AccessRole> = {}
  const rawRoles = (p.roles && typeof p.roles === 'object' && !Array.isArray(p.roles) ? p.roles : {}) as Record<string, unknown>
  for (const [roleId, src] of Object.entries(rawRoles)) {
    if (!roleId.trim()) continue
    const r = (src && typeof src === 'object' && !Array.isArray(src) ? src : {}) as Record<string, unknown>
    const name = typeof r.name === 'string' && r.name.trim() ? r.name : roleId
    // 绑定原样保留：登记表里已不存在的助手也要留在草稿里显示出来，由管理员显式解除，不在此处悄悄丢弃。
    const agentId = typeof r.agentId === 'string' && r.agentId ? r.agentId : undefined
    roles[roleId] = { name, ...(agentId ? { agentId } : {}), push: normalizePush(r.push), capabilities: normalizeCapabilities(r.capabilities) }
  }
  if (!roles[GUEST_ROLE_ID]) {
    roles[GUEST_ROLE_ID] = { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities } }
  }
  if (!roles[ADMIN_ROLE_ID]) {
    roles[ADMIN_ROLE_ID] = { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities } }
  }
  return {
    version: POLICY_VERSION,
    people: normalizeRecord(p.people),
    blocked: idList(p.blocked),
    roles,
    adminBindings: normalizeRecord(p.adminBindings),
  }
}

/** 名单内顺序不影响授权。移除后原样加回不应触发保存和会话授权代次轮换。 */
export function hasPolicyChanges(draft: AccessPolicy, saved: AccessPolicy): boolean {
  if (draft === saved) return false
  if (Object.keys(draft.people).length !== Object.keys(saved.people).length
    || Object.keys(draft.people).some(id => draft.people[id] !== saved.people[id])) return true
  if (draft.blocked.length !== saved.blocked.length) return true
  const blocked = new Set(saved.blocked)
  if (draft.blocked.some(id => !blocked.has(id))) return true
  return JSON.stringify(draft.roles) !== JSON.stringify(saved.roles)
    || JSON.stringify(draft.adminBindings) !== JSON.stringify(saved.adminBindings)
}

/** 保存前兜底：内置游客固定零能力、零推送（UI 本就不提供开启入口）。 */
export function sanitizePolicyForSave(policy: AccessPolicy): AccessPolicy {
  const guest = policy.roles[GUEST_ROLE_ID]
  if (!guest) return policy
  const fixed: RoleCapabilities = { agent: false, behaviorPrompt: '' }
  const fixedPush: RolePush = { scope: 'reply_only', recipients: [], immediate: false }
  if (JSON.stringify(guest.capabilities) === JSON.stringify(fixed) && JSON.stringify(guest.push) === JSON.stringify(fixedPush)) return policy
  return { ...policy, roles: { ...policy.roles, [GUEST_ROLE_ID]: { ...guest, capabilities: fixed, push: fixedPush } } }
}

/** 由角色名生成稳定自定义 ID：小写 ASCII slug，冲突追加序号；避开保留 ID（guest/admin/team）。 */
export function stableRoleId(name: string, existing: Iterable<string>): string {
  const ids = new Set<string>()
  for (const id of existing) if (id) ids.add(id)
  for (const reserved of RESERVED_ROLE_IDS) ids.add(reserved)
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'role'
  const base = /^[a-z]/.test(slug) ? slug : `role-${slug}`
  const withSuffix = (suffix = '') => base.slice(0, 48 - suffix.length).replace(/-+$/g, '') + suffix
  let candidate = withSuffix()
  let n = 2
  while (ids.has(candidate) || Object.hasOwn(Object.prototype, candidate)) {
    candidate = withSuffix(`-${n++}`)
  }
  return candidate
}

/** 新建自定义角色：ID 由后台稳定生成，能力/推送全关（fail-closed），保存前由管理员显式开启。 */
export function newCustomRole(name: string, existing: Iterable<string>): { id: string; role: AccessRole } {
  return {
    id: stableRoleId(name, existing),
    role: {
      name: name.trim(),
      push: { scope: 'reply_only', recipients: [], immediate: false },
      capabilities: { agent: false, behaviorPrompt: '' },
    },
  }
}

/** 可绑定 ACP 助手的角色：内置管理员与自定义角色；游客不可绑定。 */
export function canBindRole(roleId: string): boolean {
  return roleId !== GUEST_ROLE_ID
}

/**
 * 显式绑定、改绑或解除角色的 ACP 助手；其余字段（名称、行为提示、主动推送）原样保留。
 * 绑定与改绑时一并置 capabilities.agent = true，解除时移除 agentId 字段本身并置 agent = false。
 */
export function setRoleAgent(policy: AccessPolicy, roleId: string, agentId: string | null): AccessPolicy {
  const current = policy.roles[roleId]
  if (!current || agentId === (current.agentId ?? null)) return policy
  const roles = { ...policy.roles }
  if (agentId === null) {
    const unbound = { ...current, capabilities: { ...current.capabilities, agent: false } }
    delete unbound.agentId
    roles[roleId] = unbound
  } else {
    const bound: AccessRole = { ...current, agentId, capabilities: { ...current.capabilities, agent: true } }
    roles[roleId] = bound
  }
  return { ...policy, roles }
}

/** 从助手行更换分配时，在同一份草稿里解除原角色的绑定。 */
export function assignAgentToRole(policy: AccessPolicy, agentId: string, roleId: string | null): AccessPolicy {
  const currentRoleId = Object.keys(policy.roles).find(id => policy.roles[id]?.agentId === agentId)
  if (roleId !== null && (
    roleId === currentRoleId || !canBindRole(roleId) || !Object.hasOwn(policy.roles, roleId) || policy.roles[roleId]?.agentId
  )) return policy

  const unbound = currentRoleId ? setRoleAgent(policy, currentRoleId, null) : policy
  return roleId === null ? unbound : setRoleAgent(unbound, roleId, agentId)
}

/** 只替换快照里的 ACP 登记表：策略、版本、候选人与后台账号保持原样，草稿可以继续编辑。 */
export function withAgentRegistry(view: AccessPolicyResp, registry: AgentRegistryView): AccessPolicyResp {
  return { ...view, agents: registry.agents, agentRegistryStatus: registry.agentRegistryStatus }
}

/** 「不分配 / 未绑定」在下拉里的占位值；助手 ID 必须以字母开头，不会与它撞值。 */
export const UNASSIGNED_AGENT = '__none__'

/** 分配下拉里可选择的角色：游客除外，内置管理员在前，其余按角色 ID 排序（与页面表格一致）。 */
export function bindablePolicyRoles(policy: AccessPolicy): Array<[string, AccessRole]> {
  return Object.entries(policy.roles)
    .filter(([id]) => canBindRole(id))
    .sort(([a], [b]) => (Number(b === ADMIN_ROLE_ID) - Number(a === ADMIN_ROLE_ID)) || a.localeCompare(b))
}

/** 助手当前绑定的角色；未绑定时返回占位值。 */
export function agentAssignedRole(policy: AccessPolicy, agentId: string): string {
  return Object.keys(policy.roles).find(id => policy.roles[id]?.agentId === agentId) ?? UNASSIGNED_AGENT
}

export interface AgentAssignmentOption {
  value: string
  label: string
  disabled: boolean
}

/** 分配下拉的选项：未分配 + 可绑定角色；已被其它助手占用的角色禁用并注明占用者。 */
export function agentAssignmentOptions(policy: AccessPolicy, agentId: string): AgentAssignmentOption[] {
  return [
    { value: UNASSIGNED_AGENT, label: '未分配', disabled: false },
    ...bindablePolicyRoles(policy).map(([roleId, role]) => {
      const usedByAgent = role.agentId && role.agentId !== agentId ? role.agentId : null
      return {
        value: roleId,
        label: `${role.name || roleId}${usedByAgent ? `（已绑定 ${usedByAgent}）` : ''}`,
        disabled: Boolean(usedByAgent),
      }
    }),
  ]
}

export interface RoleAgentOption {
  value: string
  label: string
  disabled: boolean
}

/**
 * 角色配置「绑定助手」下拉的选项：未绑定 + 登记表里的助手。
 * 已被其他角色绑定的助手禁用并注明占用角色（重复不可占用，改绑先到占用角色的配置里解除）；
 * 当前绑定未登记时仍保留为选项并标注，便于就地核对与解除。
 */
export function roleAgentOptions(policy: AccessPolicy, registry: AgentRegistryView, roleId: string): RoleAgentOption[] {
  const optionFor = (id: string, name: string): RoleAgentOption => {
    const occupier = Object.entries(policy.roles).find(([otherId, other]) => otherId !== roleId && other.agentId === id)
    return {
      value: id,
      label: occupier ? `${name}（已绑定 ${occupier[1].name || occupier[0]}）` : name,
      disabled: Boolean(occupier),
    }
  }
  const currentId = policy.roles[roleId]?.agentId
  const unregisteredCurrent = currentId && !registry.agents.some(agent => agent.id === currentId)
    ? [optionFor(currentId, `${currentId}（未登记）`)]
    : []
  return [
    { value: UNASSIGNED_AGENT, label: '未绑定', disabled: false },
    ...unregisteredCurrent,
    ...registry.agents.map(agent => optionFor(agent.id, agent.name)),
  ]
}

/** 已有绑定当前存在的问题。 */
export type AcpBindingFault =
  /** Agent ID 不符合安全语法。 */
  | { kind: 'syntax' }
  /** 登记文件无法解析，服务端无从核对绑定。 */
  | { kind: 'registry_invalid' }
  /** 登记表里没有这个助手。 */
  | { kind: 'unregistered' }
  /** 同一个助手还被其他角色绑定。 */
  | { kind: 'reused'; others: string[] }
  /** 游客不能绑定。 */
  | { kind: 'guest' }

/**
 * 已有绑定当前存在的问题；未绑定或绑定有效时为空数组。
 * registry 取自策略快照；调用方没有快照可对照时才省略，此时不核对登记表。
 * ID 语法不符时服务端必然拒绝，只返回这一项。
 */
export function acpBindingFaults(policy: AccessPolicy, registry: AgentRegistryView | undefined, roleId: string): AcpBindingFault[] {
  const role = policy.roles[roleId]
  const agentId = role?.agentId
  if (!role || !agentId) return []
  if (!ACP_AGENT_ID.test(agentId)) return [{ kind: 'syntax' }]
  const faults: AcpBindingFault[] = []
  if (registry?.agentRegistryStatus === 'invalid') faults.push({ kind: 'registry_invalid' })
  else if (registry && !registry.agents.some(agent => agent.id === agentId)) faults.push({ kind: 'unregistered' })
  const others = Object.entries(policy.roles).filter(([id, other]) => id !== roleId && other.agentId === agentId).map(([id]) => id)
  if (others.length > 0) faults.push({ kind: 'reused', others })
  if (roleId === GUEST_ROLE_ID) faults.push({ kind: 'guest' })
  return faults
}

/** 保存前校验里的绑定问题说明，与服务端拒绝保存时的口径一致。 */
export function acpBindingFaultText(fault: AcpBindingFault, roleId: string, agentId: string): string {
  switch (fault.kind) {
    case 'syntax': return `角色 ${roleId} 绑定的 ACP 助手 ID「${agentId}」无效：须以小写字母开头，仅含小写字母、数字、下划线或连字符，最长 48 位`
    case 'registry_invalid': return `ACP 登记配置无效，无法校验角色 ${roleId} 的绑定`
    case 'unregistered': return `角色 ${roleId} 绑定了未登记的 ACP 助手 ${agentId}`
    case 'reused': return `角色 ${roleId} 与角色 ${fault.others.join('、')} 绑定了同一个 ACP 助手 ${agentId}`
    case 'guest': return `游客角色不能绑定 ACP 助手`
  }
}

export interface PolicyValidationInput {
  candidates: string[]
  operators: PolicyOperator[]
  /** 已保存的策略快照，用来识别本次新增或变更的助手绑定。 */
  policy?: AccessPolicy
  /** 策略快照里的 ACP 登记表，供新增或变更的助手绑定校验。 */
  agents?: PolicyAgent[]
  agentRegistryStatus?: AgentRegistryStatus
}

/**
 * 保存前校验：policy.people 即人员白名单（记录一律显式保留，缺省值 guest，不校验候选来源）；
 * 收件人只能勾选已保存白名单（服务端 candidates，唯一判定）；
 * 绑定值必须是本草稿人员名单内的工号；
 * 助手绑定须语法合法、未被其他角色占用且不是游客。新增或改绑时还须对照登记表；
 * 不满足即整体拒绝保存（服务端终审）。
 */
export function validatePolicyDraft(policy: AccessPolicy, input: PolicyValidationInput): string[] {
  const errors: string[] = []
  const candidates = new Set(input.candidates.map(normId).filter(Boolean))
  const operatorNames = new Map(input.operators.map(op => [String(op.id), op.username]))
  const roleIds = new Set(Object.keys(policy.roles))
  const blockedSet = new Set(policy.blocked.map(normId))
  const peopleSet = new Set(Object.keys(policy.people).map(normId))
  const registry: AgentRegistryView | undefined = input.agents
    ? { agents: input.agents, agentRegistryStatus: input.agentRegistryStatus ?? 'missing' }
    : undefined

  for (const [id, roleId] of Object.entries(policy.people)) {
    if (!roleIds.has(roleId)) errors.push(`人员 ${id} 指向未知角色 ${roleId}`)
    if (blockedSet.has(normId(id))) errors.push(`${id} 已拉黑，不能同时保留角色指派`)
  }
  for (const [roleId, role] of Object.entries(policy.roles)) {
    if (!role.name.trim()) errors.push(`角色 ${roleId} 缺少名称`)
    for (const id of role.push.recipients) {
      if (!candidates.has(normId(id))) errors.push(`角色 ${roleId} 的收件人 ${id} 不在已保存的人员白名单内`)
    }
    if (role.agentId) {
      const registryForBinding = role.agentId === input.policy?.roles[roleId]?.agentId ? undefined : registry
      for (const fault of acpBindingFaults(policy, registryForBinding, roleId)) errors.push(acpBindingFaultText(fault, roleId, role.agentId))
    }
  }
  for (const [operatorId, bound] of Object.entries(policy.adminBindings)) {
    const username = operatorNames.get(operatorId)
    if (!username) {
      errors.push(`后台账号 ${operatorId} 不在现有用户列表中`)
      continue
    }
    if (!peopleSet.has(normId(bound))) errors.push(`后台账号 ${username} 绑定的 ${bound} 不在人员名单内`)
    if (blockedSet.has(normId(bound))) errors.push(`后台账号 ${username} 绑定的 ${bound} 已拉黑，请先解除绑定`)
  }
  return errors
}

/**
 * 收件人可选候选：只取已保存白名单（服务端 candidates，唯一判定），
 * 再过滤掉本草稿已拉黑或已删除的人员（未保存的新增人员需保存后才能勾选）。
 */
export function selectableRecipients(candidates: string[], policy: AccessPolicy): string[] {
  const blockedSet = new Set(policy.blocked.map(normId))
  const peopleSet = new Set(Object.keys(policy.people).map(normId))
  return candidates.filter(id => !blockedSet.has(normId(id)) && peopleSet.has(normId(id)))
}

/** 删除/拉黑的统一联动清理：清角色指派、所有角色的收件人引用、指向该人的后台绑定。 */
function stripPersonRefs(policy: AccessPolicy, id: string): AccessPolicy {
  const norm = normId(id)
  const people = Object.fromEntries(Object.entries(policy.people).filter(([key]) => normId(key) !== norm))
  const roles: Record<string, AccessRole> = {}
  for (const [roleId, role] of Object.entries(policy.roles)) {
    roles[roleId] = role.push.recipients.some(r => normId(r) === norm)
      ? { ...role, push: { ...role.push, recipients: role.push.recipients.filter(r => normId(r) !== norm) } }
      : role
  }
  const adminBindings: Record<string, string> = {}
  for (const [username, bound] of Object.entries(policy.adminBindings)) {
    if (normId(bound) !== norm) adminBindings[username] = bound
  }
  return { ...policy, people, roles, adminBindings }
}

/** 移除人员：指派/拉黑/收件人引用/绑定一并清掉。 */
export function removePerson(policy: AccessPolicy, id: string): AccessPolicy {
  const cleared = stripPersonRefs(policy, id)
  return { ...cleared, blocked: cleared.blocked.filter(x => normId(x) !== normId(id)) }
}

/** 拉黑：清指派/收件人/绑定并加入黑名单（重复拉黑幂等）。 */
export function blockPerson(policy: AccessPolicy, id: string): AccessPolicy {
  const cleared = stripPersonRefs(policy, id)
  const id2 = id.trim()
  if (!id2) return policy
  if (cleared.blocked.some(x => normId(x) === normId(id2))) return { ...cleared }
  return { ...cleared, blocked: [...cleared.blocked, id2] }
}

export function unblockPerson(policy: AccessPolicy, id: string): AccessPolicy {
  return { ...policy, blocked: policy.blocked.filter(x => normId(x) !== normId(id)) }
}

/** 指派角色：拉黑状态不指派（不自动扩大），未知角色不指派。 */
export function assignPersonRole(policy: AccessPolicy, id: string, roleId: string): AccessPolicy {
  const id2 = id.trim()
  if (!id2 || !policy.roles[roleId]) return policy
  if (policy.blocked.some(x => normId(x) === normId(id2))) return policy
  return { ...policy, people: { ...policy.people, [id2]: roleId } }
}

/** 删除角色：内置 guest/admin 不可删；删除自定义角色后其成员回游客。 */
export function deleteRole(policy: AccessPolicy, roleId: string): AccessPolicy {
  if (roleId === GUEST_ROLE_ID || roleId === ADMIN_ROLE_ID) return policy
  if (!policy.roles[roleId]) return policy
  const roles = { ...policy.roles }
  delete roles[roleId]
  const people: Record<string, string> = {}
  for (const [id, r] of Object.entries(policy.people)) people[id] = r === roleId ? GUEST_ROLE_ID : r
  return { ...policy, roles, people }
}

export type PushBlockReason = 'no_operator' | 'unbound' | 'unassigned' | 'immediate_off' | 'reply_only' | ''

export interface PushChannelView {
  allowed: boolean
  /** 允许时的可选收件人（严格过滤当前有效白名单）。 */
  recipients: string[]
  reason: PushBlockReason
}

export interface OperatorPushView {
  operator: PolicyOperator | null
  boundId: string | null
  roleId: string | null
  role: AccessRole | null
  immediate: PushChannelView
}

/**
 * 当前登录账号通过稳定 ID 查询绑定。未绑定、绑定失效或未开启即时派发时禁用；
 * self 只发本人；selected 可发本人及显式勾选的其他有效白名单工号。
 */
export function deriveOperatorPush(
  policy: AccessPolicy,
  operators: PolicyOperator[],
  requestingUserId: number | undefined,
  candidates: string[],
): OperatorPushView {
  const operator = operators.find(op => op.id === requestingUserId) ?? null
  const boundId = operator ? normId(policy.adminBindings[String(operator.id)] ?? '') || null : null
  const candidateSet = new Set(selectableRecipients(candidates, policy).map(normId))
  const activeRoleId = (id: string) => {
    const roleId = candidateSet.has(id) && Object.hasOwn(policy.people, id) ? policy.people[id] : undefined
    return roleId && Object.hasOwn(policy.roles, roleId) ? roleId : null
  }
  const roleId = boundId ? activeRoleId(boundId) : null
  const role = roleId ? policy.roles[roleId]! : null

  const baseReason: PushBlockReason = !operator ? 'no_operator' : !boundId ? 'unbound' : !role ? 'unassigned' : ''
  const scopeRecipients = (): string[] => {
    if (!role || !boundId) return []
    if (role.push.scope === 'self') return [boundId]
    if (role.push.scope === 'selected') {
      return [...new Set([boundId, ...role.push.recipients.map(normId).filter(activeRoleId)])]
    }
    return []
  }
  const immediate: PushChannelView = (() => {
    if (baseReason) return { allowed: false, recipients: [], reason: baseReason }
    if (!role!.push.immediate) return { allowed: false, recipients: [], reason: 'immediate_off' }
    if (role!.push.scope === 'reply_only') return { allowed: false, recipients: [], reason: 'reply_only' }
    return { allowed: true, recipients: scopeRecipients(), reason: '' }
  })()
  return { operator, boundId, roleId, role, immediate }
}

/** GET /api/admin/access-policy 响应容错规范化（脏数据回落空/安全缺省）。 */
export function normalizeAccessPolicyResp(raw: unknown): AccessPolicyResp {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const migrationRaw = (r.migration && typeof r.migration === 'object' && !Array.isArray(r.migration) ? r.migration : {}) as Record<string, unknown>
  const groupsRaw = (migrationRaw.groups && typeof migrationRaw.groups === 'object' && !Array.isArray(migrationRaw.groups) ? migrationRaw.groups : {}) as Record<string, unknown>
  const people: MigrationPerson[] = []
  if (Array.isArray(migrationRaw.people)) {
    for (const item of migrationRaw.people) {
      const p = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const id = String(p.id ?? '').trim()
      if (!id) continue
      people.push({
        id,
        sources: Array.isArray(p.sources) ? p.sources.map(s => String(s ?? '').trim()).filter(Boolean) : [],
        suggestedRole: String(p.suggestedRole ?? '').trim() || GUEST_ROLE_ID,
      })
    }
  }
  const operators: PolicyOperator[] = []
  if (Array.isArray(r.operators)) {
    for (const item of r.operators) {
      const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const username = String(o.username ?? '').trim()
      const id = Number(o.id)
      if (!username || !Number.isFinite(id)) continue
      operators.push({ id, username })
    }
  }
  // 登记表由机主维护：只采纳语法合法且不重复的 ID，名称缺失时回落为 ID。
  const agents: PolicyAgent[] = []
  if (Array.isArray(r.agents)) {
    const seen = new Set<string>()
    for (const item of r.agents) {
      const a = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
      const id = typeof a.id === 'string' ? a.id : ''
      if (!ACP_AGENT_ID.test(id) || seen.has(id)) continue
      seen.add(id)
      agents.push({ id, name: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : id })
    }
  }
  // 没有登记表信息时按「登记文件不存在」处理：无从分配助手。
  const agentRegistryStatus: AgentRegistryStatus = AGENT_REGISTRY_STATUSES.includes(r.agentRegistryStatus as AgentRegistryStatus)
    ? (r.agentRegistryStatus as AgentRegistryStatus)
    : 'missing'
  const requestingUserIdRaw = Number(r.requestingUserId)
  return {
    ok: true,
    policy: normalizeAccessPolicy(r.policy),
    revision: String(r.revision ?? ''),
    candidates: idList(r.candidates),
    migration: {
      people,
      blocked: idList(migrationRaw.blocked),
      groups: { allowed: idList(groupsRaw.allowed), blocked: idList(groupsRaw.blocked) },
      note: typeof migrationRaw.note === 'string' && migrationRaw.note.trim() ? migrationRaw.note.trim() : undefined,
    },
    operators,
    configured: r.configured === true,
    invalid: r.invalid === true,
    requestingUserId: Number.isFinite(requestingUserIdRaw) ? requestingUserIdRaw : undefined,
    agents,
    agentRegistryStatus,
  }
}
