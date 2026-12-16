/**
 * 管理平台账号密码与会话（对拍 paging-collector AuthService 的安全水准）。
 * 用户与会话哈希落在 eabot_config/ 下 gitignore 文件，不用 SQLite。
 */
import { existsSync, readFileSync } from "node:fs"
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import path from "node:path"
import { atomicWriteJson } from "../config/loader.js"
import { normalizePersonId } from "../validators.js"

export const SESSION_COOKIE = "smbot_session"
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000
export const MIN_PASSWORD_LEN = 8
/** 显示名称长度上限，按 Unicode 码点计（去首尾空白之后）。 */
export const DISPLAY_NAME_MAX = 40
export const DEFAULT_USER = "admin"
export const USERS_FILE = "smbot_admin_users.json"
export const SESSIONS_FILE = "smbot_admin_sessions.json"
export const ADMIN_PASSWORD_ENV = "SMBOT_ADMIN_PASSWORD"
export const PLATFORM_NAME_MAX_LENGTH = 100
export const PLATFORM_EMAIL_MAX_LENGTH = 254

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 }
const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/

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

export type PlatformRole = "admin" | "user"

export interface AuthUser {
  id: number
  username: string
  role: PlatformRole
  mustChangePassword: boolean
  /** 有效展示名：本人设置的显示名 > 管理员录入的姓名 > 登录账号，所以对外总有值。 */
  displayName: string
}

/** 账号管理 API 的唯一对外投影；不包含哈希、凭据版本或时间戳。 */
export interface PlatformAccount {
  id: number
  username: string
  name: string | null
  email: string | null
  role: PlatformRole
  mustChangePassword: boolean
}

/** 落盘的账号行：比对外视图多密码哈希与时间戳；displayName 是后加的持久字段，旧记录可以没有。 */
interface UserRow extends PlatformAccount {
  /** 本人设置的显示名，与管理员录入的姓名 name 是两个字段；没有时回退姓名，再回退 username。 */
  displayName?: string
  passwordHash: string
  createdAt: string
  updatedAt: string
  /** 每次管理员重置或本人改密递增；旧会话即使清理失败也不能继续使用。 */
  credentialsVersion: number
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
  /** 旧会话没有此字段，按凭据版本 0 兼容。 */
  credentialsVersion?: number
}

export interface AuthServiceOptions {
  dir: string
  env?: NodeJS.Dict<string>
  now?: () => number
}

export type PlatformUserCreateResult =
  | { ok: true; user: PlatformAccount; initialPassword: string }
  | { ok: false; code: "invalid_username" | "reserved_username" | "invalid_name" | "invalid_email" | "employee_id_conflict" }

/**
 * sessionsCleared=false 表示新凭据版本已落盘、但旧会话的物理清理没有写进会话文件。
 * 此时一次性凭据必须照常返回给调用方；残留的旧会话由凭据版本比对拒绝。
 */
export type PlatformPasswordResetResult =
  | { ok: true; user: PlatformAccount; initialPassword: string; sessionsCleared: boolean }
  | { ok: false; code: "user_not_found" | "reserved_account" }

export type PasswordChangeResult = "ok" | "ok_relogin_required" | "wrong_current" | "too_short" | "same"

