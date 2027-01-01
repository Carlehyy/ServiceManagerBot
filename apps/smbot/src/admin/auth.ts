/**
 * 管理平台账号、角色与会话（对拍 paging-collector AuthService 的安全水准）。
 * 用户与会话哈希落在 eabot_config/ 下 gitignore 文件，不用 SQLite。
 *
 * 身份模型：
 * - 每个账号持久化 role（admin / user）。角色只认文件里显式落盘的值；存量没有角色的行只做一次迁移：
 *   唯一且精确为 admin 的行迁为 admin，其余一律是 user。无角色不等于管理者。
 * - 管理员只有系统保留的 admin 一个：创建接口一律出普通成员，显式要求 admin 被拒绝（createPlatformUser）。
 *   旧数据里已是 admin 的行照旧有效，不自动降级。
 * - 会话绑定账号 ID 与凭据版本（credentialsVersion）。改密、重置、停用、启用都会推进版本，
 *   旧会话即使没能从会话文件里清掉，也会因版本不符被拒绝。
 * - 停用的账号不能登录、不能建会话；对外的账号管理接口只返回不含哈希与版本的投影。
 * - 首次种入的管理员：只有回退到公开默认口令（未配置 SMBOT_ADMIN_PASSWORD）时才必须首次登录改密；
 *   显式配置了口令则不强制。该标记只在种入时写入，已存在的账号记录不会被改写。
 */
import type { MemberAvatarRef } from "./profile-avatar-contract.js"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import path from "node:path"
import type { FastifyRequest } from "fastify"
import { atomicWriteJson } from "../config/loader.js"
import { log } from "../logger.js"
import { normalizePersonId } from "../validators.js"
import { commitAvatar, storedAvatar, type AvatarChange, type StoredAvatar } from "./profile-avatar.js"
import { tokenOk } from "./token.js"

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

declare module "fastify" {
  interface FastifyRequest {
    /** 当前 Cookie 会话对应的账号；没有有效会话（含仅凭 Bearer）时为 null。 */
    authUser: AuthUser | null
    /** 当前会话令牌原文，仅在请求处理期间使用；不得写入日志、审计或响应。 */
    sessionToken: string | null
    /** 请求是否携带有效的全局管理 Bearer；由管理路由的全局钩子或 platformUserAccess 写入。 */
    adminBearer: boolean
  }
}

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

/**
 * 初始口令是否由部署方显式配置。
 * 未配置时只能回退到公开的默认口令：这种情况下首次种入的管理员必须首次登录改密；
 * 显式配置了口令则保持既有契约（不强制）。
 */
export function hasConfiguredInitialPassword(env: NodeJS.Dict<string> = process.env): boolean {
  return Boolean(String(env[ADMIN_PASSWORD_ENV] ?? "").trim())
}

export type PlatformRole = "admin" | "user"

const PLATFORM_ROLES: readonly PlatformRole[] = ["admin", "user"]

export function isPlatformRole(value: unknown): value is PlatformRole {
  return PLATFORM_ROLES.includes(value as PlatformRole)
}

/** 已登录的账号身份。role 必有：存量无角色的行在读取时按迁移规则补齐，不会出现“无角色即管理者”。 */
export interface AuthUser {
  id: number
  username: string
  role: PlatformRole
  mustChangePassword: boolean
  /** 有效展示名：本人设置的显示名 > 管理员录入的姓名 > 登录账号，所以对外总有值。 */
  displayName: string
  avatar?: StoredAvatar
}

/** 账号管理 API 的唯一对外投影；不包含哈希、凭据版本或时间戳。 */
export interface PlatformAccount {
  avatarRef?: MemberAvatarRef
  id: number
  username: string
  name: string | null
  email: string | null
  role: PlatformRole
  mustChangePassword: boolean
  enabled: boolean
}

