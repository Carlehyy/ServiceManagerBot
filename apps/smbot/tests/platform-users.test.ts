import Fastify, { type FastifyInstance } from "fastify"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AccountStoreError, AuthService, SESSION_COOKIE, SESSIONS_FILE, USERS_FILE, hashPassword } from "../src/admin/auth.js"
import { PLATFORM_USERS_PATH, PLATFORM_USERS_RESET_PATH, accountStoreFailure, isPlatformUserRoute, isPlatformUsersPath } from "../src/admin/platform-users.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

const ADMIN_PASS = "admin-test-pass-1"
const BEARER = "Bearer synthetic-management-token"
const EMPLOYEE = "t00990001"
const CHANGED_PASS = "changed-user-pass-2026"

type Fixture = { dir: string; auth: AuthService }
let app: FastifyInstance | null = null
let fixture: Fixture | null = null

function cookieOf(r: { headers: Record<string, unknown> }): string {
  return String(([] as string[]).concat((r.headers["set-cookie"] as string | string[] | undefined) ?? [])[0] ?? "").split(";")[0] ?? ""
}

async function mk(options: { users?: unknown; sessions?: unknown; rawUsers?: string } = {}): Promise<Fixture> {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-platform-users-"))
  mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
  mkdirSync(path.join(dir, "data"), { recursive: true })
  writeFileSync(path.join(dir, "eabot_config", "config.json"), JSON.stringify({ bot_display_name: "服务经理Bot" }))
  if (options.rawUsers !== undefined) writeFileSync(path.join(dir, "eabot_config", USERS_FILE), options.rawUsers)
  else if (options.users !== undefined) writeFileSync(path.join(dir, "eabot_config", USERS_FILE), JSON.stringify(options.users))
  if (options.sessions !== undefined) writeFileSync(path.join(dir, "eabot_config", SESSIONS_FILE), JSON.stringify(options.sessions))
  const loader = new ConfigLoader(dir)
  loader.load()
  const auth = new AuthService({ dir: path.join(dir, "eabot_config"), env: { SMBOT_ADMIN_PASSWORD: ADMIN_PASS } })
  app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: dir,
    loader,
    token: "synthetic-management-token",
    hostDiagnostics: false,
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
    auth,
    failDelayMs: 0,
  })
  fixture = { dir, auth }
  return fixture
}

async function login(username: string, password: string) {
  return app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } })
}

async function adminCookie(): Promise<string> {
  const r = await login("admin", ADMIN_PASS)
  expect(r.statusCode).toBe(200)
  return cookieOf(r)
}

function usersFile(dir: string): { users: Array<Record<string, any>> } {
  return JSON.parse(readFileSync(path.join(dir, "eabot_config", USERS_FILE), "utf8"))
}

/** 让某个文件的原子写入失败而读取不受影响：占用它的 .tmp 路径。返回占位目录，验证完用 unblockWrite 释放。 */
function blockWrite(dir: string, file: string): string {
  const tmp = path.join(dir, `${file}.tmp`)
  mkdirSync(tmp)
  return tmp
}

function unblockWrite(tmp: string): void {
  rmSync(tmp, { recursive: true, force: true })
}

async function createUser(admin: string, username = EMPLOYEE) {
  const created = await app!.inject({
    method: "POST", url: PLATFORM_USERS_PATH, headers: { cookie: admin },
    payload: { username, name: "合成用户", email: "user@example.com" },
  })
  expect(created.statusCode).toBe(201)
  const password = created.json().initialPassword as string
  const userLogin = await login(username, password)
  expect(userLogin.statusCode).toBe(200)
  return { id: created.json().user.id as number, password, cookie: cookieOf(userLogin) }
}

function changePassword(cookie: string, currentPassword: string, newPassword: string) {
  return app!.inject({ method: "POST", url: "/api/auth/change-password", headers: { cookie }, payload: { currentPassword, newPassword } })
}

afterEach(async () => {
  if (app) await app.close()
  app = null
  if (fixture) rmSync(fixture.dir, { recursive: true, force: true })
  fixture = null
})