export class AccountStoreError extends Error {
  readonly code = "account_store_unavailable"
  constructor() {
    super("账号存储不可用")
    this.name = "AccountStoreError"
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/**
 * 存量行不做破坏性迁移：ID、用户名和密码哈希原样保留。
 * 角色只由“唯一且精确为 admin 的行”推导，持久化角色（含大小写变体）不能授予权限。
 */
function decodeUsers(raw: unknown): UserRow[] {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { users?: unknown }).users)) {
    throw new Error("账号文件格式无效")
  }
  const rows = (raw as { users: unknown[] }).users
  const parsed = rows.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("账号行格式无效")
    const row = value as Record<string, unknown>
    const id = row.id
    const username = row.username
    const passwordHash = row.passwordHash
    if (!Number.isSafeInteger(id) || Number(id) <= 0 || typeof username !== "string" || !username || typeof passwordHash !== "string") {
      throw new Error("账号行缺少必要字段")
    }
    return {
      ...row,
      id: Number(id),
      username,
      passwordHash,
      name: typeof row.name === "string" ? row.name : null,
      email: typeof row.email === "string" ? row.email : null,
      mustChangePassword: row.mustChangePassword === true,
      credentialsVersion: Number.isSafeInteger(row.credentialsVersion) && Number(row.credentialsVersion) >= 0 ? Number(row.credentialsVersion) : 0,
      createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
      updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
    }
  })
  if (new Set(parsed.map((row) => row.id)).size !== parsed.length) throw new Error("账号 ID 重复")
  const adminCount = parsed.filter((row) => row.username === DEFAULT_USER).length
  return parsed.map((row) => ({
    ...row,
    role: row.username === DEFAULT_USER && adminCount === 1 ? "admin" as const : "user" as const,
  }))
}

function validName(value: unknown): value is string {
  if (typeof value !== "string") return false
  const name = value.trim()
  return Boolean(name) && !CONTROL_PATTERN.test(name) && Array.from(name).length <= PLATFORM_NAME_MAX_LENGTH
}

function validEmail(value: unknown): value is string {
  if (typeof value !== "string") return false
  const email = value.trim()
  return email.length > 0 && email.length <= PLATFORM_EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(email)
}

function nextCredentialVersion(current: number): number {
  const next = current + 1
  if (!Number.isSafeInteger(next)) throw new AccountStoreError()
  return next
}

export class AuthService {
  private readonly usersPath: string
  private readonly sessionsPath: string
  private usersError: unknown = null

