
/** 可写会话键：一人一场所。只用稳定 ID，比较前去空白并忽略大小写。 */

export type ConvKind = "dm" | "group" | "unknown"

export interface ParsedConvKey {
  kind: ConvKind
  groupId: string
  person: string
  legacy: boolean
}

export function normalizeId(value: unknown): string {
  return String(value ?? "").trim().toLowerCase()
}

export function normalizeIdList(ids: Iterable<unknown> | null | undefined): Set<string> {
  const out = new Set<string>()
  if (!ids) return out
  for (const x of ids) {
    const n = normalizeId(x)
    if (n) out.add(n)
  }
  return out
}

export function isPrivateChat(groupId: unknown): boolean {
  const gid = String(groupId ?? "").trim()
  return !gid || gid === "0"
}

/** 群：group_{群}_{人}；私聊：dm_{人}。切勿写成 group__{人}。 */
export function writableConvKey(groupId: unknown, sender: unknown): string {
  const sid = normalizeId(sender)
  if (isPrivateChat(groupId)) return `dm_${sid}`
  return `group_${normalizeId(groupId)}_${sid}`
}

export function parseConvKey(key: string | null | undefined): ParsedConvKey {
  const k = String(key ?? "").trim()
  if (k.startsWith("dm_")) {
    return { kind: "dm", groupId: "", person: k.slice(3), legacy: false }
  }
  if (k.startsWith("p:")) {
    return { kind: "dm", groupId: "", person: normalizeId(k.slice(2)), legacy: true }
  }
  if (k.startsWith("group_")) {
    const rest = k.slice(6)
    if (!rest.includes("_")) {
      return { kind: "unknown", groupId: "", person: "", legacy: false }
    }
    const idx = rest.indexOf("_")
    const gid = rest.slice(0, idx)
    const person = rest.slice(idx + 1)
    return { kind: "group", groupId: normalizeId(gid), person: normalizeId(person), legacy: false }
  }
  if (k.startsWith("g:")) {
    return { kind: "group", groupId: normalizeId(k.slice(2)), person: "", legacy: true }
  }
  return { kind: "unknown", groupId: "", person: "", legacy: false }
}

export function isDmKey(key: string | null | undefined): boolean {
  return parseConvKey(key).kind === "dm"
}

export function isGroupKey(key: string | null | undefined): boolean {
  return parseConvKey(key).kind === "group"
}

export function groupIdFromKey(key: string | null | undefined): string {
  return parseConvKey(key).groupId
}

export function personIdFromKey(key: string | null | undefined): string {
  return parseConvKey(key).person
}

/** 回复目标：群会话回群，私聊回发送者。 */
export function replyTarget(chatKey: string, sender = ""): string {
  const info = parseConvKey(chatKey)
  if (info.kind === "group" && info.groupId) return info.groupId
  return sender || info.person
}