describe("平台账号管理契约", () => {
  it("管理员创建账号：规范化工号、限定角色，初始密码只展示一次并强制改密", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const anonymous = await app!.inject({ url: "/api/admin/platform-users" })
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.json()).toEqual({ error: "请先登录", code: "login_required" })
    expect(anonymous.headers["cache-control"]).toBe("no-store")
    const bearer = await app!.inject({ url: "/api/admin/platform-users", headers: { authorization: BEARER } })
    expect(bearer.statusCode).toBe(403)
    expect(bearer.json().code).toBe("session_required")

    const listed = await app!.inject({ url: "/api/admin/platform-users", headers: { cookie: admin } })
    expect(listed.statusCode).toBe(200)
    expect(listed.headers["cache-control"]).toBe("no-store")
    expect(listed.json()).toEqual({ users: [{
      id: 1, username: "admin", name: null, email: null, role: "admin", mustChangePassword: false,
    }] })

    const created = await app!.inject({
      method: "POST", url: "/api/admin/platform-users", headers: { cookie: admin },
      payload: { username: ` ${EMPLOYEE.toUpperCase()} `, name: " 合成用户 ", email: " User@Example.com ", role: "admin" },
    })
    expect(created.statusCode).toBe(201)
    expect(created.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(created.json()).sort()).toEqual(["initialPassword", "user"])
    const initialPassword = created.json().initialPassword as string
    expect(typeof initialPassword).toBe("string")
    expect(initialPassword.length).toBeGreaterThanOrEqual(18)
    const account = { id: 2, username: EMPLOYEE, name: "合成用户", email: "User@Example.com", role: "user", mustChangePassword: true }
    expect(created.json().user).toEqual(account)

    const afterCreate = await app!.inject({ url: "/api/admin/platform-users", headers: { cookie: admin } })
    expect(afterCreate.json()).toEqual({ users: [
      { id: 1, username: "admin", name: null, email: null, role: "admin", mustChangePassword: false },
      account,
    ] })
    const storedText = readFileSync(path.join(f.dir, "eabot_config", USERS_FILE), "utf8")
    expect(storedText).not.toContain(initialPassword)
    expect(usersFile(f.dir).users[1]).toMatchObject({ role: "user", mustChangePassword: true, passwordHash: expect.stringMatching(/^scrypt\$/) })

    const userLogin = await login(EMPLOYEE, initialPassword)
    expect(userLogin.statusCode).toBe(200)
    // 登录身份带有效显示名：本人未设置时取管理员录入的姓名
    expect(userLogin.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: true, displayName: "合成用户" })
    const user = cookieOf(userLogin)
    const blocked = await app!.inject({ url: "/api/admin/status", headers: { cookie: user } })
    expect(blocked.statusCode).toBe(403)
    expect(blocked.json()).toEqual({ ok: false, error: "请先修改初始密码", code: "password_change_required" })
    const accountWhileForced = await app!.inject({ url: "/api/admin/platform-users", headers: { cookie: user } })
    expect(accountWhileForced.statusCode).toBe(403)
    expect(accountWhileForced.json()).toEqual({ error: "请先修改初始密码", code: "password_change_required" })
    const me = await app!.inject({ url: "/api/auth/me", headers: { cookie: user } })
    expect(me.statusCode).toBe(200)
    expect(me.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: true, displayName: "合成用户" })

    const changed = await app!.inject({
      method: "POST", url: "/api/auth/change-password", headers: { cookie: user },
      payload: { currentPassword: initialPassword, newPassword: CHANGED_PASS },
    })
    expect(changed.statusCode).toBe(200)
    const changedMe = await app!.inject({ url: "/api/auth/me", headers: { cookie: user } })
    expect(changedMe.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: false, displayName: "合成用户" })
    expect((await app!.inject({ url: "/api/admin/status", headers: { cookie: user } })).statusCode).toBe(200)
    const denied = await app!.inject({ url: "/api/admin/platform-users", headers: { cookie: user } })
    expect(denied.statusCode).toBe(403)
    expect(denied.json()).toEqual({ error: "仅管理员可管理平台账号", code: "admin_required" })
    expect((await login(EMPLOYEE, initialPassword)).statusCode).toBe(401)
    expect((await login(EMPLOYEE, CHANGED_PASS)).statusCode).toBe(200)
  })

  it("创建时校验必填与限长，工号去空白忽略大小写查重，admin 保留", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const first = await app!.inject({
      method: "POST", url: "/api/admin/platform-users", headers: { cookie: admin },
      payload: { username: EMPLOYEE, name: "已存在", email: "existing@example.com" },
    })
    expect(first.statusCode).toBe(201)
    const duplicate = await app!.inject({
      method: "POST", url: "/api/admin/platform-users", headers: { cookie: admin },
      payload: { username: ` ${EMPLOYEE.toUpperCase()} `, name: "重复用户", email: "duplicate@example.com" },
    })
    expect(duplicate.statusCode).toBe(409)
    expect(duplicate.json()).toEqual({ error: "该工号已存在平台账号", code: "employee_id_conflict" })

    const cases = [
      { payload: { username: "", name: "用户", email: "a@example.com" }, status: 400, code: "invalid_username" },
      { payload: { username: "sip:t00990001", name: "用户", email: "a@example.com" }, status: 400, code: "invalid_username" },
      { payload: { username: "admin", name: "用户", email: "a@example.com" }, status: 409, code: "reserved_username" },
      { payload: { username: " ADMIN ", name: "用户", email: "a@example.com" }, status: 409, code: "reserved_username" },
      { payload: { username: "t00990002", name: "  ", email: "a@example.com" }, status: 400, code: "invalid_name" },
      { payload: { username: "t00990002", name: "名".repeat(101), email: "a@example.com" }, status: 400, code: "invalid_name" },
      { payload: { username: "t00990002", name: "用户", email: "" }, status: 400, code: "invalid_email" },
      { payload: { username: "t00990002", name: "用户", email: "not-an-email" }, status: 400, code: "invalid_email" },
      { payload: { username: "t00990002", name: "用户", email: `${"a".repeat(250)}@example.com` }, status: 400, code: "invalid_email" },
    ]
    for (const item of cases) {
      const r = await app!.inject({ method: "POST", url: "/api/admin/platform-users", headers: { cookie: admin }, payload: item.payload })
      expect(r.statusCode).toBe(item.status)
      expect(r.json().code).toBe(item.code)
      expect(r.headers["cache-control"]).toBe("no-store")
    }
    expect(usersFile(f.dir).users).toHaveLength(2)
  })

  it("重置立即使旧密码与旧会话失效，并保留管理员会话；审计不含口令", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const usersPath = path.join(f.dir, "eabot_config", USERS_FILE)
    const beforeAdminReset = readFileSync(usersPath, "utf8")
    const reserved = await app!.inject({ method: "POST", url: "/api/admin/platform-users/1/reset-password", headers: { cookie: admin } })
    expect(reserved.statusCode).toBe(409)
    expect(reserved.json()).toEqual({ error: "admin 为保留账号，不能在此重置密码", code: "reserved_account" })
    expect(readFileSync(usersPath, "utf8")).toBe(beforeAdminReset)
    expect((await app!.inject({ method: "POST", url: "/api/admin/platform-users/nope/reset-password", headers: { cookie: admin } })).statusCode).toBe(400)
    expect((await app!.inject({ method: "POST", url: "/api/admin/platform-users/999/reset-password", headers: { cookie: admin } })).statusCode).toBe(404)

    const created = await app!.inject({
      method: "POST", url: "/api/admin/platform-users", headers: { cookie: admin },
      payload: { username: EMPLOYEE, name: "待重置用户", email: "reset@example.com" },
    })
    const oldPassword = created.json().initialPassword as string
    const oldLogin = await login(EMPLOYEE, oldPassword)
    const oldCookie = cookieOf(oldLogin)
    const oldHash = createHash("sha256").update(oldCookie.split("=")[1]!).digest("hex")

    const reset = await app!.inject({ method: "POST", url: "/api/admin/platform-users/2/reset-password", headers: { cookie: admin } })
    expect(reset.statusCode).toBe(200)
    expect(Object.keys(reset.json()).sort()).toEqual(["initialPassword", "user"])
    const newPassword = reset.json().initialPassword as string
    expect(newPassword).not.toBe(oldPassword)
    expect(reset.json().user).toEqual({
      id: 2, username: EMPLOYEE, name: "待重置用户", email: "reset@example.com", role: "user", mustChangePassword: true,
    })
    expect((await app!.inject({ url: "/api/auth/me", headers: { cookie: oldCookie } })).statusCode).toBe(401)
    expect((await login(EMPLOYEE, oldPassword)).statusCode).toBe(401)
    expect((await app!.inject({ url: "/api/auth/me", headers: { cookie: admin } })).statusCode).toBe(200)
    expect(f.auth.sessionHashes()).not.toContain(oldHash)

    // 模拟会话清理未落盘：残留的旧版本会话仍必须被凭据版本拒绝。
    writeFileSync(path.join(f.dir, "eabot_config", SESSIONS_FILE), JSON.stringify({ sessions: [{
      tokenHash: oldHash, userId: 2, createdAt: new Date().toISOString(), expiresAt: Date.now() + 60_000, credentialsVersion: 0,
    }] }))
    expect((await app!.inject({ url: "/api/auth/me", headers: { cookie: oldCookie } })).statusCode).toBe(401)
    const newLogin = await login(EMPLOYEE, newPassword)
    expect(newLogin.statusCode).toBe(200)
    expect(newLogin.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: true, displayName: "待重置用户" })
    expect(readFileSync(usersPath, "utf8")).not.toContain(newPassword)

    const audit = readAdminAudit(f.dir).filter((row) => row.action.startsWith("platform-user-"))
    expect(audit.map((row) => row.action)).toContain("platform-user-create")
    expect(audit.map((row) => row.action)).toContain("platform-user-reset-password")
    expect(JSON.stringify(audit)).not.toContain(oldPassword)
    expect(JSON.stringify(audit)).not.toContain(newPassword)
  })
})

