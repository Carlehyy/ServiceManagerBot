import Fastify from "fastify"
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AccountStoreError, AuthService, LoginLimiter, SESSION_COOKIE, hashPassword, verifyPassword, initialAdminPassword, ADMIN_PASSWORD_ENV, DISPLAY_NAME_MAX, checkDisplayName } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { appendLegacyAdmin } from "./fixtures/legacy-admin.js"

const TEST_PASS = "test-pass-ok1"
const NEW_PASS = "new-pass-123"
const OTHER_PASS = "another-pass-9"

let app: ReturnType<typeof Fastify> extends infer T ? any : never
let dir: string
let auth: AuthService

function cookieOf(r: { headers: Record<string, unknown> }): string {
  return String(([] as string[]).concat((r.headers["set-cookie"] as string | string[] | undefined) ?? [])[0] ?? "").split(";")[0] ?? ""
}

type BootOptions = { failDelayMs?: number; env?: NodeJS.Dict<string>; token?: string }

/** 在现有 dir 上装配服务：mk 首次调用，restart 复用以模拟进程重启后重新启动。 */
async function boot(extra: BootOptions = {}) {
  const loader = new ConfigLoader(dir)
  loader.load()
  const env = { [ADMIN_PASSWORD_ENV]: TEST_PASS, ...(extra.env ?? {}) }
  auth = new AuthService({ dir: path.join(dir, "eabot_config"), env })
  app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: dir,
    loader,
    token: extra.token ?? "test-token-value",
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
    failDelayMs: extra.failDelayMs ?? 0,
    env,
  })
}

async function mk(extra: BootOptions = {}) {
  dir = mkdtempSync(path.join(tmpdir(), "smbot-auth-"))
  mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
  mkdirSync(path.join(dir, "data"), { recursive: true })
  writeFileSync(path.join(dir, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  await boot(extra)
}

/** 用同一个数据目录重建服务：账号文件与会话都沿用磁盘上的内容，等价于重启进程后再启动。 */
async function restart(extra: BootOptions = {}) {
  await app.close()
  await boot(extra)
}

async function login(u = "admin", p = TEST_PASS, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: "/api/auth/login", payload: { username: u, password: p }, headers })
}

afterEach(async () => {
  if (app) await app.close()
})

const j = (r: { body: string }) => JSON.parse(r.body)

/**
 * 让“替换到某个目标文件”的原子写入失败（不可重试的错误码，立即失败），返回解除注入的函数。
 * 账号 / 会话文件都经共享的 atomicWriteText 落盘：临时文件名随机，所以故障注入点固定在 rename 这一步，
 * 其它文件的写入不受影响；解除后（必须在请求完成之后）同一个文件可以正常写入。
 */
function failRenameTo(target: string): () => void {
  const rename = fs.renameSync
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (path.resolve(String(to)) === path.resolve(target)) throw Object.assign(new Error("synthetic EROFS"), { code: "EROFS" })
    return rename(from, to)
  })
  return () => spy.mockRestore()
}

const expectNoTempFiles = (directory: string) => {
  expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([])
}

