
/** 按消息来源的访问控制（私聊名单 / 群名单 / 群内人员名单）+ 一人一角色（roles.ts）。 */
import { isPrivateChat, normalizeId, normalizeIdList } from "../session/keys.js"
import { findRoleListConflicts } from "./roles.js"

export const DENY_NO_PERM_TEXT = "没有权限"
export const ALLOW = "allow"
export const DENY_SILENT = "deny_silent"
export const DENY_NO_PERM = "deny_no_perm"
export type AclDecision = typeof ALLOW | typeof DENY_SILENT | typeof DENY_NO_PERM

export function findListConflicts(
  whitelist: Iterable<unknown> | null | undefined,
  blacklist: Iterable<unknown> | null | undefined,
): string[] {
  const w = normalizeIdList(whitelist)
  const b = normalizeIdList(blacklist)
  return [...w].filter((x) => b.has(x)).sort()
}

function normalizeMap(mapping: Record<string, unknown> | null | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  if (!mapping) return out
  for (const [key, ids] of Object.entries(mapping)) {
    const gid = normalizeId(key)
    if (!gid) continue
    const list = Array.isArray(ids) ? ids : [ids]
    out.set(gid, normalizeIdList(list))
  }
  return out
}

export function findMapConflicts(
  whiteMap: Record<string, unknown> | null | undefined,
  blackMap: Record<string, unknown> | null | undefined,
): Array<[string, string]> {
  const conflicts: Array<[string, string]> = []
  const white = normalizeMap(whiteMap)
  const black = normalizeMap(blackMap)
  const gids = new Set([...white.keys(), ...black.keys()])
  for (const gid of gids) {
    const inter = [...(white.get(gid) ?? [])].filter((p) => (black.get(gid) ?? new Set()).has(p)).sort()
    for (const pid of inter) conflicts.push([gid, pid])
  }
  return conflicts
}

export function validateAclValues(values: Record<string, unknown>): string[] {
  const errors: string[] = []
  const c = findListConflicts(values.dm_whitelist as Iterable<unknown>, values.dm_blacklist as Iterable<unknown>)
  if (c.length) errors.push("私聊名单冲突，同一工号不能同时在白名单和黑名单： " + c.join(", "))
  const g = findListConflicts(values.group_whitelist as Iterable<unknown>, values.group_blacklist as Iterable<unknown>)
  if (g.length) errors.push("群名单冲突，同一群不能同时在白名单和黑名单： " + g.join(", "))
  const mc = findMapConflicts(
    values.group_member_whitelist as Record<string, unknown>,
    values.group_member_blacklist as Record<string, unknown>,
  )
  if (mc.length) {
    errors.push("群内人员名单冲突，同一工号不能在同一群既白又黑： " + mc.map(([a, b]) => `${a}/${b}`).join(", "))
  }
  const legacy = findListConflicts(values.sender_whitelist as Iterable<unknown>, values.sender_blacklist as Iterable<unknown>)
  if (legacy.length) errors.push("旧版全局工号名单冲突： " + legacy.join(", "))
  const roles = findRoleListConflicts(values)
  if (roles.length) errors.push("角色名单冲突，同一工号不能同时是团队成员和管理员（一人一角色）： " + roles.join(", "))
  return errors
}

function personAllowed(
  person: unknown,
  opts: { whitelist: Iterable<unknown> | null | undefined; blacklist: Iterable<unknown> | null | undefined; source?: string; onDirty?: (msg: string) => void },
): boolean {
  const sid = normalizeId(person)
  const white = normalizeIdList(opts.whitelist)
  const black = normalizeIdList(opts.blacklist)
  if (black.has(sid)) {
    if (white.has(sid)) opts.onDirty?.(`[访问控制] 脏数据：${opts.source ?? ""} 中 ${sid} 同时在白/黑名单，以黑名单为准`)
    return false
  }
  if (white.size === 0) return true
  return white.has(sid)
}

export function effectiveGroupWhitelist(
  groupWhitelist: Iterable<unknown> | null | undefined,
  groupIdsLegacy: Iterable<unknown> | null | undefined = null,
): Set<string> {
  return new Set([...normalizeIdList(groupWhitelist), ...normalizeIdList(groupIdsLegacy)])
}

export function memberListsForGroup(
  groupId: unknown,
  whiteMap: Record<string, unknown> | null | undefined,
  blackMap: Record<string, unknown> | null | undefined,
): [Set<string>, Set<string>] {
  const gid = normalizeId(groupId)
  const white = normalizeMap(whiteMap)
  const black = normalizeMap(blackMap)
  return [white.get(gid) ?? new Set(), black.get(gid) ?? new Set()]
}

