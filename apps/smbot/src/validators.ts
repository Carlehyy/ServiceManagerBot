import { normalizeId } from "./session/keys.js"

const EMPLOYEE_ID = /^(?:[a-z]00\d{6}|ew3\d{7}|6\d{7}|wx\d{6})$/
const GROUP_ID = /^\d{9,32}$/

/** 授权只认完整工号；网关账号包装由协议解析层处理。 */
export function normalizePersonId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const id = normalizeId(value)
  return EMPLOYEE_ID.test(id) ? id : null
}

export function normalizeGroupId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const id = value.trim()
  return GROUP_ID.test(id) ? id : null
}

export const DEFAULT_PATTERNS = {
  // 旧工具的格式检查保留历史账号形态，不作为新版授权依据。
  person: /^(?:[a-z](?:wx\d+|\d{8})|ew3\d{7}|6\d{7}|wx\d{6})$/i,
  group: GROUP_ID,
}

export function accountKind(
  account: string,
  patterns?: { person?: RegExp | string; group?: RegExp | string },
): "person" | "group" | null {
  const acct = (account || "").trim()
  if (!acct) return null
  const person = compile(patterns?.person ?? DEFAULT_PATTERNS.person)
  const group = compile(patterns?.group ?? DEFAULT_PATTERNS.group)
  if (person.test(acct)) return "person"
  if (group.test(acct)) return "group"
  return null
}

export function validAccount(
  account: string,
  patterns?: { person?: RegExp | string; group?: RegExp | string },
): boolean {
  return accountKind(account, patterns) !== null
}

function compile(p: RegExp | string): RegExp {
  return typeof p === "string" ? new RegExp(p) : p
}