describe("账号密码登录", () => {
  it("首次启动自动创建 admin，密码是 scrypt 加盐哈希，且不强制改密", async () => {
    await mk()
    const usersPath = path.join(dir, "eabot_config", "smbot_admin_users.json")
    const users = JSON.parse(readFileSync(usersPath, "utf8")).users
    expect(users).toHaveLength(1)
    expect(users[0].username).toBe("admin")
    expect(users[0].mustChangePassword).toBe(false)
    expect(users[0].passwordHash).toMatch(/^scrypt\$/)
    expect(users[0].passwordHash).not.toContain(TEST_PASS)
    expect(hashPassword("x")).not.toBe(hashPassword("x"))
    expect(verifyPassword(TEST_PASS, users[0].passwordHash)).toBe(true)
    expect(verifyPassword("nope", users[0].passwordHash)).toBe(false)
    const hash = users[0].passwordHash
    new AuthService({ dir: path.join(dir, "eabot_config"), env: { [ADMIN_PASSWORD_ENV]: "other-pass-999" } })
    const again = JSON.parse(readFileSync(usersPath, "utf8")).users
    expect(again).toHaveLength(1)
    expect(again[0].passwordHash).toBe(hash)
  })

  it("初始密码优先读环境变量", () => {
    expect(initialAdminPassword({ [ADMIN_PASSWORD_ENV]: "env-pass-ok1" })).toBe("env-pass-ok1")
    expect(initialAdminPassword({ [ADMIN_PASSWORD_ENV]: "  " }).length).toBeGreaterThanOrEqual(8)
  })

  it("未配置环境口令：回退默认口令种入的管理员必须首次改密，改密前除自助接口外一律 403", async () => {
    await mk({ env: { [ADMIN_PASSWORD_ENV]: "   " } })
    const fallback = initialAdminPassword({})
    const usersPath = path.join(dir, "eabot_config", "smbot_admin_users.json")
    expect(JSON.parse(readFileSync(usersPath, "utf8")).users[0]).toMatchObject({ username: "admin", role: "admin", mustChangePassword: true })
    const r = await login("admin", fallback)
    expect(r.statusCode).toBe(200)
    expect(j(r).user).toEqual({ username: "admin", role: "admin", mustChangePassword: true, displayName: "admin" })
    const cookie = cookieOf(r)
    // 默认口令是公开的：拿到会话也进不了任何管理接口（含账号管理），只能读自己的身份、改密、退出。
    for (const url of ["/api/admin/config", "/api/admin/sessions", "/api/admin/acp/workspace", "/api/admin/platform-users"]) {
      const denied = await app.inject({ url, headers: { cookie } })
      expect(denied.statusCode, url).toBe(403)
      expect(j(denied).code, url).toBe("password_change_required")
    }
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie } })).statusCode).toBe(200)
    const changed = await app.inject({
      method: "POST", url: "/api/auth/change-password", headers: { cookie },
      payload: { currentPassword: fallback, newPassword: NEW_PASS },
    })
    expect(j(changed)).toEqual({ ok: true })
    expect((await app.inject({ url: "/api/admin/config", headers: { cookie } })).statusCode).toBe(200)
    // 默认口令在改密后失效。
    expect((await login("admin", fallback)).statusCode).toBe(401)
    expect((await login("admin", NEW_PASS)).json().user.mustChangePassword).toBe(false)
  })

  it("强制改密只在种入时决定：已存在的初始账号不会因为后来没配置环境口令而被改写", () => {
    dir = mkdtempSync(path.join(tmpdir(), "smbot-auth-"))
    mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
    const configDir = path.join(dir, "eabot_config")
    // 部署时显式配置了口令：既有契约，不强制改密。
    new AuthService({ dir: configDir, env: { [ADMIN_PASSWORD_ENV]: TEST_PASS } })
    const usersPath = path.join(configDir, "smbot_admin_users.json")
    const seeded = readFileSync(usersPath, "utf8")
    expect(JSON.parse(seeded).users[0].mustChangePassword).toBe(false)
    // 之后进程在未配置口令的环境里重启：账号文件原样保留，不回写、不强制。
    const restarted = new AuthService({ dir: configDir, env: { [ADMIN_PASSWORD_ENV]: "" } })
    expect(readFileSync(usersPath, "utf8")).toBe(seeded)
    expect(restarted.verifyLogin("admin", TEST_PASS)).toMatchObject({ role: "admin", mustChangePassword: false })
    expect(restarted.verifyLogin("admin", initialAdminPassword({}))).toBeNull()
  })

  it("登录成功：下发 httpOnly + SameSite=Lax 会话 Cookie，服务端只存哈希，不把令牌写入 Cookie", async () => {
    await mk()
    const r = await login()
    expect(r.statusCode).toBe(200)
    expect(j(r).user).toEqual({ username: "admin", role: "admin", mustChangePassword: false, displayName: "admin" })
    const sc = String(r.headers["set-cookie"])
    expect(sc).toContain(`${SESSION_COOKIE}=`)
    expect(sc).toContain("HttpOnly")
    expect(sc).toContain("SameSite=Lax")
    expect(sc).not.toContain("Secure")
    expect(sc).not.toContain("smbot_token=")
    const token = cookieOf(r).split("=")[1]
    expect(token).toBeTruthy()
    expect(token).not.toBe("test-token-value")
    expect(auth.sessionHashes()).toHaveLength(1)
    expect(auth.sessionHashes()[0]).not.toBe(token)
    const me = await app.inject({ url: "/api/auth/me", headers: { cookie: cookieOf(r) } })
    expect(me.statusCode).toBe(200)
    expect(j(me).user.username).toBe("admin")
  })

  it("手机入口只向成员下发已校验的 HTTPS 来源，错误配置不回显也不回退", async () => {
    await mk({ env: { SMBOT_MOBILE_ORIGIN: "https://mobile.example.com/" } })
    const member = auth.createPlatformUser({ username: "wx100001", name: "成员", email: "member@example.com" })
    if (!member.ok) throw new Error(member.code)
    const result = await login(member.user.username, member.initialPassword)
    expect(j(result).user.mobileOrigin).toBe("https://mobile.example.com")
    expect(j(await login()).user).not.toHaveProperty("mobileOrigin")
    const headers = { cookie: cookieOf(result), host: "other.example.com" }
    const me = () => app.inject({ url: "/api/auth/me", headers })
    expect(j(await me()).user.mobileOrigin).toBe("https://mobile.example.com")
    await restart({ env: { SMBOT_MOBILE_ORIGIN: "https://mobile.example.com/?private=value" } })
    expect(j(await me()).user.mobileOrigin).toBeNull()
    await restart()
    expect(j(await me()).user).not.toHaveProperty("mobileOrigin")
  })

  it("HTTPS（x-forwarded-proto）后面 Cookie 带 Secure", async () => {
    await mk()
    const r = await login("admin", TEST_PASS, { "x-forwarded-proto": "https" })
    expect(String(r.headers["set-cookie"])).toContain("Secure")
  })

  it("登录失败：错误密码 / 未知用户 / 空值都是 401，且不下发 Cookie", async () => {
    await mk()
    for (const [u, p] of [["admin", "bad"], ["nobody", TEST_PASS], ["", ""]] as const) {
      const r = await login(u, p)
      expect(r.statusCode).toBe(401)
      expect(j(r).error).toBe("账号或密码不正确")
      expect(r.headers["set-cookie"]).toBeUndefined()
    }
  })

  it("旧的令牌字段不能登录；health 公开；管理 API 可用会话或 Bearer", async () => {
    await mk()
    const legacy = await app.inject({ method: "POST", url: "/api/auth/login", payload: { token: "test-token-value" } })
    expect(legacy.statusCode).toBe(401)
    expect((await app.inject({ url: "/api/admin/health" })).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/admin/status" })).statusCode).toBe(401)
    expect((await app.inject({ url: "/api/auth/me" })).statusCode).toBe(401)
    expect((await app.inject({ method: "POST", url: "/api/auth/change-password" })).statusCode).toBe(401)
    const c = cookieOf(await login())
    expect((await app.inject({ url: "/api/admin/status", headers: { cookie: c } })).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/admin/status", headers: { authorization: "Bearer test-token-value" } })).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/admin/status", headers: { cookie: `${SESSION_COOKIE}=forged` } })).statusCode).toBe(401)
    const meBearer = await app.inject({ url: "/api/auth/me", headers: { authorization: "Bearer test-token-value" } })
    expect(meBearer.statusCode).toBe(401)
  })

  it("退出登录：会话被删除，Cookie 失效", async () => {
    await mk()
    const c = cookieOf(await login())
    const r = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: c } })
    expect(r.statusCode).toBe(200)
    expect(String(r.headers["set-cookie"])).toContain("Max-Age=0")
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401)
    expect(auth.sessionCount()).toBe(0)
  })

  it("会话过期后 401", async () => {
    await mk()
    const c = cookieOf(await login())
    auth.expireAllSessions()
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401)
  })

  it("修改密码：校验当前密码、至少 8 位、不能相同；成功后旧密码失效，当前会话保留", async () => {
    await mk()
    const c = cookieOf(await login())
    const h = { cookie: c }
    const chg = (currentPassword: string, newPassword: string) =>
      app.inject({ method: "POST", url: "/api/auth/change-password", headers: h, payload: { currentPassword, newPassword } })
    expect((await chg("wrong", "newpassword1")).statusCode).toBe(400)
    let r = await chg(TEST_PASS, "short")
    expect(r.statusCode).toBe(400)
    expect(j(r).error).toContain("8")
    r = await chg(TEST_PASS, TEST_PASS)
    expect(r.statusCode).toBe(400)
    expect((await chg(TEST_PASS, NEW_PASS)).statusCode).toBe(200)
    expect((await login("admin", TEST_PASS)).statusCode).toBe(401)
    const r2 = await login("admin", NEW_PASS)
    expect(r2.statusCode).toBe(200)
    expect(j(r2).user.mustChangePassword).toBe(false)
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(200)
  })

  it("修改密码会让其它会话失效，当前会话保留", async () => {
    await mk()
    const a = cookieOf(await login())
    const b = cookieOf(await login())
    expect(a).not.toBe(b)
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: a },
      payload: { currentPassword: TEST_PASS, newPassword: OTHER_PASS },
    })
    expect(r.statusCode).toBe(200)
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: a } })).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: b } })).statusCode).toBe(401)
  })

  it("Bearer 令牌不能修改账号密码", async () => {
    await mk()
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { authorization: "Bearer test-token-value", "content-type": "application/json" },
      payload: { currentPassword: TEST_PASS, newPassword: NEW_PASS },
    })
    expect(r.statusCode).toBe(401)
  })
})