/** 发送人是否命中黑名单（私聊黑名单 / 本群人员黑名单）：黑名单=拒绝唤醒（连 FAQ 也不响应），维持现网行为。 */
export function personBlacklisted(opts: {
  isPrivate: boolean
  sender: unknown
  groupId?: unknown
  dmBlacklist?: Iterable<unknown> | null
  memberBlacklistMap?: Record<string, unknown> | null
}): boolean {
  const sid = normalizeId(opts.sender)
  if (!sid) return false
  if (opts.isPrivate) return normalizeIdList(opts.dmBlacklist).has(sid)
  const gid = normalizeId(opts.groupId)
  const black = normalizeMap(opts.memberBlacklistMap).get(gid) ?? new Set<string>()
  return black.has(sid)
}

/**
 * 入口管理员旁路按角色判定（t10/F3）：提供 admins 名单时（含空数组）完全按名单——
 * 显式接管语义贯通，admin_acct 不在名单即无旁路；未提供 admins 时回落单 admin_acct
 * （迁移 fail-safe，与 acl/roles.ts effectiveRoleLists 的派生规则一致）。
 */
function isAdminSenderForEntry(opts: { admins?: Iterable<unknown> | null; adminAcct?: unknown }, sid: string): boolean {
  if (opts.admins !== undefined && opts.admins !== null) return normalizeIdList(opts.admins).has(sid)
  const admin = normalizeId(opts.adminAcct)
  return Boolean(admin) && sid === admin
}

export function evaluateInbound(opts: {
  isPrivate: boolean
  sender: unknown
  groupId?: unknown
  /** 生效管理员名单（一人一角色，由装配层解析后注入；提供时入口旁路完全按名单）。 */
  admins?: Iterable<unknown> | null
  /** 旧单管理员：仅当未提供 admins 时作入口旁路（迁移 fail-safe）。 */
  adminAcct?: unknown
  dmWhitelist?: Iterable<unknown> | null
  dmBlacklist?: Iterable<unknown> | null
  groupWhitelist?: Iterable<unknown> | null
  groupBlacklist?: Iterable<unknown> | null
  groupIdsLegacy?: Iterable<unknown> | null
  memberWhitelistMap?: Record<string, unknown> | null
  memberBlacklistMap?: Record<string, unknown> | null
  onDirty?: (msg: string) => void
}): AclDecision {
  const sid = normalizeId(opts.sender)
  const groupId = opts.groupId ?? ""
  if (isAdminSenderForEntry(opts, sid)) return ALLOW

  if (opts.isPrivate || isPrivateChat(groupId)) {
    if (personAllowed(opts.sender, {
      whitelist: opts.dmWhitelist, blacklist: opts.dmBlacklist,
      source: "dm", onDirty: opts.onDirty,
    })) return ALLOW
    return DENY_NO_PERM
  }

  const gid = normalizeId(groupId)
  const allowedGroups = effectiveGroupWhitelist(opts.groupWhitelist, opts.groupIdsLegacy)
  const blockedGroups = normalizeIdList(opts.groupBlacklist)
  if (blockedGroups.has(gid)) {
    if (allowedGroups.has(gid)) opts.onDirty?.(`[访问控制] 脏数据：群 ${gid} 同时在白/黑名单，以黑名单为准`)
    return DENY_SILENT
  }
  if (!allowedGroups.has(gid)) return DENY_SILENT

  const [mw, mb] = memberListsForGroup(gid, opts.memberWhitelistMap, opts.memberBlacklistMap)
  if (personAllowed(opts.sender, {
    whitelist: mw, blacklist: mb,
    source: `group:${gid}`, onDirty: opts.onDirty,
  })) return ALLOW
  return DENY_NO_PERM
}

export function applyGlobalBlock(
  person: unknown,
  opts: { dmBlacklist: Iterable<unknown> | null | undefined; memberBlacklistMap: Record<string, unknown> | null | undefined; groupIds?: Iterable<unknown> },
): [string[], Record<string, string[]>] {
  const sid = normalizeId(person)
  const dm = [...new Set([...normalizeIdList(opts.dmBlacklist), ...(sid ? [sid] : [])])].sort()
  const mapping: Record<string, string[]> = {}
  const src = normalizeMap(opts.memberBlacklistMap)
  for (const [k, v] of src) mapping[k] = [...v]
  for (const gid of [...normalizeIdList(opts.groupIds), ...src.keys()]) {
    const cur = new Set(mapping[gid] ?? [])
    if (sid) cur.add(sid)
    mapping[gid] = [...cur].sort()
  }
  return [dm, mapping]
}
