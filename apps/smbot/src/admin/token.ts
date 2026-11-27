import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { timingSafeEqual, randomBytes, createHash } from "node:crypto"
import path from "node:path"

export const TOKEN_ENV = "SMBOT_ADMIN_TOKEN"
export const TOKEN_FILE = "smbot_admin.token"

export function loadOrCreateToken(configDir: string, env: NodeJS.Dict<string> = process.env): string {
  const fromEnv = String(env[TOKEN_ENV] ?? "").trim()
  if (fromEnv) return fromEnv
  mkdirSync(configDir, { recursive: true })
  const file = path.join(configDir, TOKEN_FILE)
  if (existsSync(file)) {
    const value = readFileSync(file, "utf8").trim()
    if (value) return value
  }
  const value = randomBytes(32).toString("base64url")
  writeFileSync(file, value + "\n", { encoding: "utf8", mode: 0o600 })
  return value
}

export function tokenOk(header: string | undefined, expected: string): boolean {
  if (!expected || !header) return false
  const [kind, ...rest] = header.split(" ")
  const value = rest.join(" ").trim()
  if ((kind || "").toLowerCase() !== "bearer" || !value) return false
  const left = Buffer.from(value)
  const right = Buffer.from(expected)
  if (left.length !== right.length) {
    timingSafeEqual(createHash("sha256").update(left).digest(), createHash("sha256").update(right).digest())
    return false
  }
  return timingSafeEqual(left, right)
}
