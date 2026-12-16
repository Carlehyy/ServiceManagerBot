import Fastify from "fastify"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AuthService, LoginLimiter, SESSION_COOKIE, hashPassword, verifyPassword, initialAdminPassword, ADMIN_PASSWORD_ENV } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

const TEST_PASS = "test-pass-ok1"
const NEW_PASS = "new-pass-123"
const OTHER_PASS = "another-pass-9"

let app: ReturnType<typeof Fastify> extends infer T ? any : never
let dir: string
let auth: AuthService

function cookieOf(r: { headers: Record<string, unknown> }): string {
  return String(([] as string[]).concat((r.headers["set-cookie"] as string | string[] | undefined) ?? [])[0] ?? "").split(";")[0] ?? ""
}

async function mk(extra: { failDelayMs?: number; env?: NodeJS.Dict<string>; token?: string } = {}) {
  dir = mkdtempSync(path.join(tmpdir(), "smbot-auth-"))
  mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
  mkdirSync(path.join(dir, "data"), { recursive: true })
  writeFileSync(path.join(dir, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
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

async function login(u = "admin", p = TEST_PASS, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: "/api/auth/login", payload: { username: u, password: p }, headers })
}

afterEach(async () => {
  if (app) await app.close()
})

const j = (r: { body: string }) => JSON.parse(r.body)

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

  it("登录成功：下发 httpOnly + SameSite=Lax 会话 Cookie，服务端只存哈希，不把令牌写入 Cookie", async () => {
    await mk()
    const r = await login()
    expect(r.statusCode).toBe(200)
    expect(j(r).user).toEqual({ username: "admin", role: "admin", mustChangePassword: false })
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

describe("自助改密的写故障", () => {
  const chg = (cookie: string, currentPassword: string, newPassword: string) =>
    app.inject({ method: "POST", url: "/api/auth/change-password", headers: { cookie }, payload: { currentPassword, newPassword } })

  it("会话文件写失败：密码已落盘，仍按成功返回并标记需重新登录；当前会话被版本拒绝，不回显路径", async () => {
    await mk()
    const c = cookieOf(await login())
    const sessionsPath = path.join(dir, "eabot_config", "smbot_admin_sessions.json")
    const before = readFileSync(sessionsPath, "utf8")
    // 占用 .tmp 路径：会话文件读取正常，但写入失败
    const blocked = `${sessionsPath}.tmp`
    mkdirSync(blocked)
    const r = await chg(c, TEST_PASS, NEW_PASS)
    rmSync(blocked, { recursive: true, force: true })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true, reloginRequired: true })
    expect(r.body).not.toContain("smbot-auth-")
    expect(r.body).not.toContain(".tmp")
    // 会话文件没有被改写：当前会话仍是旧版本，下一次请求被拒绝
    expect(readFileSync(sessionsPath, "utf8")).toBe(before)
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401)
    expect((await login("admin", TEST_PASS)).statusCode).toBe(401)
    expect((await login("admin", NEW_PASS)).statusCode).toBe(200)
  })

  it("账号文件写失败：固定文案且不回显路径，旧密码与当前会话继续有效，恢复后可正常改密", async () => {
    await mk()
    const c = cookieOf(await login())
    const blocked = path.join(dir, "eabot_config", "smbot_admin_users.json.tmp")
    mkdirSync(blocked)
    const r = await chg(c, TEST_PASS, NEW_PASS)
    rmSync(blocked, { recursive: true, force: true })
    expect(r.statusCode).toBe(500)
    expect(r.json()).toEqual({ ok: false, error: "账号保存失败，请稍后重试", code: "account_store_write_failed" })
    expect(r.body).not.toContain("smbot-auth-")
    expect((await login("admin", TEST_PASS)).statusCode).toBe(200)
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(200)
    expect((await chg(c, TEST_PASS, NEW_PASS)).json()).toEqual({ ok: true })
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(200)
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