describe("存量账号与会话兼容", () => {
  it("保留 ID、用户名和哈希，兼容无版本旧会话；持久化角色不能提权", async () => {
    const ts = new Date().toISOString()
    const legacyUsers = { users: [
      { id: 1, username: "admin", role: "user", passwordHash: hashPassword(ADMIN_PASS), mustChangePassword: false, createdAt: ts, updatedAt: ts },
      { id: 7, username: EMPLOYEE, role: "Admin", passwordHash: hashPassword(CHANGED_PASS), mustChangePassword: false, createdAt: ts, updatedAt: ts },
    ] }
    const token = "legacy-session-token"
    const tokenHash = createHash("sha256").update(token).digest("hex")
    const f = await mk({ users: legacyUsers, sessions: { sessions: [{
      tokenHash, userId: 7, createdAt: ts, expiresAt: Date.now() + 60_000,
    }] } })
    const usersPath = path.join(f.dir, "eabot_config", USERS_FILE)
    const before = readFileSync(usersPath, "utf8")
    expect(f.auth.listUsers().map(({ id, username, role }) => ({ id, username, role }))).toEqual([
      { id: 1, username: "admin", role: "admin" }, { id: 7, username: EMPLOYEE, role: "user" },
    ])
    expect(readFileSync(usersPath, "utf8")).toBe(before)
    const adminLogin = await login("admin", ADMIN_PASS)
    // 存量行没有姓名：显示名回退为登录名
    expect(adminLogin.json().user).toEqual({ username: "admin", role: "admin", mustChangePassword: false, displayName: "admin" })
    expect((await login("ADMIN", ADMIN_PASS)).statusCode).toBe(401)
    const userLogin = await login(EMPLOYEE.toUpperCase(), CHANGED_PASS)
    expect(userLogin.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: false, displayName: EMPLOYEE })
    const legacyMe = await app!.inject({ url: "/api/auth/me", headers: { cookie: `${SESSION_COOKIE}=${token}` } })
    expect(legacyMe.statusCode).toBe(200)
    expect(legacyMe.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: false, displayName: EMPLOYEE })
  })

  it("精确 admin 行不唯一时不授予任何该行管理员角色", async () => {
    const ts = new Date().toISOString()
    const hash = hashPassword(ADMIN_PASS)
    const f = await mk({ users: { users: [
      { id: 1, username: "admin", passwordHash: hash, mustChangePassword: false, createdAt: ts, updatedAt: ts },
      { id: 2, username: "admin", passwordHash: hash, mustChangePassword: false, createdAt: ts, updatedAt: ts },
    ] } })
    expect(f.auth.listUsers().map((row) => row.role)).toEqual(["user", "user"])
    expect((await login("admin", ADMIN_PASS)).statusCode).toBe(401)
  })

  it("非空损坏账号文件不会被重新 seed 或覆盖，账号写入拒绝", async () => {
    const broken = '{"users": ['
    const f = await mk({ rawUsers: broken })
    const usersPath = path.join(f.dir, "eabot_config", USERS_FILE)
    expect(readFileSync(usersPath, "utf8")).toBe(broken)
    expect((await login("admin", ADMIN_PASS)).statusCode).toBe(401)
    expect(() => f.auth.createPlatformUser({ username: EMPLOYEE, name: "用户", email: "a@example.com" })).toThrow()
    expect(readFileSync(usersPath, "utf8")).toBe(broken)
  })
})

