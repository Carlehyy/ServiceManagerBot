import { createHash } from "node:crypto"
import { normalizeGroupId, normalizePersonId } from "../validators.js"

export const ACCESS_POLICY_KEY = "access_policy"
export const ACCESS_TOOLS = ["read", "grep", "find", "ls", "glob", "write", "edit", "webfetch"] as const
export type AccessTool = typeof ACCESS_TOOLS[number]
export type PushKind = "immediate" | "scheduled"
export type PushScope = "reply_only" | "self" | "selected"
export interface AccessRole {
  name: string
  push: { scope: PushScope; recipients: string[]; immediate: boolean; scheduled: boolean }
  capabilities: { agent: boolean; schedule: boolean; tools: AccessTool[]; workspace: "none" | "read" | "write"; behaviorPrompt: string }
}

export interface AccessPolicy {
  version: 1
  people: Record<string, string>
  blocked: string[]
  roles: Record<string, AccessRole>
  /** 以后台账号的稳定 ID 关联，而非可变的显示用户名。 */
  adminBindings: Record<string, string>
  generation?: string
}

export type PushDecision = { ok: true; recipient: string } | { ok: false; reason: string }

const MAX_PEOPLE = 10_000
const MAX_ROLES = 100
const ROLE_ID = /^[a-z][a-z0-9_-]{0,47}$/
const own = Object.hasOwn

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

export function newAccessRole(name: string): AccessRole {
  return {
    name,
    push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false },
    capabilities: { agent: false, schedule: false, tools: [], workspace: "none", behaviorPrompt: "" },
  }
}

export function emptyAccessPolicy(): AccessPolicy {
  const admin = newAccessRole("管理员")
  admin.capabilities = { agent: true, schedule: true, tools: ["read", "grep", "find", "ls", "glob"], workspace: "read", behaviorPrompt: "" }
  return { version: 1, people: {}, blocked: [], roles: { guest: newAccessRole("游客"), admin }, adminBindings: {} }
}

function readRole(id: string, value: unknown): AccessRole | null {
  const role = asObject(value)
  if (!role || !only(role, ["name", "push", "capabilities"]) || typeof role.name !== "string") return null
  const name = role.name.trim()
  const push = asObject(role.push)
  const capabilities = asObject(role.capabilities)
  if (!name || name.length > 60 || !push || !capabilities) return null
  if (!only(push, ["scope", "recipients", "immediate", "scheduled"]) || !only(capabilities, ["agent", "schedule", "tools", "workspace", "behaviorPrompt"])) return null
  const { scope, recipients, immediate, scheduled } = push
  const { agent, schedule, tools, workspace, behaviorPrompt } = capabilities
  if (scope !== "reply_only" && scope !== "self" && scope !== "selected") return null
  if (typeof immediate !== "boolean" || typeof scheduled !== "boolean" || !Array.isArray(recipients) || recipients.length > MAX_PEOPLE) return null
  if (typeof agent !== "boolean" || typeof schedule !== "boolean" || !Array.isArray(tools) || tools.length > ACCESS_TOOLS.length) return null
  if (workspace !== "none" && workspace !== "read" && workspace !== "write") return null
  if (typeof behaviorPrompt !== "string" || behaviorPrompt.length > 6000) return null
  if (tools.some((tool: unknown) => !ACCESS_TOOLS.includes(tool as AccessTool))) return null
  if (id === "guest" && (agent || schedule || tools.length || workspace !== "none" || behaviorPrompt.trim())) return null
  if (workspace !== "write" && (tools.includes("write") || tools.includes("edit"))) return null
  const ids = recipients.map(normalizePersonId)
  if (ids.some((person) => person === null)) return null
  const builtInName = id === "admin" ? "管理员" : id === "guest" ? "游客" : name
  return {
    name: builtInName,
    push: { scope, recipients: scope === "selected" ? [...new Set(ids as string[])].sort() : [], immediate: scope !== "reply_only" && immediate, scheduled: scope !== "reply_only" && scheduled },
    capabilities: { agent, schedule, tools: ACCESS_TOOLS.filter((tool) => tools.includes(tool)), workspace, behaviorPrompt: behaviorPrompt.trim() },
  }
}

