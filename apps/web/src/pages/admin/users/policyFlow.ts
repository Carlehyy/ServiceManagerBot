/**
 * 访问策略（GET/PUT /api/admin/access-policy）页的纯逻辑：
 * 类型、容错规范化、保存前校验、旧名单迁移勾选、删除/拉黑的联动清理、
 * 当前登录账号的派发/定时推送范围推导、定时任务「收件人：」行的拆分与合成。
 *
 * 不依赖 React / DOM / fetch，单测在 node 环境直接覆盖；口径对齐服务端契约：
 * PUT 全量原子保存 {policy, revision}，409 stale，400 errors；
 * candidates 均为规范化工号（比较一律大小写不敏感）。
 */

export const POLICY_VERSION = 1 as const

/** 策略内可开启的文件与网络工具全集；bash / 邮件 / Skill / MCP 不在其中，也不提供开启入口。 */
export const POLICY_TOOLS = ['read', 'grep', 'find', 'ls', 'glob', 'write', 'edit', 'webfetch'] as const
export type PolicyTool = (typeof POLICY_TOOLS)[number]

export const PUSH_SCOPES = ['reply_only', 'self', 'selected'] as const
export type PushScope = (typeof PUSH_SCOPES)[number]

export const WORKSPACE_SCOPES = ['none', 'read', 'write'] as const
export type WorkspaceScope = (typeof WORKSPACE_SCOPES)[number]

export interface RolePush {
  scope: PushScope
  /** 只允许私聊本人及显式勾选的有效白名单工号。 */
  recipients: string[]
  immediate: boolean
  scheduled: boolean
}

export interface RoleCapabilities {
  agent: boolean
  schedule: boolean
  tools: PolicyTool[]
  workspace: WorkspaceScope
  behaviorPrompt: string
}

export interface AccessRole {
  name: string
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
  tasks: Array<{ id: string; label: string; reason: string }>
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
}

export const GUEST_ROLE_ID = 'guest'
export const ADMIN_ROLE_ID = 'admin'
/** team 是保留 ID（旧 team 角色不迁移、不新建），UI 生成自定义 ID 时避开。 */
export const RESERVED_ROLE_IDS: readonly string[] = [GUEST_ROLE_ID, ADMIN_ROLE_ID, 'team']

/** 内置角色缺省内容：管理员默认安全读工具 + Agent/定时允许、推送关；游客零能力、推送关。 */
export const DEFAULT_GUEST_ROLE: AccessRole = {
  name: '游客',
  push: { scope: 'reply_only', recipients: [], immediate: false, scheduled: false },
  capabilities: { agent: false, schedule: false, tools: [], workspace: 'none', behaviorPrompt: '' },
}
export const DEFAULT_ADMIN_ROLE: AccessRole = {
  name: '管理员',
  push: { scope: 'reply_only', recipients: [], immediate: false, scheduled: false },
  capabilities: { agent: true, schedule: true, tools: ['read', 'grep', 'find', 'ls', 'glob'], workspace: 'read', behaviorPrompt: '' },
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
    scheduled: p.scheduled === true,
  }
}

function normalizeCapabilities(raw: unknown): RoleCapabilities {
  const c = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  return {
    agent: c.agent === true,
    schedule: c.schedule === true,
    tools: POLICY_TOOLS.filter(tool => Array.isArray(c.tools) && c.tools.includes(tool)),
    workspace: WORKSPACE_SCOPES.includes(c.workspace as WorkspaceScope) ? (c.workspace as WorkspaceScope) : 'none',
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
    roles[roleId] = { name, push: normalizePush(r.push), capabilities: normalizeCapabilities(r.capabilities) }
  }
  if (!roles[GUEST_ROLE_ID]) {
    roles[GUEST_ROLE_ID] = { ...DEFAULT_GUEST_ROLE, push: { ...DEFAULT_GUEST_ROLE.push }, capabilities: { ...DEFAULT_GUEST_ROLE.capabilities, tools: [] } }
  }
  if (!roles[ADMIN_ROLE_ID]) {
    roles[ADMIN_ROLE_ID] = { ...DEFAULT_ADMIN_ROLE, push: { ...DEFAULT_ADMIN_ROLE.push }, capabilities: { ...DEFAULT_ADMIN_ROLE.capabilities, tools: [...DEFAULT_ADMIN_ROLE.capabilities.tools] } }
  }
  return {
    version: POLICY_VERSION,
    people: normalizeRecord(p.people),
    blocked: idList(p.blocked),
    roles,
    adminBindings: normalizeRecord(p.adminBindings),
  }
}

/** 保存前兜底：内置游客固定零工具/无 Agent/无定时/无工作区（UI 本就不提供开启入口）。 */
export function sanitizePolicyForSave(policy: AccessPolicy): AccessPolicy {
  const guest = policy.roles[GUEST_ROLE_ID]
  if (!guest) return policy
  const fixed: RoleCapabilities = { agent: false, schedule: false, tools: [], workspace: 'none', behaviorPrompt: '' }
  if (JSON.stringify(guest.capabilities) === JSON.stringify(fixed)) return policy
  return { ...policy, roles: { ...policy.roles, [GUEST_ROLE_ID]: { ...guest, capabilities: fixed } } }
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
      push: { scope: 'reply_only', recipients: [], immediate: false, scheduled: false },
      capabilities: { agent: false, schedule: false, tools: [], workspace: 'none', behaviorPrompt: '' },
    },
  }
}