describe("账号角色与迁移", () => {
  const usersFile = () => path.join(dir, "eabot_config", "smbot_admin_users.json")
  const readUsers = () => JSON.parse(readFileSync(usersFile(), "utf8")).users as Array<Record<string, any>>
  const row = (id: number, username: string, extra: Record<string, unknown> = {}) => ({
    id, username, passwordHash: hashPassword(`pw-${username}`), mustChangePassword: false,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra,
  })
  /** 直接写入一份存量账号文件（未经 AuthService），用于验证启动时的迁移。 */
  const legacy = (rows: Array<Record<string, unknown>>) => {
    dir = mkdtempSync(path.join(tmpdir(), "smbot-auth-"))
    mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
    writeFileSync(usersFile(), JSON.stringify({ users: rows }, null, 2))
  }
  const service = () => new AuthService({ dir: path.join(dir, "eabot_config"), env: { [ADMIN_PASSWORD_ENV]: TEST_PASS } })

  it("首次启动：admin 以管理员角色落盘，带启用状态与凭据版本 0", async () => {
    await mk()
    expect(readUsers()).toHaveLength(1)
    expect(readUsers()[0]).toMatchObject({ id: 1, username: "admin", role: "admin", enabled: true, mustChangePassword: false, credentialsVersion: 0 })
    expect(auth.listPlatformAccounts()).toEqual([
      { id: 1, username: "admin", name: null, email: null, role: "admin", mustChangePassword: false, enabled: true },
    ])
  })

  it("存量账号文件：唯一的 admin 迁为管理员，其余无角色账号迁为普通成员并写回；ID、工号与哈希不变", () => {
    const rows = [row(1, "admin"), row(2, "wx100001"), row(3, "h00914276")]
    legacy(rows)
    service()
    const migrated = readUsers()
    expect(migrated.map((u) => [u.id, u.username, u.role, u.enabled])).toEqual([
      [1, "admin", "admin", true], [2, "wx100001", "user", true], [3, "h00914276", "user", true],
    ])
    expect(migrated.map((u) => u.passwordHash)).toEqual(rows.map((r) => r.passwordHash))
    // 角色一旦落盘，再次启动不再改写文件。
    const text = readFileSync(usersFile(), "utf8")
    service()
    expect(readFileSync(usersFile(), "utf8")).toBe(text)
  })

  it("禁止无角色默认为管理者：没有 admin 或 admin 不唯一时，全部账号都只是普通成员", () => {
    legacy([row(1, "h00914276"), row(2, "admin"), row(3, "admin")])
    const svc = service()
    expect(readUsers().map((u) => u.role)).toEqual(["user", "user", "user"])
    expect(svc.verifyLogin("h00914276", "pw-h00914276")?.role).toBe("user")
    // 重名账号无法确定身份：不能登录，也就不能凭用户名拿到管理员能力。
    expect(svc.verifyLogin("admin", "pw-admin")).toBeNull()
    expect(svc.verifyLogin("ADMIN", "pw-admin")).toBeNull()
  })

  it("已持久化的角色原样保留，不按用户名改写；非法角色值按无角色重新迁移", () => {
    legacy([
      row(1, "admin", { role: "user", enabled: false }),
      row(2, "wx100001", { role: "admin" }),
      row(3, "wx100002", { role: "superadmin" }),
    ])
    const svc = service()
    expect(svc.verifyLogin("wx100001", "pw-wx100001")?.role).toBe("admin")
    expect(svc.verifyLoginState("admin", "pw-admin")).toEqual({ status: "disabled" })
    expect(svc.verifyLogin("wx100002", "pw-wx100002")?.role).toBe("user")
    expect(readUsers().map((u) => u.role)).toEqual(["user", "admin", "user"])
  })

  it("存量迁移写回失败不阻断启动：本次仍按迁移结果鉴权，文件保持原样等待下次启动", () => {
    legacy([row(1, "admin"), row(2, "wx100001")])
    const before = readFileSync(usersFile(), "utf8")
    let svc: AuthService | undefined
    const restore = failRenameTo(usersFile())
    try {
      expect(() => { svc = service() }).not.toThrow()
    } finally {
      restore()
    }
    expect(svc!.verifyLogin("admin", "pw-admin")?.role).toBe("admin")
    expect(svc!.verifyLogin("wx100001", "pw-wx100001")?.role).toBe("user")
    // 旧文件字节不变，失败的写入不留临时文件。
    expect(readFileSync(usersFile(), "utf8")).toBe(before)
    expectNoTempFiles(path.dirname(usersFile()))
    service()
    expect(readUsers().map((u) => u.role)).toEqual(["admin", "user"])
  })
})