describe("账号管理边界绑定在路由上", () => {
  it("三条账号路由都带守卫：一律 no-store，匿名 / 仅 Bearer / 待首次改密 / 普通用户都被拒绝且不落盘", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const user = await createUser(admin)
    const before = usersFile(f.dir)
    const routes = [
      { method: "GET" as const, url: PLATFORM_USERS_PATH },
      { method: "POST" as const, url: PLATFORM_USERS_PATH, payload: { username: "t00990002", name: "不应创建", email: "nobody@example.com" } },
      { method: "POST" as const, url: `${PLATFORM_USERS_PATH}/${user.id}/reset-password` },
      // Fastify 为 GET 自动注册的 HEAD 路由同样受守卫保护
      { method: "HEAD" as const, url: PLATFORM_USERS_PATH },
    ]
    const expectDenied = async (headers: Record<string, string>, status: number, body: unknown) => {
      for (const route of routes) {
        const r = await app!.inject({ ...route, headers })
        expect(r.statusCode).toBe(status)
        expect(r.headers["cache-control"]).toBe("no-store")
        if (route.method !== "HEAD") expect(r.json()).toEqual(body)
      }
    }
    await expectDenied({}, 401, { error: "请先登录", code: "login_required" })
    await expectDenied({ authorization: BEARER }, 403, { error: "平台账号管理需要管理员登录会话", code: "session_required" })
    await expectDenied({ cookie: user.cookie }, 403, { error: "请先修改初始密码", code: "password_change_required" })
    expect(usersFile(f.dir)).toEqual(before)
    // 用户完成自己的首次改密（这是唯一允许的写入），之后以普通用户身份重试
    expect((await changePassword(user.cookie, user.password, CHANGED_PASS)).statusCode).toBe(200)
    const afterChange = usersFile(f.dir)
    await expectDenied({ cookie: user.cookie }, 403, { error: "仅管理员可管理平台账号", code: "admin_required" })
    expect(usersFile(f.dir)).toEqual(afterChange)

    // 既有权限不受影响：独立 Bearer 与普通用户会话仍能访问旧后台接口；管理员访问账号列表照常带 no-store
    expect((await app!.inject({ url: "/api/admin/status", headers: { authorization: BEARER } })).statusCode).toBe(200)
    expect((await app!.inject({ url: "/api/admin/status", headers: { cookie: user.cookie } })).statusCode).toBe(200)
    const listed = await app!.inject({ url: PLATFORM_USERS_PATH, headers: { cookie: admin } })
    expect(listed.statusCode).toBe(200)
    expect(listed.headers["cache-control"]).toBe("no-store")
  })

  it("管理员自身带首次改密标记时同样被拒绝，完成改密后才可管理账号", async () => {
    const ts = new Date().toISOString()
    await mk({ users: { users: [
      { id: 1, username: "admin", passwordHash: hashPassword(ADMIN_PASS), mustChangePassword: true, createdAt: ts, updatedAt: ts },
    ] } })
    const adminLogin = await login("admin", ADMIN_PASS)
    expect(adminLogin.json().user).toEqual({ username: "admin", role: "admin", mustChangePassword: true, displayName: "admin" })
    const admin = cookieOf(adminLogin)
    const denied = await app!.inject({ url: PLATFORM_USERS_PATH, headers: { cookie: admin } })
    expect(denied.statusCode).toBe(403)
    expect(denied.json()).toEqual({ error: "请先修改初始密码", code: "password_change_required" })
    expect(denied.headers["cache-control"]).toBe("no-store")
    expect((await changePassword(admin, ADMIN_PASS, CHANGED_PASS)).statusCode).toBe(200)
    const allowed = await app!.inject({ url: PLATFORM_USERS_PATH, headers: { cookie: admin } })
    expect(allowed.statusCode).toBe(200)
  })

  it("显式跨源的请求一律被拒绝且不落盘；同源或不带 Origin 的请求正常", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const user = await createUser(admin)
    const before = usersFile(f.dir)
    const foreign = { cookie: admin, host: "127.0.0.1:3111", origin: "https://other.example" }
    const same = { cookie: admin, host: "127.0.0.1:3111", origin: "http://127.0.0.1:3111" }
    const create = {
      method: "POST" as const, url: PLATFORM_USERS_PATH,
      payload: { username: "t00990002", name: "跨站创建", email: "cross@example.com" },
    }
    const reset = { method: "POST" as const, url: `${PLATFORM_USERS_PATH}/${user.id}/reset-password` }
    for (const route of [{ method: "GET" as const, url: PLATFORM_USERS_PATH }, create, reset]) {
      const r = await app!.inject({ ...route, headers: foreign })
      expect(r.statusCode).toBe(403)
      expect(r.json()).toEqual({ error: "不允许跨站管理平台账号", code: "origin_rejected" })
      expect(r.headers["cache-control"]).toBe("no-store")
    }
    expect(usersFile(f.dir)).toEqual(before)
    expect((await login(EMPLOYEE, user.password)).statusCode).toBe(200)
    const crossAudit = readAdminAudit(f.dir).filter((row) => row.scope === "跨站请求，拒绝")
    expect(crossAudit.map((row) => [row.operator, row.action, row.target, row.allowed])).toEqual([
      ["admin", "platform-user-list", "-", false],
      ["admin", "platform-user-create", "-", false],
      ["admin", "platform-user-reset-password", "-", false],
    ])
    // 未登录的跨源请求仍按未登录处理
    const anonymous = await app!.inject({ ...create, headers: { host: "127.0.0.1:3111", origin: "https://other.example" } })
    expect(anonymous.statusCode).toBe(401)
    // 同源
    expect((await app!.inject({ ...create, headers: same })).statusCode).toBe(201)
    // 不带 Origin 的非浏览器客户端
    const plain = await app!.inject({ ...reset, headers: { cookie: admin } })
    expect(plain.statusCode).toBe(200)
    expect(typeof plain.json().initialPassword).toBe("string")
  })

  it("脱敏审计：拒绝与失败按操作人、目标、结果记录，不含邮箱、姓名、口令、哈希或底层路径", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const user = await createUser(admin)
    const create = (username: string, email: string, headers: Record<string, string> = { cookie: admin }) => app!.inject({
      method: "POST", url: PLATFORM_USERS_PATH, headers, payload: { username, name: "审计合成姓名", email },
    })
    const member = { cookie: user.cookie }
    const anonymous = await app!.inject({ url: PLATFORM_USERS_PATH })
    const bearer = await app!.inject({ url: PLATFORM_USERS_PATH, headers: { authorization: BEARER } })
    const forced = await create("t00990002", "forced@example.com", member)
    expect([anonymous.statusCode, bearer.statusCode, forced.statusCode]).toEqual([401, 403, 403])
    expect((await changePassword(user.cookie, user.password, CHANGED_PASS)).statusCode).toBe(200)
    const asMember = [
      await app!.inject({ url: PLATFORM_USERS_PATH, headers: member }),
      await create("t00990002", "member@example.com", member),
      await app!.inject({ method: "POST", url: `${PLATFORM_USERS_PATH}/${user.id}/reset-password`, headers: member }),
    ]
    expect(asMember.map((r) => r.statusCode)).toEqual([403, 403, 403])
    const outcomes = [
      await create(EMPLOYEE, "duplicate-secret@example.com"),
      await create("t00990002", "not-an-email"),
      await create("admin", "reserved-secret@example.com"),
      await app!.inject({ method: "POST", url: `${PLATFORM_USERS_PATH}/999/reset-password`, headers: { cookie: admin } }),
      await app!.inject({ method: "POST", url: `${PLATFORM_USERS_PATH}/1/reset-password`, headers: { cookie: admin } }),
      await app!.inject({ method: "POST", url: `${PLATFORM_USERS_PATH}/abc/reset-password`, headers: { cookie: admin } }),
      await create("t00990002", "cross-secret@example.com", { cookie: admin, host: "127.0.0.1:3111", origin: "https://other.example" }),
    ]
    expect(outcomes.map((r) => r.statusCode)).toEqual([409, 400, 409, 404, 409, 400, 403])
    const blocked = blockWrite(path.join(f.dir, "eabot_config"), USERS_FILE)
    const failed = await create("t00990002", "write-fail@example.com")
    unblockWrite(blocked)
    expect(failed.statusCode).toBe(500)
    expect(failed.json()).toEqual({ error: "账号保存失败，请稍后重试", code: "account_store_write_failed" })
    expect(failed.body).not.toContain("smbot-platform-users-")

    const audit = readAdminAudit(f.dir).filter((row) => row.action.startsWith("platform-user-"))
    const text = JSON.stringify(audit)
    for (const secret of ["@example.com", "审计合成姓名", user.password, CHANGED_PASS, "scrypt$", f.dir, "smbot-platform-users-", "EPERM", "EISDIR", ".tmp"]) {
      expect(text).not.toContain(secret)
    }
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ operator: "bearer-token", category: "名单与策略", action: "platform-user-list", target: "-", scope: "仅提供独立 Bearer，不具备账号身份，拒绝访问平台账号管理", allowed: false }),
      expect.objectContaining({ operator: EMPLOYEE, action: "platform-user-create", target: "-", scope: "尚未完成首次改密，拒绝访问平台账号管理", allowed: false }),
      expect.objectContaining({ operator: EMPLOYEE, action: "platform-user-list", target: "-", scope: "非管理员，拒绝访问平台账号管理", allowed: false }),
      expect.objectContaining({ operator: EMPLOYEE, action: "platform-user-create", target: "-", scope: "非管理员，拒绝访问平台账号管理", allowed: false }),
      expect.objectContaining({ operator: EMPLOYEE, action: "platform-user-reset-password", target: "-", scope: "非管理员，拒绝访问平台账号管理", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-create", target: EMPLOYEE, scope: "工号已存在平台账号，拒绝创建", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-create", target: "t00990002", scope: "邮箱格式无效，拒绝创建", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-create", target: "admin", scope: "admin 为保留账号，拒绝创建", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-reset-password", target: "999", scope: "平台账号不存在，未重置", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-reset-password", target: "1", scope: "admin 为保留账号，拒绝在此重置", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-reset-password", target: "-", scope: "账号 ID 无效，拒绝重置", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-create", target: "-", scope: "跨站请求，拒绝", allowed: false }),
      expect.objectContaining({ operator: "admin", action: "platform-user-create", target: "t00990002", scope: "账号存储写入失败，未创建账号", allowed: false }),
      // 成功记录保持原有口径
      expect.objectContaining({ operator: "admin", action: "platform-user-create", target: `${user.id} / ${EMPLOYEE}`, allowed: true }),
    ]))
    // 匿名请求不落审计：出现的操作人只有固定 bearer-token 与登录名
    expect([...new Set(audit.map((row) => row.operator))].sort()).toEqual([EMPLOYEE, "admin", "bearer-token"].sort())
  })

  it("重置时会话文件写失败：一次性凭据照常返回，旧会话由已落盘的版本拒绝", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const user = await createUser(admin)
    const sessionsPath = path.join(f.dir, "eabot_config", SESSIONS_FILE)
    const sessionsBefore = readFileSync(sessionsPath, "utf8")
    const blocked = blockWrite(path.join(f.dir, "eabot_config"), SESSIONS_FILE)
    const reset = await app!.inject({ method: "POST", url: `${PLATFORM_USERS_PATH}/${user.id}/reset-password`, headers: { cookie: admin } })
    unblockWrite(blocked)
    expect(reset.statusCode).toBe(200)
    expect(reset.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(reset.json()).sort()).toEqual(["initialPassword", "user"])
    expect(reset.body).not.toContain("smbot-platform-users-")
    expect(reset.body).not.toContain(".tmp")
    const newPassword = reset.json().initialPassword as string
    expect(typeof newPassword).toBe("string")
    // 会话文件没有被改写：残留的旧会话仍在，但版本低于已落盘的版本
    expect(readFileSync(sessionsPath, "utf8")).toBe(sessionsBefore)
    expect((await app!.inject({ url: "/api/auth/me", headers: { cookie: user.cookie } })).statusCode).toBe(401)
    expect((await login(EMPLOYEE, user.password)).statusCode).toBe(401)
    const newLogin = await login(EMPLOYEE, newPassword)
    expect(newLogin.statusCode).toBe(200)
    expect(newLogin.json().user).toEqual({ username: EMPLOYEE, role: "user", mustChangePassword: true, displayName: "合成用户" })
    const record = readAdminAudit(f.dir).find((row) => row.action === "platform-user-reset-password")
    expect(record).toMatchObject({ operator: "admin", target: `${user.id} / ${EMPLOYEE}`, allowed: true })
    expect(record?.scope).toContain("旧会话清理未落盘，已由凭据版本拒绝")
    expect(JSON.stringify(record)).not.toContain(newPassword)
  })

  it("重置时账号文件写失败：固定文案且不回显路径，密码与会话都不变", async () => {
    const f = await mk()
    const admin = await adminCookie()
    const user = await createUser(admin)
    const usersPath = path.join(f.dir, "eabot_config", USERS_FILE)
    const before = readFileSync(usersPath, "utf8")
    const blocked = blockWrite(path.join(f.dir, "eabot_config"), USERS_FILE)
    const reset = await app!.inject({ method: "POST", url: `${PLATFORM_USERS_PATH}/${user.id}/reset-password`, headers: { cookie: admin } })
    unblockWrite(blocked)
    expect(reset.statusCode).toBe(500)
    expect(reset.json()).toEqual({ error: "账号保存失败，请稍后重试", code: "account_store_write_failed" })
    expect(reset.body).not.toContain("smbot-platform-users-")
    expect(readFileSync(usersPath, "utf8")).toBe(before)
    expect((await login(EMPLOYEE, user.password)).statusCode).toBe(200)
    expect((await app!.inject({ url: "/api/auth/me", headers: { cookie: user.cookie } })).statusCode).toBe(200)
    expect(readAdminAudit(f.dir).find((row) => row.action === "platform-user-reset-password")).toMatchObject({
      operator: "admin", target: String(user.id), scope: "账号存储写入失败，未重置密码", allowed: false,
    })
  })
})