export interface PolicyValidationInput {
  candidates: string[]
  operators: PolicyOperator[]
}

/**
 * 保存前校验：policy.people 即人员白名单（记录一律显式保留，缺省值 guest，不校验候选来源）；
 * 收件人只能勾选已保存白名单（服务端 candidates，唯一判定）；
 * 绑定值必须是本草稿人员名单内的工号；不满足即整体拒绝保存（服务端终审）。
 */
export function validatePolicyDraft(policy: AccessPolicy, input: PolicyValidationInput): string[] {
  const errors: string[] = []
  const candidates = new Set(input.candidates.map(normId).filter(Boolean))
  const operatorNames = new Map(input.operators.map(op => [String(op.id), op.username]))
  const roleIds = new Set(Object.keys(policy.roles))
  const blockedSet = new Set(policy.blocked.map(normId))
  const peopleSet = new Set(Object.keys(policy.people).map(normId))

  for (const [id, roleId] of Object.entries(policy.people)) {
    if (!roleIds.has(roleId)) errors.push(`人员 ${id} 指向未知角色 ${roleId}`)
    if (blockedSet.has(normId(id))) errors.push(`${id} 已拉黑，不能同时保留角色指派`)
  }
  for (const [roleId, role] of Object.entries(policy.roles)) {
    if (!role.name.trim()) errors.push(`角色 ${roleId} 缺少名称`)
    for (const id of role.push.recipients) {
      if (!candidates.has(normId(id))) errors.push(`角色 ${roleId} 的收件人 ${id} 不在已保存的人员白名单内`)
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
  const people = { ...policy.people }
  delete people[id]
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

/**
 * 迁移首存一律游客：勾选迁入只把工号写入 policy.people（role=guest，记录一律显式保留）；
 * 建议角色（suggestedRole）仅作展示参考，迁入后由管理员在人员表里显式指派。
 * 建议角色不存在时也不自动新建角色。
 */
export function migrationApplyRole(): string {
  return GUEST_ROLE_ID
}

export type PushBlockReason = 'no_operator' | 'unbound' | 'unassigned' | 'immediate_off' | 'scheduled_off' | 'reply_only' | ''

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
  scheduled: PushChannelView
}

/**
 * 当前登录账号通过稳定 ID 查询绑定。未绑定、绑定失效或未开启推送时禁用；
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
  const channel = (flag: boolean, offReason: PushBlockReason): PushChannelView => {
    if (baseReason) return { allowed: false, recipients: [], reason: baseReason }
    if (!flag) return { allowed: false, recipients: [], reason: offReason }
    if (role!.push.scope === 'reply_only') return { allowed: false, recipients: [], reason: 'reply_only' }
    return { allowed: true, recipients: scopeRecipients(), reason: '' }
  }
  return {
    operator,
    boundId,
    roleId,
    role,
    immediate: channel(role ? role.push.immediate : false, 'immediate_off'),
    scheduled: channel(role ? role.push.scheduled : false, 'scheduled_off'),
  }
}

/** 定时任务「收件人：」行解析（口径对齐后端：行首空白/列表符、全半角冒号、多行合并去重）。 */
const RECIPIENT_LINE = /^[ \t]*(?:[-*•][ \t]*)?收件人[：:][ \t]*(.*)$/

export function splitInstructionRecipients(instruction: string): { body: string; recipients: string[] } {
  const bodyLines: string[] = []
  const recipients: string[] = []
  for (const line of (instruction ?? '').split(/\r?\n/)) {
    const matched = RECIPIENT_LINE.exec(line)
    if (matched) {
      for (const id of matched[1]!.split(/[,，;；、\s]+/)) {
        const trimmed = id.trim()
        if (trimmed && !recipients.some(x => normId(x) === normId(trimmed))) recipients.push(trimmed)
      }
    } else {
      bodyLines.push(line)
    }
  }
  return { body: bodyLines.join('\n').replace(/\s+$/, ''), recipients }
}

export function composeRecipientsLine(recipients: string[]): string | null {
  const ids: string[] = []
  for (const id of recipients) {
    const trimmed = id.trim()
    if (trimmed && !ids.some(x => normId(x) === normId(trimmed))) ids.push(trimmed)
  }
  return ids.length ? `收件人：${ids.join(',')}` : null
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
  const tasks: PolicyMigration['tasks'] = []
  if (Array.isArray(migrationRaw.tasks)) {
    for (const item of migrationRaw.tasks) {
      const t = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const id = String(t.id ?? '').trim()
      if (!id) continue
      tasks.push({ id, label: String(t.label ?? '').trim(), reason: String(t.reason ?? '').trim() })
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
      tasks,
      note: typeof migrationRaw.note === 'string' && migrationRaw.note.trim() ? migrationRaw.note.trim() : undefined,
    },
    operators,
    configured: r.configured === true,
    invalid: r.invalid === true,
    requestingUserId: Number.isFinite(requestingUserIdRaw) ? requestingUserIdRaw : undefined,
  }
}