/** 校验完整快照；编辑时只清理确实在本次被撤权的既有引用。 */
export function validateAccessPolicy(value: unknown, previous?: AccessPolicy): { policy: AccessPolicy | null; errors: string[] } {
  const raw = asObject(value)
  const peopleRaw = asObject(raw?.people)
  const rolesRaw = asObject(raw?.roles)
  const bindingsRaw = asObject(raw?.adminBindings)
  if (!raw || !only(raw, ["version", "people", "blocked", "roles", "adminBindings", "generation"]) || raw.version !== 1 || !peopleRaw || !rolesRaw || !bindingsRaw || !Array.isArray(raw.blocked)) {
    return { policy: null, errors: ["权限策略格式或版本无效"] }
  }
  if (Object.keys(peopleRaw).length > MAX_PEOPLE || raw.blocked.length > MAX_PEOPLE || Object.keys(rolesRaw).length > MAX_ROLES || Object.keys(bindingsRaw).length > MAX_PEOPLE) {
    return { policy: null, errors: ["名单或角色数量超过上限"] }
  }
  const errors: string[] = []
  const roles: Record<string, AccessRole> = Object.create(null)
  for (const [id, value] of Object.entries(rolesRaw)) {
    const role = ROLE_ID.test(id) && id !== "team" && !own(Object.prototype, id) ? readRole(id, value) : null
    if (!role) errors.push(`角色 ${id} 配置或能力无效`)
    else roles[id] = role
  }
  if (!own(roles, "admin") || !own(roles, "guest")) errors.push("必须保留游客和管理员两个内置角色")
  const blocked = new Set<string>()
  for (const value of raw.blocked) {
    const id = normalizePersonId(value)
    if (id) blocked.add(id)
    else errors.push("黑名单包含无效工号")
  }
  const people: Record<string, string> = Object.create(null)
  const supplied = new Set<string>()
  for (const [key, roleId] of Object.entries(peopleRaw)) {
    const id = normalizePersonId(key)
    if (!id || supplied.has(id) || typeof roleId !== "string") { errors.push(`白名单工号或角色无效：${key}`); continue }
    supplied.add(id)
    if (blocked.has(id)) continue
    if (!own(roles, roleId) && !(previous && own(previous.roles, roleId))) { errors.push(`工号 ${id} 指向不存在的角色`); continue }
    people[id] = (previous && !activePerson(previous, id)) || !own(roles, roleId) ? "guest" : roleId
  }
  for (const [id, role] of Object.entries(roles)) {
    role.push.recipients = role.push.recipients.filter((person) => {
      if (previous && activePerson(previous, person) && !own(people, person)) return false
      if (!own(people, person) || (previous && !activePerson(previous, person))) {
        errors.push(`角色 ${id} 的收件人 ${person} 不在已生效的人员白名单`)
      }
      return true
    })
  }
  const adminBindings: Record<string, string> = Object.create(null)
  for (const [key, value] of Object.entries(bindingsRaw)) {
    const id = normalizePersonId(value)
    if (id && previous && activePerson(previous, id) && !own(people, id)) continue
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key)) || !id || !own(people, id)) {
      errors.push(`后台账号 ${key} 的工号绑定无效`)
    } else adminBindings[key] = id
  }
  const generation = raw.generation
  if (generation !== undefined && (typeof generation !== "string" || !/^[a-z0-9-]{1,64}$/.test(generation))) errors.push("权限版本标识无效")
  if (errors.length) return { policy: null, errors }
  return { policy: { version: 1, people, blocked: [...blocked].sort(), roles, adminBindings, ...(typeof generation === "string" ? { generation } : {}) }, errors }
}

export function readAccessPolicy(config: Record<string, unknown>): AccessPolicy | null {
  const value = config[ACCESS_POLICY_KEY]
  return value === undefined ? null : validateAccessPolicy(value).policy
}