describe("凭据版本与写故障（单元）", () => {
  const scratch: string[] = []
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function newStore() {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-account-version-"))
    scratch.push(dir)
    const auth = new AuthService({ dir, env: { SMBOT_ADMIN_PASSWORD: ADMIN_PASS } })
    const created = auth.createPlatformUser({ username: EMPLOYEE, name: "版本用户", email: "version@example.com" })
    if (!created.ok) throw new Error("合成账号创建失败")
    return { dir, auth, created }
  }

  it("重置：账号文件落盘后会话清理写失败，仍返回新密码；残留旧会话被版本拒绝，管理员会话不受影响", () => {
    const { dir, auth, created } = newStore()
    const old = auth.createSession(created.user.id).token
    const other = auth.createSession(created.user.id).token
    const admin = auth.createSession(1).token
    const blocked = blockWrite(dir, SESSIONS_FILE)
    const reset = auth.resetPlatformPassword(created.user.id)
    unblockWrite(blocked)
    if (!reset.ok) throw new Error("重置应成功")
    expect(reset.sessionsCleared).toBe(false)
    expect(reset.initialPassword).not.toBe(created.initialPassword)
    expect(auth.userBySession(old)).toBeNull()
    expect(auth.userBySession(other)).toBeNull()
    expect(auth.userBySession(admin)?.username).toBe("admin")
    expect(auth.verifyLogin(EMPLOYEE, created.initialPassword)).toBeNull()
    expect(auth.verifyLogin(EMPLOYEE, reset.initialPassword)?.username).toBe(EMPLOYEE)
  })

  it("重置：账号文件写失败时抛出，密码与会话都不变", () => {
    const { dir, auth, created } = newStore()
    const old = auth.createSession(created.user.id).token
    const other = auth.createSession(created.user.id).token
    const blocked = blockWrite(dir, USERS_FILE)
    expect(() => auth.resetPlatformPassword(created.user.id)).toThrow()
    unblockWrite(blocked)
    expect(auth.verifyLogin(EMPLOYEE, created.initialPassword)?.username).toBe(EMPLOYEE)
    expect(auth.userBySession(old)?.username).toBe(EMPLOYEE)
    expect(auth.userBySession(other)?.username).toBe(EMPLOYEE)
  })

  it("自助改密：账号文件落盘后会话文件写失败，仍按成功返回；其它会话失效，当前会话需重新登录", () => {
    const { dir, auth, created } = newStore()
    const current = auth.createSession(created.user.id).token
    const other = auth.createSession(created.user.id).token
    const blocked = blockWrite(dir, SESSIONS_FILE)
    expect(auth.changePassword(created.user.id, created.initialPassword, CHANGED_PASS, current)).toBe("ok_relogin_required")
    unblockWrite(blocked)
    // 当前会话没能升到新版本：下一次请求被拒绝，而不是带着旧版本继续有效
    expect(auth.userBySession(current)).toBeNull()
    expect(auth.userBySession(other)).toBeNull()
    expect(auth.verifyLogin(EMPLOYEE, created.initialPassword)).toBeNull()
    const fresh = auth.verifyLogin(EMPLOYEE, CHANGED_PASS)
    expect(fresh).toMatchObject({ username: EMPLOYEE, mustChangePassword: false })
    if (!fresh) throw new Error("新密码应可登录")
    expect(auth.userBySession(auth.createSession(fresh.id).token)?.username).toBe(EMPLOYEE)
  })

  it("自助改密：账号文件写失败时抛出，密码与会话都不变，恢复后可正常改密", () => {
    const { dir, auth, created } = newStore()
    const current = auth.createSession(created.user.id).token
    const other = auth.createSession(created.user.id).token
    const blocked = blockWrite(dir, USERS_FILE)
    expect(() => auth.changePassword(created.user.id, created.initialPassword, CHANGED_PASS, current)).toThrow()
    unblockWrite(blocked)
    expect(auth.verifyLogin(EMPLOYEE, created.initialPassword)?.username).toBe(EMPLOYEE)
    expect(auth.userBySession(current)?.username).toBe(EMPLOYEE)
    expect(auth.userBySession(other)?.username).toBe(EMPLOYEE)
    expect(auth.changePassword(created.user.id, created.initialPassword, CHANGED_PASS, current)).toBe("ok")
    expect(auth.userBySession(current)?.username).toBe(EMPLOYEE)
    expect(auth.userBySession(other)).toBeNull()
  })

  it("无版本旧会话：改密或重置前可用，之后被已落盘的新版本拒绝", () => {
    const legacy = () => {
      const dir = mkdtempSync(path.join(tmpdir(), "smbot-account-legacy-"))
      scratch.push(dir)
      const auth = new AuthService({ dir, env: { SMBOT_ADMIN_PASSWORD: ADMIN_PASS } })
      const ts = new Date().toISOString()
      writeFileSync(path.join(dir, USERS_FILE), JSON.stringify({ users: [
        { id: 1, username: "admin", passwordHash: hashPassword(ADMIN_PASS), mustChangePassword: false, createdAt: ts, updatedAt: ts },
        { id: 7, username: EMPLOYEE, passwordHash: hashPassword(CHANGED_PASS), mustChangePassword: false, createdAt: ts, updatedAt: ts },
      ] }))
      const tokenA = "legacy-session-a"
      const tokenB = "legacy-session-b"
      const hash = (t: string) => createHash("sha256").update(t).digest("hex")
      writeFileSync(path.join(dir, SESSIONS_FILE), JSON.stringify({ sessions: [
        { tokenHash: hash(tokenA), userId: 7, createdAt: ts, expiresAt: Date.now() + 60_000 },
        { tokenHash: hash(tokenB), userId: 7, createdAt: ts, expiresAt: Date.now() + 60_000 },
      ] }))
      return { dir, auth, tokenA, tokenB }
    }
    // 改密：被保留的当前会话升到新版本后继续可用；其它无版本旧会话按版本 0 被拒绝
    const a = legacy()
    expect(a.auth.userBySession(a.tokenA)?.username).toBe(EMPLOYEE)
    expect(a.auth.changePassword(7, CHANGED_PASS, "another-pass-9", a.tokenA)).toBe("ok")
    expect(a.auth.userBySession(a.tokenA)?.username).toBe(EMPLOYEE)
    expect(a.auth.userBySession(a.tokenB)).toBeNull()
    // 重置：无版本旧会话全部被拒绝
    const b = legacy()
    expect(b.auth.userBySession(b.tokenA)?.username).toBe(EMPLOYEE)
    expect(b.auth.resetPlatformPassword(7)).toMatchObject({ ok: true, sessionsCleared: true })
    expect(b.auth.userBySession(b.tokenA)).toBeNull()
    expect(b.auth.userBySession(b.tokenB)).toBeNull()
    // 重置时会话清理没有落盘：结果相同
    const c = legacy()
    const blocked = blockWrite(c.dir, SESSIONS_FILE)
    expect(c.auth.resetPlatformPassword(7)).toMatchObject({ ok: true, sessionsCleared: false })
    unblockWrite(blocked)
    expect(c.auth.userBySession(c.tokenA)).toBeNull()
    expect(c.auth.userBySession(c.tokenB)).toBeNull()
  })
})