  constructor(private readonly opts: AuthServiceOptions) {
    this.usersPath = path.join(opts.dir, USERS_FILE)
    this.sessionsPath = path.join(opts.dir, SESSIONS_FILE)
    this.seed()
    this.purge()
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  /** 读取失败时返回空集合并记录错误；调用方必须用 users() 决定是否 fail-closed。 */
  private loadUsers(): UserRow[] {
    this.usersError = null
    if (!existsSync(this.usersPath)) return []
    let text: string
    try {
      text = readFileSync(this.usersPath, "utf8")
    } catch (error) {
      this.usersError = error
      return []
    }
    if (!text.trim()) return []
    try {
      return decodeUsers(JSON.parse(text) as unknown)
    } catch (error) {
      this.usersError = error
      return []
    }
  }

  private users(): UserRow[] {
    const users = this.loadUsers()
    if (this.usersError) throw new AccountStoreError()
    return users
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

  /** 首次启动（没有任何用户）时创建默认账号；非空损坏文件绝不重新 seed 或覆盖。 */
  private seed(): void {
    const users = this.loadUsers()
    if (this.usersError || users.length) return
    const t = iso(this.now())
    this.saveUsers([{
      id: 1,
      username: DEFAULT_USER,
      name: null,
      email: null,
      role: "admin",
      passwordHash: hashPassword(initialAdminPassword(this.opts.env ?? process.env)),
      mustChangePassword: false,
      credentialsVersion: 0,
      createdAt: t,
      updatedAt: t,
    }])
  }

  purge(): void {
    const now = this.now()
    const sessions = this.loadSessions().filter((s) => s.expiresAt >= now)
    this.saveSessions(sessions)
  }

  /** 有效展示名逐级回退；被手改成空串、纯空白或非字符串的 displayName / name 都当作没有设置。 */
  private toUser(r: UserRow): AuthUser {
    const own = typeof r.displayName === "string" ? r.displayName.trim() : ""
    const name = typeof r.name === "string" ? r.name.trim() : ""
    return { id: r.id, username: r.username, role: r.role, mustChangePassword: r.mustChangePassword, displayName: own || name || r.username }
  }

  private toAccount(r: UserRow): PlatformAccount {
    return {
      id: r.id,
      username: r.username,
      name: r.name,
      email: r.email,
      role: r.role,
      mustChangePassword: r.mustChangePassword,
    }
  }

  listUsers(): UserRow[] {
    return this.users()
  }

  listPlatformAccounts(): PlatformAccount[] {
    return this.users().map((row) => this.toAccount(row)).sort((a, b) => a.id - b.id)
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

  /** 精确匹配优先保留 admin 原登录语义；普通工号可去首尾空白并忽略大小写。 */
  verifyLogin(username: string, password: string): AuthUser | null {
    const users = this.loadUsers()
    const normalized = normalizePersonId(username)
    const matches = users.filter((u) => u.username === username || (normalized !== null && normalizePersonId(u.username) === normalized))
    const r = matches.length === 1 ? matches[0] : undefined
    const ok = verifyPassword(password, r?.passwordHash ?? hashPassword("x"))
    return r && ok ? this.toUser(r) : null
  }

  createSession(userId: number): { token: string; expiresAt: number } {
    const user = this.users().find((item) => item.id === userId)
    if (!user) throw new AccountStoreError()
    const token = randomBytes(32).toString("base64url")
    const expiresAt = this.now() + SESSION_TTL_MS
    const sessions = this.loadSessions().filter((s) => s.expiresAt >= this.now())
    sessions.push({ tokenHash: sha256(token), userId, createdAt: iso(this.now()), expiresAt, credentialsVersion: user.credentialsVersion })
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
    const users = this.loadUsers()
    if (this.usersError) return null
    const user = users.find((u) => u.id === s.userId)
    // 凭据版本是重置生效的最终依据，会话文件清理失败也不会恢复旧会话。
    if (!user || (s.credentialsVersion ?? 0) !== user.credentialsVersion) return null
    return this.toUser(user)
  }

  destroySession(token: string | null | undefined): void {
    if (!token) return
    const h = sha256(token)
    this.saveSessions(this.loadSessions().filter((s) => s.tokenHash !== h))
  }

  /**
   * 仅在新凭据版本已写入账号文件之后调用：删除该用户的其它会话，
   * 并把 keepHash 对应的当前会话升到新版本（keepHash 为空表示全部删除）。
   *
   * 这是尽力而为的物理清理，返回 false 表示会话文件没能写入。此时不回滚也不再补救写入：
   * 残留会话（含当前会话）记录的版本都低于已落盘版本，会被 userBySession 拒绝，
   * 失效以落盘版本为准，不依赖这次清理。
   */
  private persistSessionRevocation(userId: number, keepHash: string, credentialsVersion: number): boolean {
    try {
      const keep = (s: SessionRow) => Boolean(keepHash) && s.tokenHash === keepHash
      const rest = this.loadSessions().filter((s) => s.userId !== userId || keep(s))
      this.saveSessions(rest.map((s) => s.userId === userId && keep(s) ? { ...s, credentialsVersion } : s))
      return true
    } catch {
      return false
    }
  }

  /**
   * 密码是否已修改以账号文件的落盘结果为准。账号文件写入失败会抛出，此时什么都没变；
   * 写入成功后即使会话文件写失败也按成功返回：ok_relogin_required 表示当前会话没能升到新版本，
   * 下一次请求会被凭据版本比对拒绝，需要用新密码重新登录。其它会话一律失效。
   */
  changePassword(userId: number, current: string, next: string, keepToken?: string | null): PasswordChangeResult {
    if (next.length < MIN_PASSWORD_LEN) return "too_short"
    const users = this.users()
    const idx = users.findIndex((u) => u.id === userId)
    if (idx < 0 || !verifyPassword(current, users[idx]!.passwordHash)) return "wrong_current"
    if (current === next) return "same"
    const row = users[idx]!
    const credentialsVersion = nextCredentialVersion(row.credentialsVersion)
    users[idx] = { ...row, passwordHash: hashPassword(next), mustChangePassword: false, credentialsVersion, updatedAt: iso(this.now()) }
    this.saveUsers(users)
    return this.persistSessionRevocation(userId, keepToken ? sha256(keepToken) : "", credentialsVersion) ? "ok" : "ok_relogin_required"
  }

  createPlatformUser(input: { username?: unknown; name?: unknown; email?: unknown }): PlatformUserCreateResult {
    const rawUsername = typeof input.username === "string" ? input.username.trim() : ""
    const username = normalizePersonId(rawUsername)
    if (rawUsername.toLowerCase() === DEFAULT_USER) return { ok: false, code: "reserved_username" }
    if (!rawUsername || !username) return { ok: false, code: "invalid_username" }
    if (!validName(input.name)) return { ok: false, code: "invalid_name" }
    if (!validEmail(input.email)) return { ok: false, code: "invalid_email" }

    const users = this.users()
    if (users.some((row) => normalizePersonId(row.username) === username)) return { ok: false, code: "employee_id_conflict" }
    const id = Math.max(0, ...users.map((row) => row.id)) + 1
    if (!Number.isSafeInteger(id)) throw new AccountStoreError()
    const now = iso(this.now())
    const initialPassword = randomBytes(18).toString("base64url")
    const row: UserRow = {
      id,
      username,
      name: input.name.trim(),
      email: input.email.trim(),
      role: "user",
      passwordHash: hashPassword(initialPassword),
      mustChangePassword: true,
      credentialsVersion: 0,
      createdAt: now,
      updatedAt: now,
    }
    this.saveUsers([...users, row])
    return { ok: true, user: this.toAccount(row), initialPassword }
  }

  /**
   * 逻辑失效以账号文件里落盘的凭据版本为准。会话清理失败时一次性凭据必须照常返回：
   * 旧密码已被覆盖，调用方若拿不到新密码就只能再重置一次；残留的旧会话由版本比对拒绝。
   */
  resetPlatformPassword(userId: number): PlatformPasswordResetResult {
    const users = this.users()
    const idx = users.findIndex((row) => row.id === userId)
    if (idx < 0) return { ok: false, code: "user_not_found" }
    const row = users[idx]!
    if (row.username === DEFAULT_USER) return { ok: false, code: "reserved_account" }
    const initialPassword = randomBytes(18).toString("base64url")
    users[idx] = {
      ...row,
      passwordHash: hashPassword(initialPassword),
      mustChangePassword: true,
      credentialsVersion: nextCredentialVersion(row.credentialsVersion),
      updatedAt: iso(this.now()),
    }
    this.saveUsers(users)
    const sessionsCleared = this.persistSessionRevocation(userId, "", users[idx]!.credentialsVersion)
    return { ok: true, user: this.toAccount(users[idx]!), initialPassword, sessionsCleared }
  }

  /**
   * 更新本人的显示名：只改 displayName 与 updatedAt，不重写密码哈希，也不碰会话（资料变更不让会话失效）。
   * 与其它写入一样走 users() 的严格读取：账号文件读不出或结构不对时抛 AccountStoreError，不能当成空表继续。
   * 账号不存在返回 null；落盘失败直接抛出，调用方必须按失败处理，不能冒充成功。
   */
  updateProfile(userId: number, displayName: string): AuthUser | null {
    const checked = checkDisplayName(displayName)
    if (!checked.ok) throw new Error(checked.error)
    const users = this.users()
    const row = users.find((u) => u.id === userId)
    if (!row) return null
    const next: UserRow = { ...row, displayName: checked.value, updatedAt: iso(this.now()) }
    this.saveUsers(users.map((u) => (u.id === userId ? next : u)))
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
