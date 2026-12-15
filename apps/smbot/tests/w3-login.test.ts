/**
 * 员工目录登录与自动续签单测（本地桩登录服务 + 本地桩目录服务，合成 Cookie，绝不触网、绝不真实登录）。
 *
 * 覆盖：交互登录成功 / 失败 / 取消；静默续签成功、会话过期超时、冷却、并发合并、定时续签；
 * 查询遇到登录失效时自动续签并重试；管理接口的登录会话与同源校验，以及响应不含 Cookie。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { MessagePushService } from "../src/message-push/service.js"
import { W3_COOKIE_FILE, W3EmployeeDirectory } from "../src/message-push/w3-directory.js"
import { W3DirectoryLogin, type W3DirectoryLoginOptions } from "../src/message-push/w3-login.js"
import { STUB_COOKIE, W3DirectoryStub } from "./w3-directory-stub.js"

const PASSWORD = "isolated-push-test-password"
const LOGIN_COOKIE = `hwsso_login=stub-sso; ${STUB_COOKIE}`
const EMPLOYEES = [
  { name: "合成同名", employeeNo: "TEST-01", account: "x00999981", active: true },
  { name: "合成同名", employeeNo: "TEST-02", account: "x00999982", active: true },
]

/** 桩登录服务：/longpolling 按测试设定 hold、立即响应，或在带现有 Cookie 时自动放行（静默续签）。 */
class IdaasStub {
  url = ""
  hold = true
  status = 200
  raw: string | null = null
  body: unknown = { cookie: LOGIN_COOKIE, msg: "stub-token", user: { userAccount: "x00999981" } }
  /** 静默续签：请求带现有 Cookie 时立即返回换新的 Cookie。 */
  auto = false
  rotatedCookie = `hwsso_login=stub-sso-2; ${STUB_COOKIE}`
  pollCount = 0
  loginPageCount = 0
  private pending: (() => void) | null = null
  private server: Server | undefined

  async start(): Promise<string> {
    const server = createServer((req, res) => { void this.handle(req, res) })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    this.server = server
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return this.url
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
  }