describe("停用账号", () => {
  it("停用后不能登录、已有会话立即失效；重新启用后旧会话不可恢复", async () => {
    await mk()
    const created = auth.createPlatformUser({ username: "wx100001", name: "张三", email: "zhangsan@example.com" })
    if (!created.ok) throw new Error(created.code)
    const first = await login("wx100001", created.initialPassword)
    expect(first.statusCode).toBe(200)
    expect(j(first).user).toEqual({ username: "wx100001", role: "user", mustChangePassword: true, displayName: "张三" })
    const c = cookieOf(first)
    const me = await app.inject({ url: "/api/auth/me", headers: { cookie: c } })
    expect(me.statusCode).toBe(200)
    expect(j(me).user.role).toBe("user")

    expect(auth.setPlatformUserEnabled(created.user.id, false, 1)).toMatchObject({ ok: true, changed: true })
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401)
    const blocked = await login("wx100001", created.initialPassword)
    expect(blocked.statusCode).toBe(401)
    expect(j(blocked)).toEqual({ ok: false, error: "账号已停用，请联系管理员", code: "account_disabled" })
    expect(blocked.headers["set-cookie"]).toBeUndefined()

    expect(auth.setPlatformUserEnabled(created.user.id, true, 1)).toMatchObject({ ok: true, changed: true })
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401)
    expect((await login("wx100001", created.initialPassword)).statusCode).toBe(200)
    // 重复设置同一状态是幂等的，不推进凭据版本。
    expect(auth.setPlatformUserEnabled(created.user.id, true, 1)).toMatchObject({ ok: true, changed: false })
  })

  it("创建一律是普通成员：显式要求 admin 被拒不照办，其它角色值拒绝而不是降级", async () => {
    await mk()
    const member = auth.createPlatformUser({ username: "wx100001", name: "张三", email: "z@example.com" })
    const explicitUser = auth.createPlatformUser({ username: "wx100004", name: "赵六", email: "z@example.com", role: "user" })
    expect(member).toMatchObject({ ok: true, user: { role: "user", mustChangePassword: true, enabled: true } })
    expect(explicitUser).toMatchObject({ ok: true, user: { role: "user", mustChangePassword: true } })
    // 管理员只有系统保留的 admin 一个：显式要求 admin 不落账号。
    expect(auth.createPlatformUser({ username: "wx100002", name: "李四", email: "l@example.com", role: "admin" })).toEqual({ ok: false, code: "reserved_role" })
    for (const role of ["superadmin", null, "Admin", 1, ""]) {
      expect(auth.createPlatformUser({ username: "wx100003", name: "王五", email: "w@example.com", role })).toEqual({ ok: false, code: "invalid_role" })
    }
    expect(auth.listPlatformAccounts().map((u) => u.username)).toEqual(["admin", "wx100001", "wx100004"])
    // 角色随账号落盘，重启后仍是授权依据：管理员仍然只有内置的 admin。
    const again = new AuthService({ dir: path.join(dir, "eabot_config"), env: { [ADMIN_PASSWORD_ENV]: TEST_PASS } })
    expect(again.listPlatformAccounts().map((u) => [u.username, u.role])).toEqual([["admin", "admin"], ["wx100001", "user"], ["wx100004", "user"]])
  })
})

