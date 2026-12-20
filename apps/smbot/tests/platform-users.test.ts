/**
 * 平台账号管理路由：/api/admin/platform-users（列表 / 创建 / 重置密码 / 停用启用）。
 *
 * - 只对“管理员 Cookie 会话 + 同源”开放：匿名 401、仅 Bearer 403 session_required、成员 403 admin_required、
 *   待首次改密的管理员 403 password_change_required、跨站 403 origin_rejected；全部响应 no-store。
 * - 创建一律是普通成员：管理员只有保留账号 admin 一个，显式要求 admin 被拒（reserved_role）；列表也不列出 admin。
 *   旧数据里已是 admin 的账号照常列出、照常生效，各项保护用带外写入的存量管理员行来验证。
 * - 重置 / 停用 / 启用推进凭据版本：目标账号的登录与已有会话立即失效，重新启用后旧会话不恢复。
 * - 保护：保留账号 admin 不能重置 / 停用；不能停用自己；至少保留一名启用的管理员。
 * - 审计只写操作人 / 动作 / 目标 / 固定文案，不含邮箱、姓名、口令、哈希、路径与底层异常。
 * - 存储故障是固定口径：读失败 503 account_store_unavailable，写不进 500 account_store_write_failed。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { createHash } from "node:crypto"
import fs, { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { readAdminAudit, type AdminAuditRecord } from "../src/admin/audit.js"
import { AccountStoreError, ADMIN_PASSWORD_ENV, AuthService, SESSIONS_FILE, SESSION_COOKIE, USERS_FILE, hashPassword } from "../src/admin/auth.js"
import {
  PLATFORM_USERS_ITEM_PATH,
  PLATFORM_USERS_PATH,
  PLATFORM_USERS_RESET_PATH,
  accountStoreFailure,
  isPlatformUserRoute,
  isPlatformUsersPath,
  routeAccessKind,
} from "../src/admin/platform-users.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { appendLegacyAdmin } from "./fixtures/legacy-admin.js"

const TOKEN = "test-token-value"
const ADMIN_PASS = "admin-pass-123"
const ACCOUNT_PASS = "account-pass-123"
const LIST = PLATFORM_USERS_PATH
const CREATE = PLATFORM_USERS_PATH
const item = (id: number | string) => `${LIST}/${id}`
const reset = (id: number | string) => `${LIST}/${id}/reset-password`

let app: FastifyInstance
let dir: string
let auth: AuthService

async function mk(options: { users?: unknown; sessions?: unknown; rawUsers?: string } = {}) {
  dir = mkdtempSync(path.join(tmpdir(), "smbot-platform-users-"))
  mkdirSync(path.join(dir, "eabot_config"), { recursive: true })
  mkdirSync(path.join(dir, "data"), { recursive: true })
  writeFileSync(path.join(dir, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  if (options.rawUsers !== undefined) writeFileSync(path.join(dir, "eabot_config", USERS_FILE), options.rawUsers)
  else if (options.users !== undefined) writeFileSync(path.join(dir, "eabot_config", USERS_FILE), JSON.stringify(options.users))
  if (options.sessions !== undefined) writeFileSync(path.join(dir, "eabot_config", SESSIONS_FILE), JSON.stringify(options.sessions))
  const loader = new ConfigLoader(dir)
  loader.load()
  const env = { [ADMIN_PASSWORD_ENV]: ADMIN_PASS }
  auth = new AuthService({ dir: path.join(dir, "eabot_config"), env })
  app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: dir,
    loader,
    token: TOKEN,
    hostDiagnostics: false,
    auth,
    failDelayMs: 0,
    env,
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  if (app) await app.close()
})

const cookieOf = (r: { headers: Record<string, unknown> }): string =>
  String(([] as string[]).concat((r.headers["set-cookie"] as string | string[] | undefined) ?? [])[0] ?? "").split(";")[0] ?? ""

/** 管理员（内置 admin；部署时显式配置了初始口令，不强制改密）的会话。 */
async function adminCookie(): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: ADMIN_PASS } })
  expect(r.statusCode).toBe(200)
  return cookieOf(r)
}

/**
 * 建一个平台成员账号（创建接口只出普通成员）。finish=false 时停在“初始密码待修改”的状态（登录得到的就是待首次改密的会话）；
 * finish=true 时完成首次改密，返回可直接使用的会话。
 */
async function newAccount(username: string, finish = true) {
  const created = auth.createPlatformUser({ username, name: `成员${username.slice(-2)}`, email: `${username}@example.com` })
  if (!created.ok) throw new Error(created.code)
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: created.initialPassword } })
  expect(login.statusCode).toBe(200)
  const cookie = cookieOf(login)
  if (!finish) return { cookie, id: created.user.id, initialPassword: created.initialPassword }
  const changed = await app.inject({
    method: "POST", url: "/api/auth/change-password", headers: { cookie },
    payload: { currentPassword: created.initialPassword, newPassword: ACCOUNT_PASS },
  })
  expect(changed.statusCode, changed.body).toBe(200)
  return { cookie, id: created.user.id, initialPassword: created.initialPassword }
}

/**
 * 存量的第二个管理员：创建接口已不再出管理员，只能来自旧数据，所以直接写进账号文件（口令固定为 ACCOUNT_PASS）。
 * pending=true 时停在“初始密码待修改”的状态，登录得到的就是待首次改密的管理员会话。
 */
async function legacyAdmin(username: string, pending = false) {
  const id = appendLegacyAdmin(auth, path.join(dir, "eabot_config"), username, { password: ACCOUNT_PASS, mustChangePassword: pending })
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: ACCOUNT_PASS } })
  expect(login.statusCode).toBe(200)
  return { id, cookie: cookieOf(login) }
}