export function isBlockedPerson(policy: AccessPolicy | null | undefined, value: unknown): boolean {
  const id = normalizePersonId(value)
  return Boolean(id && policy?.blocked.includes(id))
}

export function activePerson(policy: AccessPolicy | null | undefined, value: unknown): string | null {
  const id = normalizePersonId(value)
  return id && policy && own(policy.people, id) && own(policy.roles, policy.people[id]!) && !policy.blocked.includes(id) ? id : null
}

export function accessRoleFor(policy: AccessPolicy | null | undefined, value: unknown): { id: string; role: AccessRole } | null {
  const id = activePerson(policy, value)
  if (!id || !policy) return null
  const roleId = policy.people[id]!
  return { id: roleId, role: policy.roles[roleId]! }
}

export function accessGrantFingerprint(policy: AccessPolicy | null | undefined, value: unknown): string | null {
  const id = activePerson(policy, value)
  if (!id || !policy) return null
  const roleId = policy.people[id]!
  return createHash("sha256").update(JSON.stringify([id, roleId, policy.roles[roleId], policy.generation ?? ""])).digest("hex")
}

export function boundWeLinkAccount(policy: AccessPolicy | null | undefined, userId: number | undefined): string | null {
  return userId && policy && own(policy.adminBindings, String(userId)) ? activePerson(policy, policy.adminBindings[String(userId)]) : null
}

export function authorizePush(policy: AccessPolicy | null | undefined, actor: unknown, kind: PushKind, recipient: unknown): PushDecision {
  const person = activePerson(policy, actor)
  const access = accessRoleFor(policy, person)
  if (!person || !access) return { ok: false, reason: "actor_not_allowed" }
  const { push } = access.role
  if (!push[kind] || push.scope === "reply_only") return { ok: false, reason: "push_not_allowed" }
  const target = activePerson(policy, recipient)
  if (!target) return { ok: false, reason: "recipient_not_allowed" }
  if (target === person || (push.scope === "selected" && push.recipients.includes(target))) return { ok: true, recipient: target }
  return { ok: false, reason: "recipient_out_of_scope" }
}

export interface MigrationPerson { id: string; sources: string[]; suggestedRole: string }

/** 仅做建议，不把旧列表（特别是仅群或命令许可）写成全局授权。 */
export function previewLegacyAccess(config: Record<string, unknown>): { people: MigrationPerson[]; blocked: string[]; groups: { allowed: string[]; blocked: string[] } } {
  const people = new Map<string, Set<string>>()
  const blocked = new Set<string>()
  const add = (value: unknown, key: string, deny = false) => {
    for (const item of Array.isArray(value) ? value : []) {
      const id = normalizePersonId(item)
      if (!id) continue
      if (deny) blocked.add(id)
      else {
        if (!people.has(id)) people.set(id, new Set())
        people.get(id)!.add(key)
      }
    }
  }
  for (const key of ["admins", "team_members", "dm_whitelist", "schedule_allowed", "watcher_allowed", "mr_progress_allowed", "mr_review_trigger_accounts"]) add(config[key], key)
  if (!Array.isArray(config.admins)) add([config.admin_acct], "admin_acct")
  for (const [group, list] of Object.entries(asObject(config.group_member_whitelist) ?? {})) add(list, `group_member_whitelist:${group}`)
  add(config.dm_blacklist, "dm_blacklist", true)
  const groupIds = (value: unknown): string[] => Array.isArray(value) ? value.map(normalizeGroupId).filter((id): id is string => Boolean(id)) : []
  const blockedGroups = new Set(groupIds(config.group_blacklist))
  const allowedGroups = new Set([...groupIds(config.group_whitelist), ...groupIds(config.group_ids)].filter((id) => !blockedGroups.has(id)))
  return {
    people: [...people].sort(([a], [b]) => a.localeCompare(b)).map(([id, sources]) => ({ id, sources: [...sources], suggestedRole: sources.has("admins") || sources.has("admin_acct") ? "admin" : "guest" })),
    blocked: [...blocked].sort(),
    groups: { allowed: [...allowedGroups].sort(), blocked: [...blockedGroups].sort() },
  }
}