/** 落盘的账号行：比对外视图多密码哈希与时间戳；displayName 是后加的持久字段，旧记录可以没有。 */
interface UserRow extends PlatformAccount {
  /** 本人设置的显示名，与管理员录入的姓名 name 是两个字段；没有时回退姓名，再回退 username。 */
  displayName?: string
  avatar?: StoredAvatar
  passwordHash: string
  createdAt: string
  updatedAt: string
  /** 每次管理员重置、停用启用或本人改密递增；旧会话即使清理失败也不能继续使用。 */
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
  accountStamp?: string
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
  | { ok: false; code: "invalid_username" | "reserved_username" | "invalid_name" | "invalid_email" | "invalid_role" | "reserved_role" | "employee_id_conflict" }

/**
 * sessionsCleared=false 表示新凭据版本已落盘、但旧会话的物理清理没有写进会话文件。
 * 此时一次性凭据必须照常返回给调用方；残留的旧会话由凭据版本比对拒绝。
 */
export type PlatformPasswordResetResult =
  | { ok: true; user: PlatformAccount; initialPassword: string; sessionsCleared: boolean }
  | { ok: false; code: "user_not_found" | "reserved_account" }

export type PlatformUserEnableResult =
  | { ok: true; user: PlatformAccount; changed: boolean; sessionsCleared: boolean }
  | { ok: false; code: "user_not_found" | "reserved_account" | "self_disable" | "last_admin" }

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

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * 存量行不做破坏性迁移：ID、用户名和密码哈希原样保留。
 * 角色只认显式落盘的 admin / user；没有有效角色的行走一次性迁移规则：
 * 唯一且精确为 admin 的行得到 admin，其余一律 user（含大小写变体、拼写错误的值）。
 */
function decodeUsers(raw: unknown): { users: UserRow[]; roleUnpersisted: boolean } {
  if (!isRecordObject(raw) || !Array.isArray(raw.users)) throw new Error("账号文件格式无效")
  const parsed = (raw.users as unknown[]).map((value, index) => {
    if (!isRecordObject(value)) throw new Error(`第 ${index + 1} 行账号格式无效`)
    const id = value.id
    const username = value.username
    const passwordHash = value.passwordHash
    if (!Number.isSafeInteger(id) || Number(id) <= 0 || typeof username !== "string" || !username || typeof passwordHash !== "string") {
      throw new Error(`第 ${index + 1} 行账号缺少必要字段`)
    }
    const version = value.credentialsVersion
    return {
      id: Number(id),
      username,
      passwordHash,
      name: typeof value.name === "string" ? value.name : null,
      email: typeof value.email === "string" ? value.email : null,
      displayName: typeof value.displayName === "string" ? value.displayName : undefined,
      avatar: value.avatar === undefined ? undefined : storedAvatar.safeParse(value.avatar).data,
      persistedRole: value.role,
      role: "user" as PlatformRole,
      mustChangePassword: value.mustChangePassword === true,
      enabled: value.enabled !== false,
      credentialsVersion: Number.isSafeInteger(version) && Number(version) >= 0 ? Number(version) : 0,
      createdAt: typeof value.createdAt === "string" ? value.createdAt : "",
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
    }
  })
  if (new Set(parsed.map((row) => row.id)).size !== parsed.length) throw new Error("账号 ID 重复")
  const defaultAdmins = parsed.filter((row) => row.username === DEFAULT_USER).length
  let roleUnpersisted = false
  const users = parsed.map(({ persistedRole, ...row }) => {
    if (isPlatformRole(persistedRole)) return { ...row, role: persistedRole }
    roleUnpersisted = true
    return { ...row, role: row.username === DEFAULT_USER && defaultAdmins === 1 ? "admin" as const : "user" as const }
  })
  return { users, roleUnpersisted }
}

function memberOwner(row: Pick<UserRow, "username" | "createdAt">) {
  return JSON.stringify([row.username, row.createdAt])
}

// Offline enrollment must not seed an admin, migrate roles, or purge actual sessions.
export function readMemberIdentities(dir: string) {
  const { users, roleUnpersisted } = decodeUsers(JSON.parse(readFileSync(path.join(dir, USERS_FILE), "utf8")))
  if (roleUnpersisted || new Set(users.map(u => u.username)).size !== users.length) throw new AccountStoreError()
  return users.filter(u => u.role === "user" && u.enabled && !u.mustChangePassword && u.createdAt.trim())
    .map(u => ({ id: u.id, username: u.username, owner: memberOwner(u) }))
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

function memberAvatar(row: UserRow, viewerId?: number): MemberAvatarRef | undefined {
  if (!row.enabled || row.role !== "user" || row.mustChangePassword) return undefined
  if (row.id === viewerId) return "self"
  return row.avatar?.value === "custom" ? `photo:${row.avatar.revision}` : row.avatar?.value ?? undefined
}

export class AuthService {
  private readonly usersPath: string
  private readonly sessionsPath: string
  private usersError: unknown = null
  private roleUnpersisted = false
  private ownerCache: { stamp: string; ids: Set<number>; members: Map<number, number> } | null = null

  constructor(private readonly opts: AuthServiceOptions) {
    this.usersPath = path.join(opts.dir, USERS_FILE)
    this.sessionsPath = path.join(opts.dir, SESSIONS_FILE)
    this.seed()
    this.persistRoles()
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
      const decoded = decodeUsers(JSON.parse(text) as unknown)
      this.roleUnpersisted = decoded.roleUnpersisted
      return decoded.users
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
    this.ownerCache = null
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

  /**
   * 首次启动（没有任何用户）时创建默认账号；非空损坏文件绝不重新 seed 或覆盖。
   * 回退到公开默认口令（未配置 SMBOT_ADMIN_PASSWORD）种入的管理员必须首次登录改密，
   * 否则任何知道默认口令的人都能直接拿到管理员能力。只在种入时决定，已存在的账号记录不会被改写。
   */
  private seed(): void {
    const users = this.loadUsers()
    if (this.usersError || users.length) return
    const t = iso(this.now())
    const env = this.opts.env ?? process.env
    this.saveUsers([{
      id: 1,
      username: DEFAULT_USER,
      name: null,
      email: null,
      role: "admin",
      enabled: true,
      passwordHash: hashPassword(initialAdminPassword(env)),
      mustChangePassword: !hasConfiguredInitialPassword(env),
      credentialsVersion: 0,
      createdAt: t,
      updatedAt: t,
    }])
  }

  /**
   * 存量账号的角色迁移：把读取时推导出的角色真正落盘，之后的角色只认文件里的值。
   * 只补字段，ID、用户名、哈希原样保留；回写失败不阻断启动，本次运行继续按同一规则推导。
   */
  private persistRoles(): void {
    if (!this.roleUnpersisted) return
    const users = this.loadUsers()
    if (this.usersError || !this.roleUnpersisted || users.length === 0) return
    try {
      this.saveUsers(users)
      this.roleUnpersisted = false
      log("账号", `已为 ${users.length} 个存量账号写入持久化角色`)
    } catch {
      log("账号", "存量账号的角色回写失败；本次运行按读取时推导的角色判定")
    }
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
    return { id: r.id, username: r.username, role: r.role, mustChangePassword: r.mustChangePassword, displayName: own || name || r.username,
      ...(r.avatar && { avatar: r.avatar }) }
  }

  private toAccount(r: UserRow): PlatformAccount {
    return {
      id: r.id,
      username: r.username,
      name: r.name,
      email: r.email,
      role: r.role,
      mustChangePassword: r.mustChangePassword,
      enabled: r.enabled,
    }
  }

  /** 全部已登记账号（含停用）。调用方若把账号当作“仍然有效”的依据，必须同时检查 enabled。 */
  listUsers(): UserRow[] {
    return this.users()
  }

  listPlatformAccounts(viewerId?: number): PlatformAccount[] {
    return this.users().map(row => {
      const account = this.toAccount(row)
      if (viewerId !== undefined) account.avatarRef = memberAvatar(row, viewerId)
      return account
    }).sort((a, b) => a.id - b.id)
  }

  memberAvatarRefs(viewerId: number): Map<number, MemberAvatarRef> {
    const refs = new Map<number, MemberAvatarRef>()
    for (const row of this.users()) {
      const ref = memberAvatar(row, viewerId)
      if (ref) refs.set(row.id, ref)
    }
    return refs
  }

  memberPhotoOwner(revision: string) {
    const row = this.users().find(r => memberAvatar(r) === "photo:" + revision)
    return row?.avatar ? { id: row.id, avatar: row.avatar } : null
  }

  /**
   * 批量解析账号 id 的对外展示名（与登录会话里的 displayName 同一回退规则：显示名 > 姓名 > 账号）。
   * 只返回展示名，不暴露密码哈希、邮箱等内部字段；账号存储不可用时返回空表，由调用方显示通用称呼。
   */
  memberDisplayNames(userIds: Iterable<number>): Map<number, string> {
    const wanted = new Set(userIds)
    const names = new Map<number, string>()
    if (wanted.size === 0) return names
    try {
      for (const row of this.users()) {
        if (wanted.has(row.id)) names.set(row.id, this.toUser(row).displayName)
      }
    } catch { /* 账号存储不可用时由调用方显示通用称呼，不影响资源读取 */ }
    return names
  }

  /** 个人目录与离线核验都必须能区分同名重建的账号。 */
  workspaceIdentity(id: number) {
    const row = this.users().find(user => user.id === id)
    return row?.enabled && row.role === "user" && !row.mustChangePassword && row.createdAt.trim()
      ? memberOwner(row) : undefined
  }

  /** 仅供个人插件的服务端归属和授权检查使用。 */
  pluginIdentity(id: number) {
    const row = this.users().find(user => user.id === id)
    if (!row?.enabled || row.role !== "user" || row.mustChangePassword) return null
    return { id, owner: memberOwner(row), credentialsVersion: row.credentialsVersion }
  }

  /** 专用凭据签发与调用时实时重查；不返回密码哈希或任何会话信息。 */
  activeCredentialStamp(userId: number): { id: number; credentialsVersion: number } | null {
    const row = this.users().find((user) => user.id === userId)
    if (!row?.enabled || row.mustChangePassword) return null
    return { id: row.id, credentialsVersion: row.credentialsVersion }
  }

  /** 指定账号是否处于启用状态；账号不存在或存储不可用时为 false。 */
  isAccountEnabled(userId: number): boolean {
    return this.users().find((row) => row.id === userId)?.enabled === true
  }

  /**
   * 某账号是否为“仍可用的管理员”（角色 admin 且已启用）。供高频轮询的资源归属判定使用：
   * 按账号文件的元数据缓存解析结果，文件被改写（含本进程写入）后自动失效。
   * 账号文件缺失或不可读时按“没有可用管理员”处理（fail-closed）。
   *
   * 读取失败的结果绝不写入缓存：文件元数据不变时下一次调用必须重读，
   * 否则一次瞬时读失败会让共享助手被永久拒绝，直到账号文件再次变化。
   */
  isAdminOwner(ownerId: number): boolean {
    return this.owners()?.ids.has(ownerId) ?? false
  }

  /** 持续接入的通道仅接受已完成改密的普通成员。与管理员归属共用文件版本，热路径不重复解析账号文件。 */
  channelOwnerVersion(ownerId: number): number | undefined {
    return this.owners()?.members.get(ownerId)
  }

  private owners() {
    let stamp: string
    try {
      const st = statSync(this.usersPath)
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    } catch {
      this.ownerCache = null
      return null
    }
    if (this.ownerCache?.stamp === stamp) return this.ownerCache
    const ids = new Set<number>()
    const members = new Map<number, number>()
    try {
      for (const row of this.users()) {
        if (!row.enabled) continue
        if (row.role === "admin") ids.add(row.id)
        if (row.role === "user" && !row.mustChangePassword) members.set(row.id, row.credentialsVersion)
      }
    } catch {
      // 存储不可用：本次按空集处理，并丢弃旧缓存；不写入本次结果，下一次调用重读。
      this.ownerCache = null
      return null
    }
    this.ownerCache = { stamp, ids, members }
    return this.ownerCache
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

  /**
   * 登录校验。精确匹配优先保留 admin 的原登录语义；普通工号可去首尾空白并忽略大小写。
   * 密码正确但账号已停用时返回 disabled，由接口层给出明确提示；存储不可读时一律视为失败。
   */
  verifyLoginState(username: string, password: string): { status: "ok"; user: AuthUser } | { status: "disabled" } | null {
    const users = this.loadUsers()
    const normalized = normalizePersonId(username)
    const matches = users.filter((u) => u.username === username || (normalized !== null && normalizePersonId(u.username) === normalized))
    const r = matches.length === 1 ? matches[0] : undefined
    // 用户不存在或重名时也做一次哈希，避免通过耗时枚举用户名。
    const ok = verifyPassword(password, r?.passwordHash ?? hashPassword("x"))
    if (!r || !ok) return null
    return r.enabled ? { status: "ok", user: this.toUser(r) } : { status: "disabled" }
  }

  verifyLogin(username: string, password: string): AuthUser | null {
    const result = this.verifyLoginState(username, password)
    return result?.status === "ok" ? result.user : null
  }

  createSession(userId: number): { token: string; expiresAt: number } {
    const user = this.users().find((item) => item.id === userId)
    if (!user) throw new AccountStoreError()
    if (!user.enabled) throw new Error("账号已停用，不能创建会话")
    const token = randomBytes(32).toString("base64url")
    const expiresAt = this.now() + SESSION_TTL_MS
    const sessions = this.loadSessions().filter((s) => s.expiresAt >= this.now())
    sessions.push({ tokenHash: sha256(token), userId, createdAt: iso(this.now()), expiresAt,
      accountStamp: sha256(memberOwner(user)), credentialsVersion: user.credentialsVersion })
    this.saveSessions(sessions)
    return { token, expiresAt }
  }

  userBySession(token: string | null | undefined): AuthUser | null {
    if (!token) return null
    const sessions = this.loadSessions()
    const tokenHash = sha256(token)
    const s = sessions.find((x) => x.tokenHash === tokenHash)
    if (!s) return null
    if (s.expiresAt < this.now()) {
      this.destroySession(token)
      return null
    }
    const users = this.loadUsers()
    if (this.usersError) return null
    const user = users.find((u) => u.id === s.userId)
    // 凭据版本是失效的最终依据，会话文件清理失败也不会恢复旧会话；停用的账号同样没有会话身份。
    if (!user || !user.enabled || (s.credentialsVersion ?? 0) !== user.credentialsVersion) return null
    // Do not transfer a session to a recreated account, even with the same ID and credential version.
    if (s.accountStamp !== undefined ? s.accountStamp !== sha256(memberOwner(user))
      : user.createdAt && !(Date.parse(s.createdAt) >= Date.parse(user.createdAt))) return null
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

  /**
   * 成员账号的工号即登录名。创建一律是普通成员（role 缺省或显式为 user）：管理员只有系统保留的 admin 一个，
   * 显式要求 admin 拒绝（reserved_role），其它取值也拒绝而不是静默降级。角色随账号落盘，是此后授权的唯一依据
   * （不从用户名推断）；存量数据里已是 admin 的行照旧有效，不在这里改写。
   */
  createPlatformUser(input: { username?: unknown; name?: unknown; email?: unknown; role?: unknown }): PlatformUserCreateResult {
    const rawUsername = typeof input.username === "string" ? input.username.trim() : ""
    const username = normalizePersonId(rawUsername)
    if (rawUsername.toLowerCase() === DEFAULT_USER) return { ok: false, code: "reserved_username" }
    if (!rawUsername || !username) return { ok: false, code: "invalid_username" }
    if (!validName(input.name)) return { ok: false, code: "invalid_name" }
    if (!validEmail(input.email)) return { ok: false, code: "invalid_email" }
    const role = input.role === undefined ? "user" : input.role
    if (role !== "admin" && role !== "user") return { ok: false, code: "invalid_role" }
    if (role === "admin") return { ok: false, code: "reserved_role" }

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
      role,
      enabled: true,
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
   * 内置 admin 为保留账号，不在这里重置（本人通过改密接口修改），避免唯一的管理入口被他人接管。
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

  /** 只更新本人提交的字段。头像单独修改时保留显示名的逐级回退，不把姓名固化到账号中。 */
  updateProfile(userId: number, displayName?: string, avatar?: { dir: string; change: AvatarChange }): AuthUser | null {
    const checked = displayName === undefined && avatar ? undefined : checkDisplayName(displayName)
    if (checked && !checked.ok) throw new Error(checked.error)
    const users = this.users()
    const row = users.find((u) => u.id === userId)
    if (!row) return null
    if (checked) row.displayName = checked.value
    row.updatedAt = iso(this.now())
    if (avatar) {
      commitAvatar(avatar.dir, row.id, row.avatar, avatar.change, next => {
        row.avatar = next
        this.saveUsers(users)
      })
    } else this.saveUsers(users)
    return this.toUser(row)
  }

  /**
   * 停用 / 启用。两次都推进凭据版本：停用让现有会话立即失效，启用让停用前的旧会话不能复活。
   * 最后管理员保护（最小实现）：内置 admin 不可停用；不能停用当前登录的账号；停用后必须仍有启用的管理员。
   * 创建接口已不再出管理员，后两条只对旧数据里已是 admin 的账号有意义。
   */
  setPlatformUserEnabled(userId: number, enabled: boolean, actorId: number): PlatformUserEnableResult {
    const users = this.users()
    const idx = users.findIndex((row) => row.id === userId)
    if (idx < 0) return { ok: false, code: "user_not_found" }
    const row = users[idx]!
    if (row.enabled === enabled) return { ok: true, user: this.toAccount(row), changed: false, sessionsCleared: true }
    if (!enabled) {
      if (row.username === DEFAULT_USER) return { ok: false, code: "reserved_account" }
      if (row.id === actorId) return { ok: false, code: "self_disable" }
      const enabledAdmins = users.filter((item) => item.role === "admin" && item.enabled).length
      if (row.role === "admin" && enabledAdmins <= 1) return { ok: false, code: "last_admin" }
    }
    users[idx] = { ...row, enabled, credentialsVersion: nextCredentialVersion(row.credentialsVersion), updatedAt: iso(this.now()) }
    this.saveUsers(users)
    const sessionsCleared = this.persistSessionRevocation(userId, "", users[idx]!.credentialsVersion)
    return { ok: true, user: this.toAccount(users[idx]!), changed: true, sessionsCleared }
  }
}

/** 角色判定只认显式的 admin；缺字段、大小写变体或未知值都不算管理员。 */
export function isAdminUser(user: { role?: unknown } | null | undefined): boolean {
  return user?.role === "admin"
}

/** 登录会话不能作为“已生效成员”使用的原因；null 表示可用。 */
export type PlatformDenial = "login_required" | "password_change_required" | "bearer_only"

/** 一次请求的账号身份摘要。供各路由做服务端授权，前端的角色展示不作为依据。 */
export interface PlatformAccess {
  /** 登录会话的账号；仅 Bearer 或未登录时为 null。 */
  user: AuthUser | null
  /** 账号 ID，即资源 ownerId；没有账号身份时为 null。 */
  userId: number | null
  role: PlatformRole | null
  /** 账号角色是否为管理员（不看首次改密状态）。 */
  isAdmin: boolean
  /** 仅凭全局管理 Bearer 通过，没有账号身份。 */
  bearer: boolean
  /** 具备全局管理能力：已完成首次改密的管理员会话，或全局 Bearer。 */
  canManage: boolean
  mustChangePassword: boolean
  denial: PlatformDenial | null
}

export interface PlatformAccessDeps {
  auth: AuthService
  /** 全局管理 Bearer 令牌，只用于识别“仅 Bearer”的请求。 */
  token: string
}

function describeAccess(user: AuthUser | null, bearer: boolean): PlatformAccess {
  const isAdmin = isAdminUser(user)
  const mustChangePassword = user?.mustChangePassword === true
  return {
    user,
    userId: user?.id ?? null,
    role: user?.role ?? null,
    isAdmin,
    bearer,
    canManage: (isAdmin && !mustChangePassword) || bearer,
    mustChangePassword,
    denial: user ? (mustChangePassword ? "password_change_required" : null) : bearer ? "bearer_only" : "login_required",
  }
}

/**
 * 读取当前请求的账号身份（服务端授权的唯一入口）。
 *
 * - 不传 deps：读全局 preHandler 已填充的 req.authUser / req.adminBearer，只能在 preHandler 与 handler 阶段使用
 *   （路由级 onRequest 早于全局钩子，此时两者还是初始值）。
 * - 传 deps：按 Cookie 实时重查会话并回填 req.sessionToken / req.authUser / req.adminBearer，任何钩子阶段都能用。
 */
export function platformUserAccess(req: FastifyRequest, deps?: PlatformAccessDeps): PlatformAccess {
  if (deps) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    const user = deps.auth.userBySession(token)
    const bearer = tokenOk(req.headers.authorization, deps.token)
    req.sessionToken = token ?? null
    req.authUser = user
    req.adminBearer = bearer
    return describeAccess(user, bearer)
  }
  return describeAccess(req.authUser ?? null, req.adminBearer === true)
}

/** 只读方法不改变服务端状态，不要求同源。 */
export const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"])

export { isSameOrigin as isSameOriginRequest } from "../message-push/origin.js"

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

/** 解析 Cookie 头；单段值损坏（非法百分号编码）时跳过该段，不影响其它字段。 */
export function parseCookies(h: string | undefined): Record<string, string> {
  const o: Record<string, string> = {}
  for (const part of (h ?? "").split(";")) {
    const i = part.indexOf("=")
    if (i <= 0) continue
    const key = part.slice(0, i).trim()
    const raw = part.slice(i + 1).trim()
    if (!key) continue
    try {
      o[key] = decodeURIComponent(raw)
    } catch {
      o[key] = raw
    }
  }
  return o
}
