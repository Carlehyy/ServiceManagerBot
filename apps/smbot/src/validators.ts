export const DEFAULT_PATTERNS = {
  person: /^[a-zA-Z](?:wx\d+|\d{8})$/,
  group: /^\d{10,}$/,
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
