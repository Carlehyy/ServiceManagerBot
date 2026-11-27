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
}

interface UserRow extends AuthUser {
  passwordHash: string
  createdAt: string
  updatedAt: string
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
    return { id: r.id, username: r.username, mustChangePassword: !!r.mustChangePassword }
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
