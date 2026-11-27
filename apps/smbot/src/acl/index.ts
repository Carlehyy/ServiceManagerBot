
/** 按消息来源的访问控制（私聊名单 / 群名单 / 群内人员名单）。 */
import { isPrivateChat, normalizeId, normalizeIdList } from "../session/keys.js"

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
  return errors
}

function personAllowed(
  person: unknown,
  opts: { whitelist: Iterable<unknown> | null | undefined; blacklist: Iterable<unknown> | null | undefined; adminAcct: unknown; source?: string; onDirty?: (msg: string) => void },
): boolean {
  const sid = normalizeId(person)
  const admin = normalizeId(opts.adminAcct)
  if (admin && sid === admin) return true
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

export function evaluateInbound(opts: {
  isPrivate: boolean
  sender: unknown
  groupId?: unknown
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
  const admin = normalizeId(opts.adminAcct)
  const groupId = opts.groupId ?? ""
  if (admin && sid === admin) return ALLOW

  if (opts.isPrivate || isPrivateChat(groupId)) {
    if (personAllowed(opts.sender, {
      whitelist: opts.dmWhitelist, blacklist: opts.dmBlacklist,
      adminAcct: opts.adminAcct, source: "dm", onDirty: opts.onDirty,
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
    whitelist: mw, blacklist: mb, adminAcct: opts.adminAcct,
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