const memberCookie = async (username = "wx200001") => (await newAccount(username)).cookie

const usersPath = () => path.join(dir, "eabot_config", "smbot_admin_users.json")
const listUsers = async (cookie: string) => (await app.inject({ url: LIST, headers: { cookie } })).json().users as Array<Record<string, any>>
const meStatus = (cookie: string) => app.inject({ url: "/api/auth/me", headers: { cookie } }).then((r) => r.statusCode)
const loginStatus = (username: string, password: string) =>
  app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } }).then((r) => r.statusCode)
const auditText = () => JSON.stringify(readAdminAudit(dir))
const auditWhere = (predicate: (record: AdminAuditRecord) => boolean) => readAdminAudit(dir).filter(predicate)
const expectNoTempFiles = () => expect(readdirSync(path.dirname(usersPath())).filter((name) => name.endsWith(".tmp"))).toEqual([])

/** 让“替换到目标文件”的原子写入失败（不可重试的错误码）；返回解除注入的函数，须在请求完成之后调用。 */
function failRenameTo(target: string): () => void {
  const rename = fs.renameSync
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (path.resolve(String(to)) === path.resolve(target)) throw Object.assign(new Error("synthetic EROFS"), { code: "EROFS" })
    return rename(from, to)
  })
  return () => spy.mockRestore()
}

function failUsersWrite(): () => void {
  return failRenameTo(usersPath())
}