describe("资源归属谓词 isAdminOwner", () => {
  it("通道只认已改密的普通成员，停用、重置或账号文件损坏后拒绝原授权", async () => {
    await mk()
    const created = auth.createPlatformUser({ username: "wx100001", name: "成员", email: "member@example.com" })
    if (!created.ok) throw new Error(created.code)
    const id = created.user.id
    expect(auth.channelOwnerVersion(1)).toBeUndefined()
    expect(auth.channelOwnerVersion(id)).toBeUndefined()
    auth.changePassword(id, created.initialPassword, NEW_PASS)
    const version = auth.channelOwnerVersion(id)
    expect(version).toBeDefined()
    auth.setPlatformUserEnabled(id, false, 1)
    expect(auth.channelOwnerVersion(id)).toBeUndefined()
    auth.setPlatformUserEnabled(id, true, 1)
    expect(auth.channelOwnerVersion(id)).toBeGreaterThan(version!)
    auth.resetPlatformPassword(id)
    expect(auth.channelOwnerVersion(id)).toBeUndefined()
    writeFileSync(path.join(dir, "eabot_config", "smbot_admin_users.json"), "{")
    expect(auth.channelOwnerVersion(id)).toBeUndefined()
  })

  it("只认启用且角色为 admin 的账号，账号文件变化后立即刷新", async () => {
    await mk()
    // 创建接口不再出管理员：角色为 admin 的另一个账号只能来自旧数据。
    const legacyId = appendLegacyAdmin(auth, path.join(dir, "eabot_config"), "wx100001", { password: NEW_PASS })
    expect(auth.isAdminOwner(1)).toBe(true)
    expect(auth.isAdminOwner(legacyId)).toBe(true)
    expect(auth.isAdminOwner(999)).toBe(false)
    expect(auth.setPlatformUserEnabled(legacyId, false, 1)).toMatchObject({ ok: true })
    expect(auth.isAdminOwner(legacyId)).toBe(false)
    expect(auth.isAdminOwner(1)).toBe(true)
  })

  it("普通成员不是任何资源的管理员归属；账号文件不可用时 fail closed", async () => {
    await mk()
    const created = auth.createPlatformUser({ username: "wx100001", name: "张三", email: "z@example.com" })
    if (!created.ok) throw new Error(created.code)
    expect(auth.isAdminOwner(created.user.id)).toBe(false)
    rmSync(path.join(dir, "eabot_config", "smbot_admin_users.json"))
    expect(auth.isAdminOwner(1)).toBe(false)
  })

  it("瞬时读失败不会被缓存：账号文件没变时下一次调用立即重读，不把共享助手永久拒绝", async () => {
    await mk()
    const svc = new AuthService({ dir: path.join(dir, "eabot_config"), env: { [ADMIN_PASSWORD_ENV]: TEST_PASS } })
    // users() 是生产的私有读取入口：测试只在实例上注入瞬时读故障，不扩大生产的可见性。
    type UsersReader = { users: () => unknown[] }
    const reader = svc as unknown as UsersReader
    const readUsers = reader.users
    let failing = false
    const spy = vi.spyOn(reader, "users").mockImplementation(function (this: UsersReader) {
      if (failing) throw new AccountStoreError()
      return readUsers.call(this)
    })
    try {
      // 冷缓存时读失败：本次 fail closed。
      failing = true
      expect(svc.isAdminOwner(1)).toBe(false)
      failing = false
      // 账号文件元数据未变：读取失败的结果不得留在缓存里，下一次调用必须重读并恢复。
      expect(svc.isAdminOwner(1)).toBe(true)
      // 成功结果照常按文件元数据缓存：之后的读失败不影响已缓存的结论。
      failing = true
      expect(svc.isAdminOwner(1)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("自助改密的写故障", () => {
  const chg = (cookie: string, currentPassword: string, newPassword: string) =>
    app.inject({ method: "POST", url: "/api/auth/change-password", headers: { cookie }, payload: { currentPassword, newPassword } })

  it("会话文件写失败：密码已落盘，仍按成功返回并标记需重新登录；当前会话被版本拒绝，不回显路径", async () => {
    await mk()
    const c = cookieOf(await login())
    const sessionsPath = path.join(dir, "eabot_config", "smbot_admin_sessions.json")
    const before = readFileSync(sessionsPath, "utf8")
    // 会话文件读取正常，但落盘失败
    const restore = failRenameTo(sessionsPath)
    let r: Awaited<ReturnType<typeof chg>>
    try {
      r = await chg(c, TEST_PASS, NEW_PASS)
    } finally {
      restore()
    }
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true, reloginRequired: true })
    expect(r.body).not.toContain("smbot-auth-")
    expect(r.body).not.toContain(".tmp")
    // 会话文件没有被改写：当前会话仍是旧版本，下一次请求被拒绝
    expect(readFileSync(sessionsPath, "utf8")).toBe(before)
    expectNoTempFiles(path.dirname(sessionsPath))
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401)
    expect((await login("admin", TEST_PASS)).statusCode).toBe(401)
    expect((await login("admin", NEW_PASS)).statusCode).toBe(200)
  })

  it("账号文件写失败：固定文案且不回显路径，旧密码与当前会话继续有效，恢复后可正常改密", async () => {
    await mk()
    const c = cookieOf(await login())
    const usersPath = path.join(dir, "eabot_config", "smbot_admin_users.json")
    const before = readFileSync(usersPath, "utf8")
    const restore = failRenameTo(usersPath)
    let r: Awaited<ReturnType<typeof chg>>
    try {
      r = await chg(c, TEST_PASS, NEW_PASS)
    } finally {
      restore()
    }
    expect(r.statusCode).toBe(500)
    expect(readFileSync(usersPath, "utf8")).toBe(before)
    expectNoTempFiles(path.dirname(usersPath))
    expect(r.json()).toEqual({ ok: false, error: "账号保存失败，请稍后重试", code: "account_store_write_failed" })
    expect(r.body).not.toContain("smbot-auth-")
    expect((await login("admin", TEST_PASS)).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(200)
    expect((await chg(c, TEST_PASS, NEW_PASS)).json()).toEqual({ ok: true })
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(200)
  })
})

describe("个人资料显示名", () => {
  const usersFile = () => path.join(dir, "eabot_config", "smbot_admin_users.json")
  const sessionsFile = () => path.join(dir, "eabot_config", "smbot_admin_sessions.json")
  const usersJson = () => readFileSync(usersFile(), "utf8")
  const adminRow = () => JSON.parse(usersJson()).users[0]
  const me = (cookie: string) => app.inject({ url: "/api/auth/me", headers: { cookie } })
  /** 以 JSON 发送 PUT /api/auth/profile。 */
  const put = (payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "PUT", url: "/api/auth/profile", headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify(payload) })
  const label = (v: unknown) => JSON.stringify(v) ?? "no-body"

  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const avatarDir = () => path.join(dir, "data", "smbot-dev", "profile-avatars")

  it("单独换头像不固化姓名，上传和显示名可一起保存，重启仍在，恢复默认后删除旧图并拒绝旧版本", async () => {
    await mk()
    const cookie = cookieOf(await login())
    const preset = j(await put({ avatar: { value: "cat", revision: null } }, { cookie })).user.avatar
    expect(preset.value).toBe("cat")
    expect(adminRow()).not.toHaveProperty("displayName")
    expect(j(await login()).user.avatar).toEqual(preset)
    const uploaded = j(await put({ displayName: "小乔", avatar: { value: png, revision: preset.revision } }, { cookie })).user
    expect(uploaded.avatar.value).toBe(png)
    expect(uploaded.displayName).toBe("小乔")
    expect(usersJson()).not.toContain(png)
    expect(readdirSync(avatarDir())).toHaveLength(1)
    await restart()
    expect(j(await me(cookie)).user).toEqual(uploaded)
    expect(j(await put({ displayName: "小乔二号" }, { cookie })).user.avatar).toEqual(uploaded.avatar)
    const stale = await put({ displayName: "覆盖", avatar: preset }, { cookie })
    expect(stale.statusCode).toBe(409)
    expect(j(await me(cookie)).user.displayName).toBe("小乔二号")
    const reset = j(await put({ avatar: { value: null, revision: uploaded.avatar.revision } }, { cookie })).user.avatar
    expect(reset.value).toBeNull()
    expect(readdirSync(avatarDir())).toEqual([])
    expect((await put({ avatar: { value: "cat", revision: null } }, { cookie })).statusCode).toBe(409)
    expect(j(await me(cookie)).user.avatar).toEqual(reset)
  })

  it("成员需先改密，只能设置自己的头像，名册不暴露图片", async () => {
    await mk()
    const admin = cookieOf(await login())
    const created = auth.createPlatformUser({ username: "t00990002", name: "李四", email: "test@example.com" })
    if (!created.ok) throw new Error("账号创建失败")
    const cookie = cookieOf(await login(created.user.username, created.initialPassword))
    const change = { avatar: { value: png, revision: null } }
    expect((await put(change, { cookie })).statusCode).toBe(403)
    await app.inject({ method: "POST", url: "/api/auth/change-password", headers: { cookie },
      payload: { currentPassword: created.initialPassword, newPassword: NEW_PASS } })
    expect((await put(change)).statusCode).toBe(401)
    expect((await put(change, { cookie, origin: "https://other.example" })).statusCode).toBe(403)
    expect((await put({ ...change, id: 1 }, { cookie })).statusCode).toBe(400)
    expect((await put(change, { cookie })).statusCode).toBe(200)
    expect(j(await me(cookie)).user.avatar.value).toBe(png)
    expect(j(await me(admin)).user).not.toHaveProperty("avatar")
    expect(auth.listPlatformAccounts().find(row => row.id === created.user.id)).not.toHaveProperty("avatar")
  })

  it("畸形、超限图片、外链、越权字段与未知预设都不落盘，也不修改显示名", async () => {
    await mk()
    const cookie = cookieOf(await login())
    const before = usersJson()
    for (const value of ["custom", "lion", "https://example.org/photo", "data:image/svg+xml;base64,AAAA",
      "data:image/png;base64,AAAA", png.slice(0, -4), png + "A".repeat(90_000), {}, 2]) {
      expect((await put({ displayName: "改名", avatar: { value, revision: null } }, { cookie })).statusCode).toBe(400)
    }
    for (const avatar of [{ value: "cat" }, { value: png, revision: "../x" }, { value: png, revision: null, userId: 2 }]) {
      expect((await put({ avatar }, { cookie })).statusCode).toBe(400)
    }
    expect(usersJson()).toBe(before)
    expect(existsSync(avatarDir())).toBe(false)
  })

  it("账号写入失败时撤回新图并保留原图，图片损坏后可继续登录和换头像", async () => {
    await mk()
    const cookie = cookieOf(await login())
    const avatar = j(await put({ avatar: { value: png, revision: null } }, { cookie })).user.avatar
    const files = readdirSync(avatarDir())
    const restore = failRenameTo(usersFile())
    try {
      const failed = await put({ avatar, displayName: "改名" }, { cookie })
      expect(failed.statusCode).toBe(500)
      expect(failed.body).not.toContain(dir)
      expect(readdirSync(avatarDir())).toEqual(files)
      expect(j(await me(cookie)).user.avatar).toEqual(avatar)
    } finally { restore() }
    writeFileSync(path.join(avatarDir(), files[0]!), "invalid")
    expect(j(await login()).user.avatar).toEqual({ value: null, revision: avatar.revision })
    expect((await put({ avatar: { value: "fox", revision: avatar.revision } }, { cookie })).statusCode).toBe(200)
    expect(readdirSync(avatarDir())).toEqual([])
  })

  it("旧记录没有 displayName：登录与 me 回退为 username，账号文件不会为了补字段被改写", async () => {
    await mk()
    const before = usersJson()
    expect(adminRow()).not.toHaveProperty("displayName")
    const r = await login()
    expect(j(r).user).toStrictEqual({ username: "admin", role: "admin", mustChangePassword: false, displayName: "admin" })
    const res = await me(cookieOf(r))
    expect(res.statusCode).toBe(200)
    expect(j(res).user).toStrictEqual({ username: "admin", role: "admin", mustChangePassword: false, displayName: "admin" })
    expect(usersJson()).toBe(before)
  })

  it("手改过的账号文件：displayName 或 name 缺失、空串、纯空白、非字符串，都按 显示名 > 姓名 > 登录账号 逐级回退", async () => {
    await mk()
    const seeded = adminRow()
    // [本人设置的 displayName, 管理员录入的 name, 期望展示]
    const cases: Array<[unknown, unknown, string]> = [
      [undefined, undefined, "legacy"],
      ["", "张三", "张三"],
      ["   ", "张三", "张三"],
      [123, "张三", "张三"],
      [null, "张三", "张三"],
      [" 值班张三 ", "张三", "值班张三"],
      [undefined, "张三", "张三"],
      [undefined, "   ", "legacy"],
      [undefined, 123, "legacy"],
      [undefined, null, "legacy"],
    ]
    const withField = (key: string, value: unknown) => (value === undefined ? {} : { [key]: value })
    const users = cases.map(([displayName, name], i) => ({
      id: i + 1,
      username: `legacy-${i}`,
      passwordHash: seeded.passwordHash,
      mustChangePassword: false,
      createdAt: seeded.createdAt,
      updatedAt: seeded.updatedAt,
      ...withField("name", name),
      ...withField("displayName", displayName),
    }))
    writeFileSync(usersFile(), JSON.stringify({ users }, null, 2))
    for (const [index, [, , expected]] of cases.entries()) {
      const username = `legacy-${index}`
      expect(auth.verifyLogin(username, TEST_PASS)?.displayName, username).toBe(expected === "legacy" ? username : expected)
    }
  })

  it("平台账号：显示名默认取管理员录入的姓名；完成首次改密后才能自行设置，之后管理员重置密码也不丢", async () => {
    await mk()
    const created = auth.createPlatformUser({ username: "t00990001", name: "张三", email: "zhangsan@example.com" })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    // 登录身份带回有效显示名；账号管理接口的投影保持原样，不混入 displayName
    const first = await login("t00990001", created.initialPassword)
    expect(j(first).user).toStrictEqual({ username: "t00990001", role: "user", mustChangePassword: true, displayName: "张三" })
    expect(auth.listPlatformAccounts().find((account) => account.id === created.user.id)).toEqual(created.user)

    const c = cookieOf(first)
    // 未完成首次改密：个人资料与其它非自助接口一样被门禁拦下
    const gated = await put({ displayName: "值班张三" }, { cookie: c })
    expect(gated.statusCode).toBe(403)
    expect(j(gated).code).toBe("password_change_required")
    const changed = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: c },
      payload: { currentPassword: created.initialPassword, newPassword: NEW_PASS },
    })
    expect(changed.statusCode).toBe(200)
    expect((await put({ displayName: "值班张三" }, { cookie: c })).statusCode).toBe(200)
    expect(j(await me(c)).user).toStrictEqual({ username: "t00990001", role: "user", mustChangePassword: false, displayName: "值班张三" })

    // 管理员重置密码：旧密码与该账号的会话失效，本人设置的显示名保留
    const reset = auth.resetPlatformPassword(created.user.id)
    expect(reset.ok).toBe(true)
    if (!reset.ok) return
    expect((await me(c)).statusCode).toBe(401)
    const again = await login("t00990001", reset.initialPassword)
    expect(j(again).user).toStrictEqual({ username: "t00990001", role: "user", mustChangePassword: true, displayName: "值班张三" })
  })

  it("修改显示名：只改 displayName 与 updatedAt，密码、用户名、会话都不动，原 Cookie 继续可用", async () => {
    await mk()
    const c = cookieOf(await login())
    const other = cookieOf(await login())
    const before = adminRow()
    const sessionsBefore = readFileSync(sessionsFile(), "utf8")

    const r = await put({ displayName: "  值班经理  " }, { cookie: c })
    expect(r.statusCode).toBe(200)
    expect(j(r)).toStrictEqual({ ok: true, user: { username: "admin", role: "admin", mustChangePassword: false, displayName: "值班经理" } })

    const after = adminRow()
    // 除 displayName / updatedAt 之外逐字段不变（含 passwordHash、username、id、mustChangePassword、createdAt）
    expect(after).toStrictEqual({ ...before, displayName: "值班经理", updatedAt: after.updatedAt })
    expect(after.updatedAt >= before.updatedAt).toBe(true)
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), "displayName"].sort())
    // 会话文件一字未动：资料变更不销毁、不重发会话
    expect(readFileSync(sessionsFile(), "utf8")).toBe(sessionsBefore)
    expect(auth.sessionCount()).toBe(2)

    expect(j(await me(c)).user.displayName).toBe("值班经理")
    expect((await me(other)).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/admin/status", headers: { cookie: c } })).statusCode).toBe(200)
    // 原密码仍可登录，登录响应带回新的显示名
    const again = await login()
    expect(again.statusCode).toBe(200)
    expect(j(again).user.displayName).toBe("值班经理")
  })

  it("修改后重建服务（等同重启）仍能读到新的显示名，会话也未失效", async () => {
    await mk()
    const c = cookieOf(await login())
    expect((await put({ displayName: "张三" }, { cookie: c })).statusCode).toBe(200)
    await restart()
    const res = await me(c)
    expect(res.statusCode).toBe(200)
    expect(j(res).user.displayName).toBe("张三")
    expect(j(await login()).user.displayName).toBe("张三")
  })

  it("规则与前端一致：先 trim，再按 Unicode 码点计长（40 通过、41 拒绝），只拒绝换行与控制字符", async () => {
    expect(checkDisplayName(" 字\u00a0三\u3000 ")).toEqual({ ok: true, value: "字\u00a0三" })
    expect(checkDisplayName("张三\n")).toEqual({ ok: true, value: "张三" })
    expect(checkDisplayName("字\u00a0三")).toEqual({ ok: true, value: "字\u00a0三" })
    expect(checkDisplayName("😀".repeat(DISPLAY_NAME_MAX))).toEqual({ ok: true, value: "😀".repeat(DISPLAY_NAME_MAX) })
    expect(checkDisplayName("😀".repeat(DISPLAY_NAME_MAX + 1))).toEqual({ ok: false, error: `显示名称最多 ${DISPLAY_NAME_MAX} 个字符` })
    expect(checkDisplayName(42)).toEqual({ ok: false, error: "显示名称必须是字符串" })
    expect(checkDisplayName("  ")).toEqual({ ok: false, error: "显示名称不能为空" })
    // emoji 连写里的 ZWJ（U+200D）、变体选择符（U+FE0F）以及各国文字都放行
    const joined = "\u{1F9D1}\u200D\u{1F4BC}"
    expect(checkDisplayName(joined)).toEqual({ ok: true, value: joined })
    expect(checkDisplayName("\u2764\uFE0F")).toEqual({ ok: true, value: "\u2764\uFE0F" })
    const intl = "Jos\u00E9 N\u00FA\u00F1ez e\u0301 \u0645\u06CC\u200C\u0631\u0648\u0645"
    expect(checkDisplayName(intl)).toEqual({ ok: true, value: intl })
    // 字符规则与前端完全一致：只拒绝 Cc / Zl / Zp，不另加格式字符黑名单
    expect(checkDisplayName("\u5F20\u200B\u4E09").ok).toBe(true)

    await mk()
    const c = cookieOf(await login())
    const max = "😀".repeat(DISPLAY_NAME_MAX)
    expect((await put({ displayName: ` ${max} ` }, { cookie: c })).statusCode).toBe(200)
    expect(adminRow().displayName).toBe(max)
    expect(j(await me(c)).user.displayName).toBe(max)
    const emoji = `张三 ${joined}`
    expect((await put({ displayName: emoji }, { cookie: c })).statusCode).toBe(200)
    expect(adminRow().displayName).toBe(emoji)
  })

  it("字段校验：非字符串、缺字段、空、超长、换行/控制字符一律 400，且不落盘", async () => {
    await mk()
    const c = cookieOf(await login())
    const before = usersJson()
    const bad: unknown[] = [
      null, 123, true, "x", [], {},
      { displayName: null }, { displayName: 123 }, { displayName: ["x"] }, { displayName: { value: "x" } },
      { displayName: "" }, { displayName: "   " }, { displayName: "\u3000" },
      { displayName: "a".repeat(DISPLAY_NAME_MAX + 1) },
      { displayName: "😀".repeat(DISPLAY_NAME_MAX + 1) },
      { displayName: "a\nb" }, { displayName: "a\rb" }, { displayName: "a\tb" },
      { displayName: "a\u0000b" }, { displayName: "a\u000bb" }, { displayName: "a\u0085b" },
      { displayName: "a\u2028b" }, { displayName: "a\u2029b" },
    ]
    for (const payload of bad) {
      const r = await put(payload, { cookie: c })
      expect(r.statusCode, label(payload)).toBe(400)
    }
    // 没有请求体、或不是 JSON 对象（text/plain 原始串）同样 400，并带回 ok:false
    const noBody = await app.inject({ method: "PUT", url: "/api/auth/profile", headers: { cookie: c } })
    expect(noBody.statusCode).toBe(400)
    expect(j(noBody).ok).toBe(false)
    const text = await app.inject({ method: "PUT", url: "/api/auth/profile", headers: { cookie: c, "content-type": "text/plain" }, payload: "{not json" })
    expect(text.statusCode).toBe(400)

    expect(usersJson()).toBe(before)
    expect(j(await me(c)).user.displayName).toBe("admin")
  })

  it("请求体多带字段（用户名、权限、密码哈希、id）一律 400：这些不经过个人资料接口", async () => {
    await mk()
    const c = cookieOf(await login())
    const before = usersJson()
    const extras = [{ username: "root" }, { mustChangePassword: false }, { passwordHash: "scrypt$x" }, { id: 2 }, { role: "superadmin" }]
    for (const extra of extras) {
      const r = await put({ displayName: "新名字", ...extra }, { cookie: c })
      expect(r.statusCode, JSON.stringify(extra)).toBe(400)
      expect(j(r).ok).toBe(false)
    }
    expect(usersJson()).toBe(before)
    expect(j(await me(c)).user).toStrictEqual({ username: "admin", role: "admin", mustChangePassword: false, displayName: "admin" })
  })

  it("未登录、伪造 Cookie、仅 Bearer 令牌、已退出或已过期的会话都不能修改个人资料", async () => {
    await mk()
    const before = usersJson()
    const bearer = { authorization: "Bearer test-token-value" }
    expect((await put({ displayName: "x" })).statusCode).toBe(401)
    expect((await put({ displayName: "x" }, { cookie: `${SESSION_COOKIE}=forged` })).statusCode).toBe(401)
    expect((await put({ displayName: "x" }, bearer)).statusCode).toBe(401)
    expect((await put({ displayName: "x" }, { ...bearer, cookie: `${SESSION_COOKIE}=forged` })).statusCode).toBe(401)
    // 同一个 Bearer 令牌访问其它管理接口是通的：401 来自“令牌方式不能改个人资料”，不是令牌失效
    expect((await app.inject({ url: "/api/admin/status", headers: bearer })).statusCode).toBe(200)

    const c = cookieOf(await login())
    expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: c } })).statusCode).toBe(200)
    expect((await put({ displayName: "x" }, { cookie: c })).statusCode).toBe(401)

    const d = cookieOf(await login())
    auth.expireAllSessions()
    expect((await put({ displayName: "x" }, { cookie: d })).statusCode).toBe(401)
    expect(usersJson()).toBe(before)
  })

  it("落盘失败按写故障口径返回 500 且不报成功，原文件不变；恢复后可以再保存", async () => {
    await mk()
    const c = cookieOf(await login())
    const before = usersJson()
    const restore = failRenameTo(usersFile())
    try {
      const r = await put({ displayName: "新名字" }, { cookie: c })
      // 与自助改密同一套失败口径：固定文案 + 机器可读 code，不回显路径
      expect(r.statusCode).toBe(500)
      expect(r.json()).toEqual({ ok: false, error: "账号保存失败，请稍后重试", code: "account_store_write_failed" })
      expect(r.body).not.toContain("smbot-auth-")
      expect(usersJson()).toBe(before)
      expectNoTempFiles(path.dirname(usersFile()))
      expect(j(await me(c)).user.displayName).toBe("admin")
    } finally {
      restore()
    }
    expect((await put({ displayName: "新名字" }, { cookie: c })).statusCode).toBe(200)
    expect(adminRow().displayName).toBe("新名字")
  })

  it("服务层：账号不存在不是成功；非法值绕过路由也写不进；账号文件读不出来时抛错且不覆盖原文件", async () => {
    await mk()
    expect(auth.updateProfile(999, "新名字")).toBeNull()
    expect(() => auth.updateProfile(1, "bad\nname")).toThrow()
    expect(adminRow()).not.toHaveProperty("displayName")
    for (const broken of ['{"users": [', '{"users": "nope"}', "[]", "null"]) {
      writeFileSync(usersFile(), broken)
      expect(() => auth.updateProfile(1, "新名字"), broken).toThrow()
      expect(usersJson()).toBe(broken)
    }
  })

  it("改过显示名后仍能正常改密码，显示名保留", async () => {
    await mk()
    const c = cookieOf(await login())
    expect((await put({ displayName: "张三" }, { cookie: c })).statusCode).toBe(200)
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: c },
      payload: { currentPassword: TEST_PASS, newPassword: NEW_PASS },
    })
    expect(r.statusCode).toBe(200)
    expect(j(await login("admin", NEW_PASS)).user).toStrictEqual({ username: "admin", role: "admin", mustChangePassword: false, displayName: "张三" })
  })
})

