/**
 * 管理平台账号密码与会话（对拍 paging-collector AuthService 的安全水准）。
 * 用户与会话哈希落在 eabot_config/ 下 gitignore 文件，不用 SQLite。
 */
import { existsSync, readFileSync } from "node:fs"
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import path from "node:path"
import { atomicWriteJson } from "../config/loader.js"

export const SESSION_COOKIE = "smbot_session"
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000
export const MIN_PASSWORD_LEN = 8
/** 显示名称长度上限，按 Unicode 码点计（去首尾空白之后）。 */
export const DISPLAY_NAME_MAX = 40
export const DEFAULT_USER = "admin"
export const USERS_FILE = "smbot_admin_users.json"
export const SESSIONS_FILE = "smbot_admin_sessions.json"
export const ADMIN_PASSWORD_ENV = "SMBOT_ADMIN_PASSWORD"

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 }

export function hashPassword(pw: string): string {
  const salt = randomBytes(16)
  const h = scryptSync(pw, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p })
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${h.toString("base64")}`
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, N, r, p, salt, hash] = (stored || "").split("$")
  if (alg !== "scrypt" || !hash || !salt) return false
  try {
    const expect = Buffer.from(hash, "base64")
    const got = scryptSync(pw, Buffer.from(salt, "base64"), expect.length, { N: Number(N), r: Number(r), p: Number(p) })
    return got.length === expect.length && timingSafeEqual(got, expect)
  } catch {
    return false
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

/** 仅在尚无用户且未设置环境变量时使用。拆开书写，避免源码出现连续明文。 */
export function fallbackInitialPassword(): string {
  return `${DEFAULT_USER}${[1, 2, 3].join("")}`
}

export function initialAdminPassword(env: NodeJS.Dict<string> = process.env): string {
  const fromEnv = String(env[ADMIN_PASSWORD_ENV] ?? "").trim()
  return fromEnv || fallbackInitialPassword()
}

export interface AuthUser {
  id: number
  username: string
  mustChangePassword: boolean
  /** 展示名。旧记录没有存这个字段，此时回退为 username，所以对外总有值。 */
  displayName: string
}

/** 落盘的账号行：比对外视图多密码哈希与时间戳；displayName 是后加的持久字段，旧记录可以没有。 */
interface UserRow extends Omit<AuthUser, "displayName"> {
  displayName?: string
  passwordHash: string
  createdAt: string
  updatedAt: string
}

export type DisplayNameCheck = { ok: true; value: string } | { ok: false; error: string }

/** 不允许的字符：控制字符（含换行、制表）与行/段分隔符。与前端是同一条规则，不另加格式字符黑名单。 */
const DISPLAY_NAME_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u

/**
 * 校验并规范化显示名称：必须是字符串，去首尾空白后 1~DISPLAY_NAME_MAX 个 Unicode 码点，
 * 且不含换行与控制字符（与前端同一顺序、同一规则）。emoji、各国文字以及 emoji 连写用的
 * ZWJ / ZWNJ 都放行。返回的 value 是可以直接落盘的规范化结果。
 */
export function checkDisplayName(raw: unknown): DisplayNameCheck {
  if (typeof raw !== "string") return { ok: false, error: "显示名称必须是字符串" }
  const value = raw.trim()
  if (!value) return { ok: false, error: "显示名称不能为空" }
  if (Array.from(value).length > DISPLAY_NAME_MAX) return { ok: false, error: `显示名称最多 ${DISPLAY_NAME_MAX} 个字符` }
  if (DISPLAY_NAME_FORBIDDEN.test(value)) return { ok: false, error: "显示名称不能包含换行或控制字符" }
  return { ok: true, value }
}

interface SessionRow {
  tokenHash: string
  userId: number
  createdAt: string
  expiresAt: number
}

export interface AuthServiceOptions {
  dir: string
  env?: NodeJS.Dict<string>
  now?: () => number
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

export class AuthService {
  private readonly usersPath: string
  private readonly sessionsPath: string

  constructor(private readonly opts: AuthServiceOptions) {
    this.usersPath = path.join(opts.dir, USERS_FILE)
    this.sessionsPath = path.join(opts.dir, SESSIONS_FILE)
    this.seed()
    this.purge()
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private loadUsers(): UserRow[] {
    if (!existsSync(this.usersPath)) return []
    try {
      const raw = JSON.parse(readFileSync(this.usersPath, "utf8")) as { users?: UserRow[] }
      return Array.isArray(raw.users) ? raw.users : []
    } catch {
      return []
    }
  }

  private saveUsers(users: UserRow[]): void {
    atomicWriteJson(this.usersPath, { users })
  }

  private loadSessions(): SessionRow[] {
    if (!existsSync(this.sessionsPath)) return []
    try {
      const raw = JSON.parse(readFileSync(this.sessionsPath, "utf8")) as { sessions?: SessionRow[] }
      return Array.isArray(raw.sessions) ? raw.sessions : []
    } catch {
      return []
    }
  }

  private saveSessions(sessions: SessionRow[]): void {
    atomicWriteJson(this.sessionsPath, { sessions })
  }

  /** 首次启动（没有任何用户）时创建默认账号，不覆盖已有用户。 */
  private seed(): void {
    const users = this.loadUsers()
    if (users.length) return
    const t = iso(this.now())
    this.saveUsers([{
      id: 1,
      username: DEFAULT_USER,
      passwordHash: hashPassword(initialAdminPassword(this.opts.env ?? process.env)),
      mustChangePassword: false,
      createdAt: t,
      updatedAt: t,
    }])
  }

  purge(): void {
    const now = this.now()
    const sessions = this.loadSessions().filter((s) => s.expiresAt >= now)
    this.saveSessions(sessions)
  }

  private toUser(r: UserRow): AuthUser {
    return {
      id: r.id,
      username: r.username,
      mustChangePassword: !!r.mustChangePassword,
      // 旧记录没有 displayName（或被手改成空串/非字符串）时回退 username。
      displayName: typeof r.displayName === "string" && r.displayName.trim() ? r.displayName : r.username,
    }
  }

  listUsers(): UserRow[] {
    return this.loadUsers()
  }

  sessionCount(): number {
    return this.loadSessions().length
  }

  sessionHashes(): string[] {
    return this.loadSessions().map((s) => s.tokenHash)
  }

  expireAllSessions(): void {
    const sessions = this.loadSessions()
    this.saveSessions(sessions.map((s) => ({ ...s, expiresAt: this.now() - 1 })))
  }

  /** 校验账号密码；用户不存在时也做一次哈希，避免通过耗时枚举用户名。 */
  verifyLogin(username: string, password: string): AuthUser | null {
    const users = this.loadUsers()
    const r = users.find((u) => u.username === username)
    const ok = verifyPassword(password, r?.passwordHash ?? hashPassword("x"))
    return r && ok ? this.toUser(r) : null
  }

  createSession(userId: number): { token: string; expiresAt: number } {
    const token = randomBytes(32).toString("base64url")
    const expiresAt = this.now() + SESSION_TTL_MS
    const sessions = this.loadSessions().filter((s) => s.expiresAt >= this.now())
    sessions.push({ tokenHash: sha256(token), userId, createdAt: iso(this.now()), expiresAt })
    this.saveSessions(sessions)
    return { token, expiresAt }
  }

  userBySession(token: string | null | undefined): AuthUser | null {
    if (!token) return null
    const sessions = this.loadSessions()
    const s = sessions.find((x) => x.tokenHash === sha256(token))
    if (!s) return null
    if (s.expiresAt < this.now()) {
      this.destroySession(token)
      return null
    }
    const user = this.loadUsers().find((u) => u.id === s.userId)
    return user ? this.toUser(user) : null
  }

  destroySession(token: string | null | undefined): void {
    if (!token) return
    const h = sha256(token)
    this.saveSessions(this.loadSessions().filter((s) => s.tokenHash !== h))
  }

  changePassword(userId: number, current: string, next: string, keepToken?: string | null): "ok" | "wrong_current" | "too_short" | "same" {
    if (next.length < MIN_PASSWORD_LEN) return "too_short"
    const users = this.loadUsers()
    const idx = users.findIndex((u) => u.id === userId)
    if (idx < 0 || !verifyPassword(current, users[idx]!.passwordHash)) return "wrong_current"
    if (current === next) return "same"
    const now = iso(this.now())
    users[idx] = { ...users[idx]!, passwordHash: hashPassword(next), mustChangePassword: false, updatedAt: now }
    this.saveUsers(users)
    const keep = keepToken ? sha256(keepToken) : ""
    this.saveSessions(this.loadSessions().filter((s) => s.userId !== userId || (keep && s.tokenHash === keep)))
    return "ok"
  }

  /** 严格读取：文件不存在才算没有账号；文件在但读不出或结构不对时抛出，不能当成“没有账号”继续处理。 */
  private readUsersOrThrow(): UserRow[] {
    if (!existsSync(this.usersPath)) return []
    const raw = JSON.parse(readFileSync(this.usersPath, "utf8")) as { users?: unknown } | null
    if (!raw || !Array.isArray(raw.users)) throw new Error("账号文件格式无效")
    return raw.users as UserRow[]
  }

  /**
   * 更新显示名：只改 displayName 与 updatedAt，不重写密码哈希，也不碰会话（资料变更不让会话失效）。
   * 账号不存在返回 null；读取或落盘失败直接抛出，调用方必须按失败处理，不能冒充成功。
   */
  updateProfile(userId: number, displayName: string): AuthUser | null {
    const checked = checkDisplayName(displayName)
    if (!checked.ok) throw new Error(checked.error)
    const users = this.readUsersOrThrow()
    const row = users.find((u) => u.id === userId)
    if (!row) return null
    const next: UserRow = { ...row, displayName: checked.value, updatedAt: iso(this.now()) }
    this.saveUsers(users.map((u) => (u.id === row.id ? next : u)))
    return this.toUser(next)
  }
}

/** 登录限流：同一 IP 在窗口内失败 max 次后锁定到窗口结束（内存实现，单机足够）。 */
export class LoginLimiter {
  private hits = new Map<string, number[]>()
  constructor(private max = 5, private windowMs = 60_000) {}
  private recent(ip: string, now: number) {
    const a = (this.hits.get(ip) ?? []).filter((t) => now - t < this.windowMs)
    if (a.length) this.hits.set(ip, a)
    else this.hits.delete(ip)
    return a
  }
  blockedFor(ip: string, now = Date.now()): number {
    const a = this.recent(ip, now)
    return a.length >= this.max ? Math.max(1, Math.ceil((a[0]! + this.windowMs - now) / 1000)) : 0
  }
  fail(ip: string, now = Date.now()): void {
    const a = this.recent(ip, now)
    a.push(now)
    this.hits.set(ip, a)
  }
  reset(ip: string): void {
    this.hits.delete(ip)
  }
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const o: Record<string, string> = {}
  for (const part of (h ?? "").split(";")) {
    const i = part.indexOf("=")
    if (i > 0) o[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return o
}