describe("账号管理：管理员会话下的契约", () => {
  it("列表返回不含哈希与版本的账号投影，响应 no-store；只列管理员添加的成员，保留账号 admin 不占一行", async () => {
    await mk()
    await newAccount("wx200001")
    const cookie = await adminCookie()
    const r = await app.inject({ url: LIST, headers: { cookie } })
    expect(r.statusCode).toBe(200)
    expect(r.headers["cache-control"]).toBe("no-store")
    const users = r.json().users
    expect(users.map((u: { username: string; role: string; enabled: boolean }) => [u.username, u.role, u.enabled])).toEqual([
      ["wx200001", "user", true],
    ])
    expect(Object.keys(users[0]).sort()).toEqual(["email", "enabled", "id", "mustChangePassword", "name", "role", "username"])
    expect(r.body).not.toContain('"admin"')
    expect(r.body).not.toContain("scrypt$")
    expect(r.body).not.toContain("credentialsVersion")
    expect(r.body).not.toContain(dir)
  })

  it("创建：一律普通成员，显式要求管理员被拒且不落账号；初始密码仅本次返回，可登录且须改密；角色落盘并在重启后保留", async () => {
    await mk()
    const cookie = await adminCookie()
    const input = (username: string, extra: Record<string, unknown> = {}) => ({ username, name: "张三", email: `${username}@example.com`, ...extra })
    const member = await app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload: input("wx200001") })
    expect(member.statusCode).toBe(201)
    expect(member.headers["cache-control"]).toBe("no-store")
    expect(member.json().user).toMatchObject({ username: "wx200001", name: "张三", role: "user", enabled: true, mustChangePassword: true })
    const memberInitial = String(member.json().initialPassword)
    expect(memberInitial.length).toBeGreaterThanOrEqual(16)
    expect(member.body).not.toContain("scrypt$")
    // 初始密码不再出现在任何接口里：列表与身份接口都只有投影。
    const listing = await app.inject({ url: LIST, headers: { cookie } })
    expect(listing.body).not.toContain(memberInitial)
    expect(Object.keys(listing.json().users[0])).not.toContain("initialPassword")

    // 管理员只有系统保留的 admin 一个：显式要求 admin 角色被拒，不落账号，被拒的原因进审计。
    const rejected = await app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload: input("wx200002", { role: "admin" }) })
    expect(rejected.statusCode).toBe(400)
    expect(rejected.headers["cache-control"]).toBe("no-store")
    expect(rejected.json()).toEqual({ ok: false, error: "管理员只有系统保留的 admin 一个账号，这里只能添加普通成员", code: "reserved_role" })
    expect(rejected.body).not.toContain("initialPassword")
    expect(auditWhere((x) => x.action === "platform-user-create" && !x.allowed).at(-1)).toMatchObject({
      operator: "admin", target: "wx200002", allowed: false, scope: "管理员只有保留账号 admin 一个，拒绝新增管理员",
    })
    expect(auth.listPlatformAccounts().map((u) => u.username)).toEqual(["admin", "wx200001"])

    // 用初始密码登录：身份里带须改密标记，改密前账号管理接口一律 403。
    const first = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "wx200001", password: memberInitial } })
    expect(first.json().user).toEqual({ username: "wx200001", role: "user", mustChangePassword: true, displayName: "张三" })
    expect((await app.inject({ url: LIST, headers: { cookie: cookieOf(first) } })).json().code).toBe("password_change_required")

    // 角色随账号落盘：重启后仍是授权依据。
    const restarted = new AuthService({ dir: path.join(dir, "eabot_config"), env: { [ADMIN_PASSWORD_ENV]: ADMIN_PASS } })
    expect(restarted.listPlatformAccounts().map((u) => [u.username, u.role])).toEqual([["admin", "admin"], ["wx200001", "user"]])
  })

  it("创建被拒：逐项校验，稳定 code 与状态码，不落账号", async () => {
    await mk()
    const cookie = await adminCookie()
    const input = (extra: Record<string, unknown>) => ({ username: "wx200003", name: "李四", email: "wx200003@example.com", ...extra })
    const cases: Array<[string, Record<string, unknown>, number, string]> = [
      ["非法工号", input({ username: "zhang-san" }), 400, "invalid_username"],
      ["工号缺失", input({ username: undefined }), 400, "invalid_username"],
      ["工号不是字符串", input({ username: 123 }), 400, "invalid_username"],
      ["保留账号", input({ username: "admin" }), 409, "reserved_username"],
      ["保留账号大小写与空白变体", input({ username: " ADMIN " }), 409, "reserved_username"],
      ["非法角色", input({ role: "superadmin" }), 400, "invalid_role"],
      ["角色大小写变体", input({ role: "Admin" }), 400, "invalid_role"],
      ["角色不是字符串", input({ role: 1 }), 400, "invalid_role"],
      ["新增管理员", input({ role: "admin" }), 400, "reserved_role"],
      ["非法邮箱", input({ email: "not-an-email" }), 400, "invalid_email"],
      ["邮箱缺失", input({ email: undefined }), 400, "invalid_email"],
      ["姓名为空", input({ name: "   " }), 400, "invalid_name"],
      ["姓名超长", input({ name: "长".repeat(101) }), 400, "invalid_name"],
    ]
    for (const [label, payload, status, code] of cases) {
      const r = await app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload })
      expect(r.statusCode, label).toBe(status)
      expect(r.json().code, label).toBe(code)
      expect(r.headers["cache-control"], label).toBe("no-store")
    }
    const first = await app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload: input({ username: "wx200001" }) })
    expect(first.statusCode).toBe(201)
    const again = await app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload: input({ username: "wx200001" }) })
    expect(again.statusCode).toBe(409)
    expect(again.json().code).toBe("employee_id_conflict")
    // 请求体不是对象（数组 / JSON 标量 / 文本）：不进入任何字段校验。
    const nonObjects: Array<[string, Record<string, string>]> = [
      ["[]", { "content-type": "application/json" }],
      ["null", { "content-type": "application/json" }],
      ["1", { "content-type": "application/json" }],
      ["str", { "content-type": "text/plain" }],
    ]
    for (const [payload, headers] of nonObjects) {
      const r = await app.inject({ method: "POST", url: CREATE, headers: { cookie, ...headers }, payload: payload as never })
      expect(r.statusCode, JSON.stringify(payload)).toBe(400)
      expect(r.json().code, JSON.stringify(payload)).toBe("invalid_request")
    }
    expect(auth.listPlatformAccounts().map((u) => u.username)).toEqual(["admin", "wx200001"])
  })

  it("重置密码：返回新初始密码；旧密码与旧会话失效；新密码登录须改密", async () => {
    await mk()
    const cookie = await adminCookie()
    const target = await newAccount("wx200001")
    expect(await meStatus(target.cookie)).toBe(200)
    const r = await app.inject({ method: "POST", url: reset(target.id), headers: { cookie } })
    expect(r.statusCode).toBe(200)
    expect(r.headers["cache-control"]).toBe("no-store")
    expect(r.json().user).toMatchObject({ id: target.id, username: "wx200001", mustChangePassword: true })
    const next = String(r.json().initialPassword)
    expect(next.length).toBeGreaterThanOrEqual(16)
    expect(next).not.toBe(target.initialPassword)
    // 旧密码、旧会话立即失效。
    expect(await meStatus(target.cookie)).toBe(401)
    expect(await loginStatus("wx200001", ACCOUNT_PASS)).toBe(401)
    const first = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "wx200001", password: next } })
    expect(first.json().user).toEqual({ username: "wx200001", role: "user", mustChangePassword: true, displayName: "成员01" })
  })

  it("重置时会话文件写失败：一次性凭据照常返回，旧会话由已落盘的凭据版本拒绝", async () => {
    await mk()
    const cookie = await adminCookie()
    const target = await newAccount("wx200001")
    const sessionsPath = path.join(dir, "eabot_config", SESSIONS_FILE)
    const before = readFileSync(sessionsPath, "utf8")
    const restore = failRenameTo(sessionsPath)
    let r: Awaited<ReturnType<typeof app.inject>>
    try {
      r = await app.inject({ method: "POST", url: reset(target.id), headers: { cookie } })
    } finally {
      restore()
    }
    expect(r.statusCode).toBe(200)
    expect(r.headers["cache-control"]).toBe("no-store")
    expect(Object.keys(r.json()).sort()).toEqual(["initialPassword", "user"])
    expect(r.body).not.toContain("smbot-platform-users-")
    expect(r.body).not.toContain(".tmp")
    const next = String(r.json().initialPassword)
    // 会话文件保持原样，但残留会话的版本低于账号文件里已落盘的新版本。
    expect(readFileSync(sessionsPath, "utf8")).toBe(before)
    expect(await meStatus(target.cookie)).toBe(401)
    expect(await meStatus(cookie)).toBe(200)
    expect(await loginStatus("wx200001", ACCOUNT_PASS)).toBe(401)
    expect(await loginStatus("wx200001", next)).toBe(200)
    const record = auditWhere((x) => x.action === "platform-user-reset-password").at(-1)
    expect(record).toMatchObject({ operator: "admin", target: `${target.id} / wx200001`, allowed: true })
    expect(record?.scope).toContain("旧会话清理未落盘，已由凭据版本拒绝")
    expect(JSON.stringify(record)).not.toContain(next)
    expectNoTempFiles()
  })

  it("重置密码的保护与入参：保留账号、不存在的账号、非法 ID", async () => {
    await mk()
    const cookie = await adminCookie()
    const reserved = await app.inject({ method: "POST", url: reset(1), headers: { cookie } })
    expect(reserved.statusCode).toBe(409)
    expect(reserved.json().code).toBe("reserved_account")
    const missing = await app.inject({ method: "POST", url: reset(999), headers: { cookie } })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().code).toBe("user_not_found")
    for (const id of ["abc", "0", "-1", "1.5", "01", "99999999999999999999", "1x", "%20"]) {
      const r = await app.inject({ method: "POST", url: reset(id), headers: { cookie } })
      expect(r.statusCode, id).toBe(400)
      expect(r.json().code, id).toBe("invalid_user_id")
    }
    // 内置 admin 的口令没有被任何一次请求改动。
    expect(await loginStatus("admin", ADMIN_PASS)).toBe(200)
  })

  it("停用：目标账号的会话与登录立即失效；启用后旧会话不恢复，可重新登录", async () => {
    await mk()
    const cookie = await adminCookie()
    const target = await newAccount("wx200001")
    expect(await meStatus(target.cookie)).toBe(200)
    const off = await app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: false } })
    expect(off.statusCode).toBe(200)
    expect(off.headers["cache-control"]).toBe("no-store")
    expect(off.json().user).toMatchObject({ id: target.id, username: "wx200001", role: "user", enabled: false })
    expect(Object.keys(off.json())).toEqual(["user"])
    expect(await meStatus(target.cookie)).toBe(401)
    const blocked = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "wx200001", password: ACCOUNT_PASS } })
    expect(blocked.statusCode).toBe(401)
    expect(blocked.json().code).toBe("account_disabled")
    // 停用的账号仍在列表里（带状态），不会从账号文件里消失。
    expect((await listUsers(cookie)).find((u) => u.id === target.id)).toMatchObject({ enabled: false, role: "user" })

    const on = await app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: true } })
    expect(on.statusCode).toBe(200)
    expect(on.json().user.enabled).toBe(true)
    expect(await meStatus(target.cookie)).toBe(401)
    expect(await loginStatus("wx200001", ACCOUNT_PASS)).toBe(200)
  })

  it("停用保护：保留账号不可停用、当前登录账号不能自停；入参不合规一律拒绝且不改账号", async () => {
    await mk()
    const cookie = await adminCookie()
    const other = await legacyAdmin("wx200002")
    const reserved = await app.inject({ method: "PATCH", url: item(1), headers: { cookie }, payload: { enabled: false } })
    expect(reserved.statusCode).toBe(409)
    expect(reserved.json().code).toBe("reserved_account")

    const self = await app.inject({ method: "PATCH", url: item(other.id), headers: { cookie: other.cookie }, payload: { enabled: false } })
    expect(self.statusCode).toBe(409)
    expect(self.json().code).toBe("self_disable")

    const missing = await app.inject({ method: "PATCH", url: item(999), headers: { cookie }, payload: { enabled: false } })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().code).toBe("user_not_found")
    for (const id of ["abc", "0", "1.5"]) {
      const r = await app.inject({ method: "PATCH", url: item(id), headers: { cookie }, payload: { enabled: false } })
      expect(r.statusCode, id).toBe(400)
      expect(r.json().code, id).toBe("invalid_user_id")
    }
    const badBodies: Array<[unknown, Record<string, string>]> = [
      [{}, {}], [{ enabled: "false" }, {}], [{ enabled: 0 }, {}], [{ enabled: null }, {}],
      [{ enabled: true, role: "admin" }, {}], [{ enabled: false, id: 1 }, {}],
      [[], { "content-type": "application/json" }], ["null", { "content-type": "application/json" }],
    ]
    for (const [payload, headers] of badBodies) {
      const r = await app.inject({ method: "PATCH", url: item(2), headers: { cookie, ...headers }, payload: payload as never })
      expect(r.statusCode, JSON.stringify(payload)).toBe(400)
      expect(r.json().code, JSON.stringify(payload)).toBe("invalid_request")
    }
    expect(auth.listPlatformAccounts().map((u) => [u.role, u.enabled])).toEqual([["admin", true], ["admin", true]])

    // 最后管理员保护是服务层兜底：内置 admin 不可停用、任何人不能自停，所以经接口正常操作时
    // 总会剩至少一名启用的管理员。即使账号文件被带外改坏（内置 admin 已停用），服务层仍然拒绝停掉最后一位。
    const rows = JSON.parse(readFileSync(usersPath(), "utf8")) as { users: Array<{ id: number; enabled: boolean }> }
    rows.users[0]!.enabled = false
    writeFileSync(usersPath(), JSON.stringify(rows))
    expect(auth.setPlatformUserEnabled(other.id, false, 999)).toEqual({ ok: false, code: "last_admin" })
    expect(auth.setPlatformUserEnabled(other.id, false, other.id)).toEqual({ ok: false, code: "self_disable" })
    expect(auth.listPlatformAccounts().find((u) => u.id === other.id)?.enabled).toBe(true)
    // 启用方向不受最后管理员保护影响：可以把带外停用的管理员重新启用（内置 admin 也在内）。
    expect(auth.setPlatformUserEnabled(1, true, other.id)).toMatchObject({ ok: true, user: { enabled: true } })
    // 恢复后另一位管理员又可以被停用。
    expect(auth.setPlatformUserEnabled(other.id, false, other.id)).toEqual({ ok: false, code: "self_disable" })
    expect(auth.setPlatformUserEnabled(other.id, false, 1)).toMatchObject({ ok: true, user: { enabled: false } })
  })

  it("仍有另一名启用的管理员时可以停用其中一位；被停者不能再登录", async () => {
    await mk()
    const cookie = await adminCookie()
    const other = await legacyAdmin("wx200002")
    const third = await legacyAdmin("wx200003")
    // 当前登录的是 wx200002：它不是唯一启用的管理员（内置 admin 与 wx200003 仍启用），可以停用 wx200003。
    const off = await app.inject({ method: "PATCH", url: item(third.id), headers: { cookie: other.cookie }, payload: { enabled: false } })
    expect(off.statusCode).toBe(200)
    expect(await meStatus(third.cookie)).toBe(401)
    expect(await loginStatus("wx200003", ACCOUNT_PASS)).toBe(401)
    // 旧数据里的管理员照常列出；保留账号 admin 不在列表里。
    expect((await listUsers(other.cookie)).map((u) => [u.username, u.role, u.enabled])).toEqual([
      ["wx200002", "admin", true], ["wx200003", "admin", false],
    ])
    // 被停用的管理员不再算“启用的管理员”，但其记录还在，重新启用后恢复管理员能力。
    const on = await app.inject({ method: "PATCH", url: item(third.id), headers: { cookie }, payload: { enabled: true } })
    expect(on.json().user).toMatchObject({ role: "admin", enabled: true })
    expect(await loginStatus("wx200003", ACCOUNT_PASS)).toBe(200)
  })

  it("重复设置同一状态是幂等的：不改凭据版本，已有会话继续有效", async () => {
    await mk()
    const cookie = await adminCookie()
    const target = await newAccount("wx200001")
    const on = await app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: true } })
    expect(on.statusCode).toBe(200)
    expect(on.json().user.enabled).toBe(true)
    expect(await meStatus(target.cookie)).toBe(200)
    await app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: false } })
    const again = await app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: false } })
    expect(again.statusCode).toBe(200)
    expect(again.json().user.enabled).toBe(false)
    expect(auditWhere((x) => x.action === "platform-user-disable").map((x) => x.scope)).toEqual([
      expect.stringContaining("停用平台账号"), "启用状态未变化，未写入",
    ])
  })

  it("审计只记操作人 / 动作 / 目标 / 固定文案，不含邮箱、姓名、口令、哈希、路径", async () => {
    await mk()
    const cookie = await adminCookie()
    const NAME = "张三丰"
    const EMAIL = "wx200001@example.com"
    const created = await app.inject({
      method: "POST", url: CREATE, headers: { cookie },
      payload: { username: "wx200001", name: NAME, email: EMAIL, role: "user" },
    })
    const id = created.json().user.id as number
    const resetRes = await app.inject({ method: "POST", url: reset(id), headers: { cookie } })
    await app.inject({ method: "PATCH", url: item(id), headers: { cookie }, payload: { enabled: false } })
    await app.inject({ method: "PATCH", url: item(id), headers: { cookie }, payload: { enabled: true } })
    // 一次被拒的创建（非法工号）也进入审计，但请求里的其它字段不进入。
    await app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload: { username: "bad", name: "王五", email: "secret@example.com" } })

    const records = auditWhere((x) => x.action.startsWith("platform-user-"))
    expect(records.filter((x) => x.allowed).map((x) => [x.operator, x.action, x.target, x.category])).toEqual([
      ["admin", "platform-user-create", `${id} / wx200001`, "名单与策略"],
      ["admin", "platform-user-reset-password", `${id} / wx200001`, "名单与策略"],
      ["admin", "platform-user-disable", `${id} / wx200001`, "名单与策略"],
      ["admin", "platform-user-enable", `${id} / wx200001`, "名单与策略"],
    ])
    expect(records.find((x) => x.action === "platform-user-create" && x.allowed)?.scope).toContain("角色 user")
    expect(records.find((x) => x.action === "platform-user-create" && !x.allowed)).toMatchObject({ target: "-", allowed: false })

    const text = auditText()
    for (const secret of [NAME, EMAIL, String(created.json().initialPassword), String(resetRes.json().initialPassword), "scrypt$", dir, "王五", "secret@example.com"]) {
      expect(text, secret).not.toContain(secret)
    }
  })

  it("账号文件损坏时 fail closed：已有会话立即失效（401），不自动重建账号、不覆盖文件", async () => {
    await mk()
    const cookie = await adminCookie()
    const before = readFileSync(usersPath(), "utf8")
    writeFileSync(usersPath(), "{ this is not json", "utf8")
    const corrupt = readFileSync(usersPath(), "utf8")
    const r = await app.inject({ url: LIST, headers: { cookie } })
    expect(r.statusCode).toBe(401)
    expect(r.json().code).toBe("login_required")
    expect(r.headers["cache-control"]).toBe("no-store")
    expect(r.body).not.toContain("this is not json")
    expect(readFileSync(usersPath(), "utf8")).toBe(corrupt)
    const restarted = new AuthService({ dir: path.join(dir, "eabot_config"), env: { [ADMIN_PASSWORD_ENV]: ADMIN_PASS } })
    expect(() => restarted.listPlatformAccounts()).toThrow(AccountStoreError)
    expect(() => restarted.createPlatformUser({ username: "wx200001", name: "张三", email: "z@example.com" })).toThrow(AccountStoreError)
    expect(readFileSync(usersPath(), "utf8")).toBe(corrupt)
    // 恢复后同一个会话继续有效（凭据版本没变）。
    writeFileSync(usersPath(), before, "utf8")
    expect((await app.inject({ url: LIST, headers: { cookie } })).statusCode).toBe(200)
  })

  it("存储故障是固定口径：读不到 503 account_store_unavailable，写不进 500 account_store_write_failed，都不回显路径", async () => {
    await mk()
    const cookie = await adminCookie()
    const target = await newAccount("wx200001")
    // 守卫已认出管理员之后，处理器里的读取才失败。
    const readSpy = vi.spyOn(auth, "listPlatformAccounts").mockImplementation(() => { throw new AccountStoreError() })
    const unreadable = await app.inject({ url: LIST, headers: { cookie } })
    readSpy.mockRestore()
    expect(unreadable.statusCode).toBe(503)
    expect(unreadable.json()).toEqual({ ok: false, error: "账号存储暂时不可用，请稍后重试", code: "account_store_unavailable" })
    expect(unreadable.headers["cache-control"]).toBe("no-store")

    const attempts: Array<[string, () => Promise<{ statusCode: number; json: () => any; body: string }>, string]> = [
      ["创建", () => app.inject({ method: "POST", url: CREATE, headers: { cookie }, payload: { username: "wx200002", name: "李四", email: "wx200002@example.com" } }), "platform-user-create"],
      ["重置", () => app.inject({ method: "POST", url: reset(target.id), headers: { cookie } }), "platform-user-reset-password"],
      ["停用", () => app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: false } }), "platform-user-disable"],
    ]
    for (const [label, run, action] of attempts) {
      const restore = failUsersWrite()
      let r: Awaited<ReturnType<typeof run>>
      try {
        r = await run()
      } finally {
        restore()
      }
      expect(r.statusCode, label).toBe(500)
      expect(r.json(), label).toEqual({ ok: false, error: "账号保存失败，请稍后重试", code: "account_store_write_failed" })
      expect(r.body, label).not.toContain("smbot-platform-users-")
      expect(r.body, label).not.toContain("EROFS")
      expect(r.body, label).not.toContain("initialPassword")
      expect(auditWhere((x) => x.action === action && !x.allowed).at(-1)?.scope, label).toContain("账号存储写入失败")
    }
    // 三次写失败都没有改变任何账号：目标账号的密码与会话照旧，没有多出账号，没有临时文件残留。
    expect(auth.listPlatformAccounts().map((u) => u.username)).toEqual(["admin", "wx200001"])
    expect(await meStatus(target.cookie)).toBe(200)
    expect(await loginStatus("wx200001", ACCOUNT_PASS)).toBe(200)
    expectNoTempFiles()
    // 故障解除后同一个操作可以成功。
    expect((await app.inject({ method: "PATCH", url: item(target.id), headers: { cookie }, payload: { enabled: false } })).statusCode).toBe(200)
  })
})