  /** 放行：立即响应已挂起的请求；之后才到达的请求也立即响应（避免与请求到达的时序竞争）。 */
  release(): void {
    this.hold = false
    const respond = this.pending
    this.pending = null
    respond?.()
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for await (const _chunk of req) { /* 读空请求体 */ }
    if (req.url?.startsWith("/login")) {
      this.loginPageCount++
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<html>stub login page</html>")
      return
    }
    if (!req.url?.startsWith("/longpolling")) {
      res.writeHead(404)
      res.end()
      return
    }
    this.pollCount++
    const respond = () => {
      if (this.raw !== null) {
        res.writeHead(this.status, { "content-type": "text/html" })
        res.end(this.raw)
        return
      }
      const payload = this.auto ? { cookie: this.rotatedCookie, msg: "stub-token", user: { userAccount: "x00999981" } } : this.body
      res.writeHead(this.status, { "content-type": "application/json" })
      res.end(JSON.stringify(payload))
    }
    if (!this.hold || (this.auto && (req.headers.cookie ?? "").includes(STUB_COOKIE))) {
      respond()
      return
    }
    this.pending = respond
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-w3-login-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  const stub = new W3DirectoryStub(EMPLOYEES)
  const idaas = new IdaasStub()
  await stub.start()
  await idaas.start()
  const logins: W3DirectoryLogin[] = []
  cleanups.push(async () => {
    for (const login of logins) login.stopKeeper()
    await idaas.stop()
    await stub.stop()
    rmSync(baseDir, { recursive: true, force: true })
  })
  const directory = new W3EmployeeDirectory({ baseDir, url: stub.url })
  const logs: string[] = []
  const make = (opts: Partial<W3DirectoryLoginOptions> = {}) => {
    const login = new W3DirectoryLogin({
      baseDir, idaasBase: idaas.url, verify: cookie => directory.whoami(cookie), log: message => logs.push(message), ...opts,
    })
    logins.push(login)
    return login
  }
  return { baseDir, stub, idaas, directory, logs, make, cookieFile: path.join(baseDir, "eabot_config", W3_COOKIE_FILE) }
}

const settled = (login: W3DirectoryLogin) => vi.waitFor(() => expect(login.state().status).not.toBe("waiting"), { timeout: 3_000 })

describe("员工目录登录与自动续签（IDaaS 浏览器 SSO + 长轮询）", () => {
  it("登录成功后原子写入 Cookie，目录立即可用；响应与日志不含 Cookie", async () => {
    const f = await setup()
    const login = f.make()
    const started = login.start()
    expect(started.status).toBe("waiting")
    if (started.status !== "waiting") throw new Error("expected waiting")
    expect(started.loginUrl).toMatch(new RegExp(`^${f.idaas.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/login\\?clientId=[0-9a-f-]{36}$`))
    expect(login.start()).toEqual(started)
    f.idaas.release()
    await settled(login)
    expect(login.state()).toMatchObject({ status: "done", account: "x00999981" })
    expect(readFileSync(f.cookieFile, "utf8").trim()).toBe(LOGIN_COOKIE)
    expect(existsSync(`${f.cookieFile}.tmp`)).toBe(false)
    expect((await f.directory.search("合成同名", () => true)).employees).toHaveLength(2)
    expect(JSON.stringify(login.state())).not.toContain("stub-sso")
    expect(f.logs.join("\n")).not.toContain("stub-sso")
  })

  it("目录接口不接受该 Cookie 时失败且不落盘", async () => {
    const f = await setup()
    f.stub.mode = "unauthorized"
    const login = f.make()
    login.start()
    f.idaas.release()
    await settled(login)
    const state = login.state()
    expect(state.status).toBe("failed")
    if (state.status !== "failed") throw new Error("expected failed")
    expect(state.error).toContain("登录已失效")
    expect(existsSync(f.cookieFile)).toBe(false)
  })

  it("未完成 SSO、非 JSON、HTTP 错误与超时都失败且不落盘", async () => {
    const f = await setup()
    const cases: Array<{ name: string; prepare: () => void; expect: RegExp; timeout?: number }> = [
      { name: "缺 hwsso_login", prepare: () => { f.idaas.body = { cookie: STUB_COOKIE, msg: "t" } }, expect: /hwsso_login/ },
      { name: "非 JSON", prepare: () => { f.idaas.raw = "<html>login</html>" }, expect: /不是 JSON/ },
      { name: "HTTP 500", prepare: () => { f.idaas.status = 500 }, expect: /HTTP 500/ },
      { name: "无 Cookie 字段", prepare: () => { f.idaas.body = { msg: "t" } }, expect: /未返回 Cookie/ },
      { name: "超时", prepare: () => { /* 不 release */ }, expect: /等待登录超时/, timeout: 50 },
    ]
    for (const item of cases) {
      f.idaas.hold = true
      f.idaas.status = 200
      f.idaas.raw = null
      f.idaas.body = { cookie: LOGIN_COOKIE, msg: "stub-token", user: { userAccount: "x00999981" } }
      item.prepare()
      const login = f.make({ pollTimeoutMs: item.timeout ?? 2_000 })
      login.start()
      if (item.name !== "超时") f.idaas.release()
      await settled(login)
      const state = login.state()
      expect(state.status, item.name).toBe("failed")
      if (state.status === "failed") expect(state.error, item.name).toMatch(item.expect)
      expect(existsSync(f.cookieFile), item.name).toBe(false)
    }
  })

  it("取消后回到 idle，迟到的登录响应不覆盖状态", async () => {
    const f = await setup()
    const login = f.make()
    login.start()
    expect(login.cancel()).toEqual({ status: "idle" })
    f.idaas.release()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(login.state()).toEqual({ status: "idle" })
    expect(existsSync(f.cookieFile)).toBe(false)
  })

  it("静默续签：带上现有 Cookie 重走登录换取新 Cookie；会话过期时超时放弃并进入冷却", async () => {
    const f = await setup()
    writeFileSync(f.cookieFile, `${LOGIN_COOKIE}\n`)
    const login = f.make({ renewTimeoutMs: 100, renewCooldownMs: 5_000 })
    f.idaas.auto = true
    expect(await login.renew()).toBe(true)
    expect(readFileSync(f.cookieFile, "utf8").trim()).toBe(f.idaas.rotatedCookie)
    expect(existsSync(`${f.cookieFile}.tmp`)).toBe(false)
    expect(f.idaas.loginPageCount).toBe(1)
    expect(f.idaas.pollCount).toBe(1)
    // 会话已过期：桩不再自动放行，长轮询一直等待 → 超时放弃，文件保持不变。
    f.idaas.auto = false
    expect(await login.renew()).toBe(false)
    expect(readFileSync(f.cookieFile, "utf8").trim()).toBe(f.idaas.rotatedCookie)
    expect(f.idaas.pollCount).toBe(2)
    // 冷却期内不再请求。
    expect(await login.renew()).toBe(false)
    expect(f.idaas.pollCount).toBe(2)
    expect(f.logs.join("\n")).toContain("自动续签未成功")
    expect(f.logs.join("\n")).not.toContain("stub-sso")
  })

  it("没有 Cookie 文件时不发起续签；并发续签合并为一次", async () => {
    const f = await setup()
    const login = f.make({ renewTimeoutMs: 1_000 })
    expect(await login.renew()).toBe(false)
    expect(f.idaas.pollCount).toBe(0)
    writeFileSync(f.cookieFile, `${LOGIN_COOKIE}\n`)
    f.idaas.auto = true
    expect(await Promise.all([login.renew(), login.renew(), login.renew()])).toEqual([true, true, true])
    expect(f.idaas.pollCount).toBe(1)
  })

  it("定时续签：到点自动换新，停止后不再请求", async () => {
    const f = await setup()
    writeFileSync(f.cookieFile, `${LOGIN_COOKIE}\n`)
    f.idaas.auto = true
    const login = f.make({ renewTimeoutMs: 1_000 })
    login.startKeeper(20)
    await vi.waitFor(() => expect(f.idaas.pollCount).toBeGreaterThanOrEqual(2), { timeout: 2_000 })
    login.stopKeeper()
    // 停止前已发起的续签收尾后，计数不再变化（先等它收尾再取基准，避免时序竞争）。
    await new Promise(resolve => setTimeout(resolve, 120))
    const after = f.idaas.pollCount
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(f.idaas.pollCount).toBe(after)
  })

  it("查询遇到登录失效时自动续签并重试一次；续签也失败才报登录失效", async () => {
    const f = await setup()
    writeFileSync(f.cookieFile, `${LOGIN_COOKIE}\n`)
    const login = f.make({ renewTimeoutMs: 100, renewCooldownMs: 5_000 })
    const directory = new W3EmployeeDirectory({ baseDir: f.baseDir, url: f.stub.url, cacheTtlMs: 0, renew: () => login.renew() })
    // 旧 Cookie 失效：目录只认换新后的 Cookie，登录服务会自动放行换新。
    f.stub.requiredCookie = "stub_session=good2"
    f.idaas.auto = true
    f.idaas.rotatedCookie = "hwsso_login=stub-sso-2; stub_session=good2"
    expect((await directory.search("合成同名", () => true)).employees).toHaveLength(2)
    expect(readFileSync(f.cookieFile, "utf8").trim()).toBe("hwsso_login=stub-sso-2; stub_session=good2")
    // 续签也救不了（会话过期）：这次查询按登录失效处理，不无限重试。
    f.idaas.auto = false
    f.stub.requiredCookie = "stub_session=good3"
    const before = f.stub.requests.length
    await expect(directory.search("合成同名", () => true)).rejects.toMatchObject({ status: 503, code: "directory_unavailable" })
    expect(f.stub.requests.length).toBe(before + 1)
  })

  it("失败文案抹掉任何 name=value 片段", async () => {
    const f = await setup()
    const login = new W3DirectoryLogin({
      baseDir: f.baseDir,
      idaasBase: f.idaas.url,
      pollTimeoutMs: 2_000,
      verify: async () => ({ ok: false, account: null, reason: "接口拒绝 hwsso_login=stub-sso; other=1" }),
    })
    login.start()
    f.idaas.release()
    await settled(login)
    const state = login.state()
    expect(state.status).toBe("failed")
    if (state.status === "failed") {
      expect(state.error).not.toContain("stub-sso")
      expect(state.error).toContain("***")
    }
  })

  it("管理接口：仅登录会话且同源可用；状态、发起、取消走通且不含 Cookie", async () => {
    const f = await setup()
    const loader = new ConfigLoader(f.baseDir)
    atomicWriteJson(loader.configPath(), { access_policy: emptyAccessPolicy() })
    loader.load()
    const env = { SMBOT_ADMIN_PASSWORD: PASSWORD, SMBOT_DATA_MODE: "isolated" }
    const auth = new AuthService({ dir: loader.configDir(), env })
    const accessPolicy = () => loader.accessPolicy()
    const messenger = new Messenger(new OutboxTransport(null), { accessPolicy, chunkGapMs: 0 })
    const login = f.make()
    const app: FastifyInstance = Fastify()
    cleanups.push(() => app.close())
    await registerAdminRoutes(app, {
      baseDir: f.baseDir, loader, auth, env, token: "isolated-management-bearer", ports: resolvePorts(env), accessPolicy,
      hostDiagnostics: false,
      messagePush: new MessagePushService({ baseDir: f.baseDir, mode: "outbox", messenger, directory: f.directory }),
      messagePushDirectoryLogin: login,
      pushDispatch: (text, recipient, actor, recheck) => messenger.push(text, recipient, actor, "immediate", recheck),
    })
    const URL_PATH = "/api/admin/message-push/directory/login"
    expect((await app.inject({ method: "GET", url: URL_PATH })).statusCode).toBe(401)
    expect((await app.inject({ method: "POST", url: URL_PATH, headers: { authorization: "Bearer isolated-management-bearer" } })).statusCode).toBe(401)
    const result = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: PASSWORD } })
    const cookie = `${SESSION_COOKIE}=${result.cookies.find(({ name }) => name === SESSION_COOKIE)?.value}`
    expect((await app.inject({ method: "POST", url: URL_PATH, headers: { cookie, origin: "https://different.invalid", host: "localhost" } })).statusCode).toBe(403)

    const idle = await app.inject({ method: "GET", url: URL_PATH, headers: { cookie } })
    expect(idle.json()).toEqual({ status: "idle" })
    const started = await app.inject({ method: "POST", url: URL_PATH, headers: { cookie } })
    expect(started.json().status).toBe("waiting")
    expect((await app.inject({ method: "GET", url: URL_PATH, headers: { cookie } })).json().status).toBe("waiting")
    f.idaas.release()
    await settled(login)
    const done = await app.inject({ method: "GET", url: URL_PATH, headers: { cookie } })
    expect(done.json()).toMatchObject({ status: "done", account: "x00999981" })
    expect(done.body).not.toContain("stub-sso")
    expect((await app.inject({ method: "DELETE", url: URL_PATH, headers: { cookie } })).json()).toMatchObject({ status: "done" })
  })
})