describe("登录限流", () => {
  it("同一 IP 连续失败 5 次后 429；成功后清零；反代按 X-Forwarded-For 区分", async () => {
    await mk()
    for (let i = 0; i < 5; i++) {
      expect((await login("admin", "bad")).statusCode).toBe(401)
    }
    const r = await login()
    expect(r.statusCode).toBe(429)
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0)
    expect((await login("admin", TEST_PASS, { "x-forwarded-for": "203.0.113.9" })).statusCode).toBe(200)
  })

  it("限流器：窗口过后恢复；成功后清零", () => {
    const l = new LoginLimiter(3, 1000)
    for (let i = 0; i < 3; i++) l.fail("ip", 0)
    expect(l.blockedFor("ip", 500)).toBeGreaterThan(0)
    expect(l.blockedFor("ip", 1001)).toBe(0)
    l.fail("ip", 2000)
    l.reset("ip")
    expect(l.blockedFor("ip", 2001)).toBe(0)
  })

  it("失败登录有固定延迟（防暴力）", async () => {
    await mk({ failDelayMs: 120 })
    const t = Date.now()
    await login("admin", "bad")
    expect(Date.now() - t).toBeGreaterThanOrEqual(110)
  })
})

describe("无 body 的 POST", () => {
  it("logout 带任意 content-type 也不会 415", async () => {
    await mk()
    const c = cookieOf(await login())
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie: c, "content-type": "application/x-www-form-urlencoded" },
    })
    expect(r.statusCode).toBe(200)
  })
})

describe("用户文件", () => {
  it("用户与会话落在配置目录的 json 文件中", async () => {
    await mk()
    await login()
    expect(existsSync(path.join(dir, "eabot_config", "smbot_admin_users.json"))).toBe(true)
    expect(existsSync(path.join(dir, "eabot_config", "smbot_admin_sessions.json"))).toBe(true)
  })
})