describe("存量账号与无版本会话兼容", () => {
  it("保留 ID、工号与哈希；无版本旧会话按版本 0 使用，改密保留当前会话，重置后全部失效", async () => {
    const ts = new Date().toISOString()
    const username = "wx200001"
    const adminHash = hashPassword(ADMIN_PASS)
    const memberHash = hashPassword(ACCOUNT_PASS)
    const token = "legacy-session-token"
    const otherToken = "legacy-session-other"
    const hash = (value: string) => createHash("sha256").update(value).digest("hex")
    await mk({
      users: { users: [
        { id: 1, username: "admin", passwordHash: adminHash, mustChangePassword: false, createdAt: ts, updatedAt: ts },
        { id: 7, username, passwordHash: memberHash, mustChangePassword: false, createdAt: ts, updatedAt: ts },
      ] },
      sessions: { sessions: [
        { tokenHash: hash(token), userId: 7, createdAt: ts, expiresAt: Date.now() + 60_000 },
        { tokenHash: hash(otherToken), userId: 7, createdAt: ts, expiresAt: Date.now() + 60_000 },
      ] },
    })
    expect(auth.listUsers().map((row) => [row.id, row.username, row.role, row.passwordHash])).toEqual([
      [1, "admin", "admin", adminHash], [7, username, "user", memberHash],
    ])
    expect(auth.userBySession(token)).toMatchObject({ username, displayName: username })
    expect(auth.userBySession(otherToken)).toMatchObject({ username })
    const legacyMe = await app.inject({ url: "/api/auth/me", headers: { cookie: `${SESSION_COOKIE}=${token}` } })
    expect(legacyMe.statusCode).toBe(200)
    expect(legacyMe.json().user).toEqual({ username, role: "user", mustChangePassword: false, displayName: username })

    const changedPassword = "changed-member-pass-1"
    const changed = await app.inject({
      method: "POST", url: "/api/auth/change-password", headers: { cookie: `${SESSION_COOKIE}=${token}` },
      payload: { currentPassword: ACCOUNT_PASS, newPassword: changedPassword },
    })
    expect(changed.statusCode).toBe(200)
    expect(auth.userBySession(token)).toMatchObject({ username, mustChangePassword: false })
    expect(auth.userBySession(otherToken)).toBeNull()

    const cookie = await adminCookie()
    const resetResult = await app.inject({ method: "POST", url: reset(7), headers: { cookie } })
    expect(resetResult.statusCode).toBe(200)
    expect(auth.userBySession(token)).toBeNull()
    expect(await loginStatus(username, changedPassword)).toBe(401)
    expect(await loginStatus(username, String(resetResult.json().initialPassword))).toBe(200)
  })
})