describe("路由识别与失败口径", () => {
  it("账号路由按匹配到的路由模板识别；原始 URL 前缀只作辅助信号", () => {
    expect(isPlatformUserRoute(PLATFORM_USERS_PATH)).toBe(true)
    expect(isPlatformUserRoute(PLATFORM_USERS_RESET_PATH)).toBe(true)
    expect(isPlatformUserRoute("/api/admin/status")).toBe(false)
    expect(isPlatformUserRoute("/api/admin/platform-users/2")).toBe(false)
    expect(isPlatformUserRoute(undefined)).toBe(false)
    expect(isPlatformUsersPath(PLATFORM_USERS_PATH)).toBe(true)
    expect(isPlatformUsersPath(`${PLATFORM_USERS_PATH}/2/reset-password`)).toBe(true)
    expect(isPlatformUsersPath("/api/admin/platform-users-other")).toBe(false)
    expect(isPlatformUsersPath("/api/admin/status")).toBe(false)
  })

  it("账号文件异常只映射为固定文案与稳定 code，不带出底层异常或路径", () => {
    expect(accountStoreFailure(new AccountStoreError())).toEqual({
      status: 503, code: "account_store_unavailable", message: "账号存储暂时不可用，请稍后重试", scope: "账号存储不可用",
    })
    const failure = accountStoreFailure(new Error("EPERM: operation not permitted, rename 'C:\\private\\smbot_admin_users.json.tmp'"))
    expect(failure).toEqual({
      status: 500, code: "account_store_write_failed", message: "账号保存失败，请稍后重试", scope: "账号存储写入失败",
    })
    expect(JSON.stringify(failure)).not.toContain("private")
  })
})