describe("账号管理只对管理员 Cookie 会话 + 同源开放", () => {
  type Response = Awaited<ReturnType<FastifyInstance["inject"]>>
  const targets: Array<{ label: string; send: (headers: Record<string, string>) => Promise<Response> }> = [
    { label: "列表", send: (headers) => app.inject({ url: LIST, headers }) },
    {
      label: "创建",
      send: (headers) => app.inject({ method: "POST", url: CREATE, headers, payload: { username: "wx200009", name: "赵六", email: "wx200009@example.com" } }),
    },
    { label: "重置", send: (headers) => app.inject({ method: "POST", url: reset(2), headers }) },
    { label: "停用", send: (headers) => app.inject({ method: "PATCH", url: item(2), headers, payload: { enabled: false } }) },
  ]

  for (const target of targets) {
    it(`${target.label}：匿名 401、仅 Bearer 403 session_required、成员 403 admin_required、待首次改密 403；全部 no-store 且不改任何账号`, async () => {
      await mk()
      const member = await memberCookie()
      const forced = await legacyAdmin("wx200002", true)
      const anonymous = await target.send({})
      expect(anonymous.statusCode).toBe(401)
      expect(anonymous.json()).toEqual({ ok: false, error: "请先登录", code: "login_required" })
      const bearer = await target.send({ authorization: `Bearer ${TOKEN}` })
      expect(bearer.statusCode).toBe(403)
      expect(bearer.json()).toEqual({ ok: false, error: "账号管理需要管理员登录会话", code: "session_required" })
      // Bearer 与成员 Cookie 同时带：全局 Bearer 不能把成员会话抬成管理员（按成员身份拒绝，也不是“缺会话”）。
      const hybrid = await target.send({ authorization: `Bearer ${TOKEN}`, cookie: member })
      expect(hybrid.statusCode).toBe(403)
      expect(hybrid.json()).toEqual({ ok: false, error: "仅管理员可执行此操作", code: "admin_required" })
      const asMember = await target.send({ cookie: member })
      expect(asMember.statusCode).toBe(403)
      expect(asMember.json()).toEqual({ ok: false, error: "仅管理员可执行此操作", code: "admin_required" })
      const asForced = await target.send({ cookie: forced.cookie })
      expect(asForced.statusCode).toBe(403)
      expect(asForced.json().code).toBe("password_change_required")
      // 伪造、被停用账号的 Cookie 都只是匿名。
      const forged = await target.send({ cookie: "smbot_session=forged-token-value" })
      expect(forged.statusCode).toBe(401)
      await app.inject({ method: "PATCH", url: item(forced.id), headers: { cookie: await adminCookie() }, payload: { enabled: false } })
      const disabled = await target.send({ cookie: forced.cookie })
      expect(disabled.statusCode).toBe(401)
      expect(disabled.json().code).toBe("login_required")
      for (const r of [anonymous, bearer, hybrid, asMember, asForced, forged, disabled]) {
        expect(r.headers["cache-control"]).toBe("no-store")
        expect(r.body).not.toContain("initialPassword")
      }
      // 所有被拒的请求都没有改动目标账号。
      const accounts = auth.listPlatformAccounts()
      expect(accounts.find((u) => u.id === 2)).toMatchObject({ username: "wx200001", enabled: true, mustChangePassword: false })
      expect(accounts.map((u) => u.username)).toEqual(["admin", "wx200001", "wx200002"])
    })
  }

  it("GET 自动注册的 HEAD 路由同样绑定账号守卫与 no-store", async () => {
    await mk()
    const member = await memberCookie()
    const forced = await legacyAdmin("wx200002", true)
    const cases: Array<[Record<string, string>, number]> = [
      [{}, 401],
      [{ authorization: `Bearer ${TOKEN}` }, 403],
      [{ cookie: member }, 403],
      [{ cookie: forced.cookie }, 403],
    ]
    for (const [headers, status] of cases) {
      const r = await app.inject({ method: "HEAD", url: LIST, headers })
      expect(r.statusCode).toBe(status)
      expect(r.headers["cache-control"]).toBe("no-store")
    }
    const allowed = await app.inject({ method: "HEAD", url: LIST, headers: { cookie: await adminCookie() } })
    expect(allowed.statusCode).toBe(200)
    expect(allowed.headers["cache-control"]).toBe("no-store")
  })

  it("跨站：带管理员会话的任何方法（含 GET）一律 403 origin_rejected；同源 Origin 与不带 Origin 放行", async () => {
    await mk()
    const cookie = await adminCookie()
    const foreign = { cookie, origin: "https://evil.example" }
    const list = await app.inject({ url: LIST, headers: foreign })
    expect(list.statusCode).toBe(403)
    expect(list.json()).toEqual({ ok: false, error: "不允许跨站请求", code: "origin_rejected" })
    const create = await app.inject({
      method: "POST", url: CREATE, headers: foreign,
      payload: { username: "wx200009", name: "赵六", email: "wx200009@example.com" },
    })
    expect(create.statusCode).toBe(403)
    expect(create.json().code).toBe("origin_rejected")
    expect((await app.inject({ method: "POST", url: reset(1), headers: foreign })).json().code).toBe("origin_rejected")
    expect(auth.listPlatformAccounts().map((u) => u.username)).toEqual(["admin"])
    // 同源 Origin（浏览器对默认端口不带端口；经 TLS 终止代理时按 x-forwarded-proto 还原协议）与不带 Origin 都放行。
    expect((await app.inject({ url: LIST, headers: { cookie, origin: "http://localhost" } })).statusCode).toBe(200)
    expect((await app.inject({ url: LIST, headers: { cookie, origin: "https://localhost:80", "x-forwarded-proto": "https" } })).statusCode).toBe(200)
    expect((await app.inject({ url: LIST, headers: { cookie } })).statusCode).toBe(200)
    // 端口或主机不同都算跨站；格式非法的 Origin 也按跨站处理。
    expect((await app.inject({ url: LIST, headers: { cookie, origin: "http://localhost:8080" } })).json().code).toBe("origin_rejected")
    expect((await app.inject({ url: LIST, headers: { cookie, origin: "http://127.0.0.1" } })).json().code).toBe("origin_rejected")
    expect((await app.inject({ url: LIST, headers: { cookie, origin: "null" } })).json().code).toBe("origin_rejected")
  })

  it("被拒的访问进入审计：操作人是登录名或固定 bearer-token，匿名不落审计", async () => {
    await mk()
    const forced = await legacyAdmin("wx200002", true)
    const member = await memberCookie()
    const send = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: CREATE, headers, payload: { username: "wx200009", name: "赵六", email: "secret@example.com" } })
    await send({})
    expect(auditWhere((x) => x.action.startsWith("platform-user-"))).toEqual([])
    await send({ authorization: `Bearer ${TOKEN}` })
    await send({ cookie: member })
    await send({ cookie: forced.cookie })
    const admin = await adminCookie()
    await send({ cookie: admin, origin: "https://evil.example" })
    expect(auditWhere((x) => x.action === "platform-user-create").map((x) => [x.operator, x.target, x.scope, x.allowed])).toEqual([
      ["bearer-token", "-", "仅提供独立 Bearer，不具备账号身份，拒绝访问平台账号管理", false],
      ["wx200001", "-", "非管理员，拒绝访问平台账号管理", false],
      ["wx200002", "-", "尚未完成首次改密，拒绝访问平台账号管理", false],
      ["admin", "-", "跨站请求，拒绝访问平台账号管理", false],
    ])
    expect(auditText()).not.toContain(TOKEN)
    expect(auditText()).not.toContain("secret@example.com")
    expect(auditText()).not.toContain("evil.example")
  })

  it("账号路由按路由器匹配到的模板识别，模板外的写法不被当作账号路由", () => {
    expect(routeAccessKind(PLATFORM_USERS_PATH)).toBe("account")
    expect(routeAccessKind(PLATFORM_USERS_ITEM_PATH)).toBe("account")
    expect(routeAccessKind(PLATFORM_USERS_RESET_PATH)).toBe("account")
    // 显示名是个人资料自助接口；全局钩子仍按既有契约对首次改密前的写请求单独加门禁。
    expect(routeAccessKind("/api/auth/profile")).toBe("self")
    expect(routeAccessKind("/api/admin/status")).toBe("platform")
    expect(isPlatformUserRoute(PLATFORM_USERS_PATH)).toBe(true)
    expect(isPlatformUserRoute(PLATFORM_USERS_ITEM_PATH)).toBe(true)
    expect(isPlatformUserRoute(PLATFORM_USERS_RESET_PATH)).toBe(true)
    expect(isPlatformUserRoute("/api/admin/status")).toBe(false)
    expect(isPlatformUserRoute(undefined)).toBe(false)
    expect(isPlatformUsersPath(PLATFORM_USERS_PATH)).toBe(true)
    expect(isPlatformUsersPath(`${PLATFORM_USERS_PATH}/2/reset-password`)).toBe(true)
    expect(isPlatformUsersPath("/api/admin/platform-users-other")).toBe(false)
    expect(isPlatformUsersPath("/api/admin/status")).toBe(false)
    for (const lookalike of [
      `${PLATFORM_USERS_PATH}/x/reset-password/extra`, `${PLATFORM_USERS_PATH}-export`, `${PLATFORM_USERS_PATH}/`, "/api/admin/platform-user",
      `${PLATFORM_USERS_PATH}/1/password`, "/api/auth/me/extra", "",
    ]) {
      expect(routeAccessKind(lookalike), lookalike).toBe("platform")
    }
    // 请求行里的写法不改变判定：真正发出去的请求由路由器归一到已注册模板。
    expect(PLATFORM_USERS_RESET_PATH).toBe("/api/admin/platform-users/:id/reset-password")
  })

  it("平台成员可访问共享状态接口，未匹配路径按 404 处理", async () => {
    await mk()
    const member = await memberCookie()
    const status = await app.inject({ url: "/api/admin/status", headers: { cookie: member } })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toMatchObject({ ok: true, bot: { displayName: "服务经理Bot" }, pm2: null })
    for (const url of [`${LIST}/2/password`, `${LIST}/export`, `${LIST}/`, "/api/admin/platform-user"]) {
      const r = await app.inject({ method: "POST", url, headers: { cookie: member }, payload: {} })
      expect(r.statusCode, url).toBe(404)
      expect(r.headers["cache-control"], url).toBe("no-store")
    }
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

describe("平台通用后台接口", () => {
  it("成员会话读取共享配置接口，完整响应与管理员一致、不按角色裁剪", async () => {
    await mk()
    const member = await memberCookie()
    const admin = await adminCookie()
    const read = (cookie: string) => app.inject({ url: "/api/admin/config", headers: { cookie } })
    const asAdmin = await read(admin)
    const asMember = await read(member)
    expect(asAdmin.statusCode).toBe(200)
    expect(asMember.statusCode).toBe(200)
    expect(asMember.json()).toEqual(asAdmin.json())
    expect(asMember.json()).toMatchObject({ ok: true, values: { bot_display_name: "服务经理Bot" } })
  })

  it("成员会话访问 account 类仍然是 admin_required", async () => {
    await mk()
    const member = await memberCookie()
    const r = await app.inject({ url: LIST, headers: { cookie: member } })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toEqual({ ok: false, error: "仅管理员可执行此操作", code: "admin_required" })
    expect(r.headers["cache-control"]).toBe("no-store")
  })
})
