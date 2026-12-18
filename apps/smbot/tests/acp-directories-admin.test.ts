/**
 * 管理端远端目录浏览接口（POST /api/admin/acp/directories）的回归测试。
 *
 * 走真实回环接入监听 + 假 Daemon（与 acp-environment-admin.test.ts 同一套夹具）：
 * FakeDaemon 经 onRpc 钩子应答 listDirs，不读取任何真实目录，运行目录与审计都在临时目录里。
 */
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { serializeWorkspace, type AcpHost, type WorkspaceData } from "../src/agent/acp/workspace.js"
import type { AcpDirectories } from "../src/agent/acp/directories.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { startDaemonHarness, type DaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon, type FakeDaemonOptions, type FakeRpcAnswer } from "./fixtures/fake-daemon.js"

const TOKEN = "synthetic-directory-token"
const URL = "/api/admin/acp/directories"
const ENV_URL = "/api/admin/acp/environments"
const ENV_INSTALL_URL = "/api/admin/acp/environments/install"
/** 与 acp-environments.ts 的「主机未登记或无权访问」同一句文案（他人电脑与不存在电脑不可区分）。 */
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const BAD_REQUEST = "请选择已登记的电脑，并填写有效的目录路径"
const OFFLINE = "这台电脑未连接，请确认 Daemon 正在运行"
const UPGRADE = "这台电脑上的 Daemon 版本较旧，暂不支持浏览目录，请先升级 Daemon。"
const FAILED = "无法读取这个目录，请查看这台电脑上的 Daemon 日志后重试。"
const TOO_FREQUENT = "列目录请求过于频繁，请稍后再试"
const BUSY_HOST = "这台电脑正在列目录，请稍后重试"
const BUSY_GLOBAL = "正在列目录的请求过多，请稍后再试"
const BUSY_DAEMON = "这台电脑正在处理其它请求，请稍后重试。"

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[]; daemons: FakeDaemon[]; harnesses: DaemonHarness[] }> = []
afterEach(async () => {
  for (const { baseDir, apps, daemons, harnesses } of fixtures.splice(0)) {
    for (const daemon of daemons) daemon.close()
    await Promise.all(apps.map((app) => app.close()))
    for (const harness of harnesses) await harness.close()
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(baseDir, { recursive: true, force: true })
        break
      } catch (error) {
        if (attempt >= 20) throw error
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }
})

interface World {
  app: FastifyInstance
  configDir: string
  daemon: DaemonHarness | null
  registry: AcpRegistry
  auth: AuthService
  member: { cookie: string }
  admin: { cookie: string }
  bearer: { authorization: string }
  mine: AcpHost
  theirs: AcpHost
  revision: () => string
  /** 以某台电脑的归属账号生成配对码，并让假 Daemon 连上。 */
  pair: (host: AcpHost, options?: Partial<FakeDaemonOptions>) => Promise<FakeDaemon>
  post: (auth: string | Record<string, string>, url: string, payload: unknown) => Promise<{ statusCode: number; json: <T = any>() => T }>
}

interface SetupOptions {
  daemon?: boolean
  /** 隔离预览式的合成实现：不连接 Daemon，用来单独验证路由自身的并发上限。 */
  directories?: AcpDirectories
  /** 额外登记到成员名下的电脑 ID（全局并发上限用）。 */
  extraHosts?: readonly string[]
}

async function setup(options: SetupOptions = {}): Promise<World> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-dir-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const harness = options.daemon === false ? null : await startDaemonHarness({ configDir })
  const registry = harness?.registry ?? new AcpRegistry(configDir)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  const created = auth.createPlatformUser({ username: "a00002002", name: "成员二", email: "a00002002@example.com" })
  if (!created.ok) throw new Error("无法创建测试账号")
  expect(auth.changePassword(created.user.id, created.initialPassword, "synthetic-member-pass")).toBe("ok")
  const mine: AcpHost = { id: "pc-a", ownerId: created.user.id, name: "成员电脑", kind: "daemon", os: "windows" }
  const theirs: AcpHost = { id: "pc-b", ownerId: 1, name: "管理员电脑", kind: "daemon", os: "windows" }
  const extras: AcpHost[] = (options.extraHosts ?? []).map((id, index) => ({
    id, ownerId: created.user.id, name: `成员电脑 ${index + 2}`, kind: "daemon", os: "windows",
  }))
  const workspace = { version: 3, hosts: [mine, theirs, ...extras], profiles: [] } as WorkspaceData
  writeFileSync(path.join(configDir, "acp-workspace.json"), serializeWorkspace(workspace), "utf8")
  const app = Fastify()
  const entry = { baseDir, apps: [app], daemons: [] as FakeDaemon[], harnesses: harness ? [harness] : [] }
  fixtures.push(entry)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
    ...(harness ? { acpDaemon: harness.service } : {}),
    ...(options.directories ? { acpDirectories: options.directories } : {}),
  })
  const post = (authValue: string | Record<string, string>, url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers: typeof authValue === "string" ? { cookie: authValue } : authValue, payload: payload as InjectOptions["payload"] })
      .then((response) => ({ statusCode: response.statusCode, json: <T = any>() => response.json<T>() }))
  return {
    app, configDir, daemon: harness, registry, auth, mine, theirs,
    member: { cookie: `${SESSION_COOKIE}=${auth.createSession(created.user.id).token}` },
    admin: { cookie: `${SESSION_COOKIE}=${auth.createSession(1).token}` },
    bearer: { authorization: `Bearer ${TOKEN}` },
    revision: () => registry.workspace.read().revision,
    pair: async (host, pairOptions = {}) => {
      const pairing = harness!.service.createPairing(host.ownerId, { hostId: host.id })
      const fake = await FakeDaemon.connect({ url: harness!.url, pairCode: pairing.pairingCode, ...pairOptions })
      entry.daemons.push(fake)
      await fake.waitFor((frame) => frame.t === "welcome")
      return fake
    },
    post,
  }
}

const rootResult = () => ({
  path: null, home: "C:\\Users\\demo", entries: [{ name: "C:", path: "C:\\" }], total: 1, nextOffset: null,
})

describe("目录浏览（经 Daemon）", () => {
  it("未登录 401；请求体严格校验，缺字段、多字段、offset 非法与路径不合法都直接 400", async () => {
    const w = await setup()
    expect((await w.post({}, URL, { hostId: "pc-a", path: null })).statusCode).toBe(401)
    const invalid: unknown[] = [
      {},
      { hostId: "pc-a" },
      { path: null },
      { hostId: "pc-a", path: null, limit: 200 },
      { hostId: "pc-a", path: null, offset: -1 },
      { hostId: "pc-a", path: null, offset: 1.5 },
      { hostId: "pc-a", path: null, offset: "0" },
      { hostId: "pc-a", path: null, extra: true },
      { hostId: "pc-a", path: "C:work" },
      { hostId: "pc-a", path: "C:\\work\\..\\x" },
      { hostId: "pc-a", path: "C:\\work\\NUL" },
      { hostId: "pc-a", path: "C:\\work\\a. " },
      { hostId: "pc-a", path: "\\\\server\\share" },
      { hostId: "PC-A", path: null },
    ]
    for (const payload of invalid) {
      const response = await w.post(w.member.cookie, URL, payload)
      expect([JSON.stringify(payload), response.statusCode]).toEqual([JSON.stringify(payload), 400])
      expect(response.json()).toEqual({ ok: false, error: BAD_REQUEST })
    }
    // 合法请求进入处理器：电脑未连接按 409 返回，而不是 400。
    const offline = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: "c:\\work\\", offset: 0 })
    expect([offline.statusCode, offline.json().code]).toEqual([409, "daemon_host_offline"])
  })

  it("成员只能列自己的电脑；他人与不存在的电脑回同一句 400，管理员可列全部", async () => {
    const w = await setup()
    await w.pair(w.theirs, { onRpc: () => ({ ok: true, result: rootResult() }) })
    const foreign = await w.post(w.member.cookie, URL, { hostId: "pc-b", path: null })
    const missing = await w.post(w.member.cookie, URL, { hostId: "pc-nope", path: null })
    expect([foreign.statusCode, foreign.json()]).toEqual([400, { ok: false, error: NO_HOST }])
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
    const admin = await w.post(w.admin.cookie, URL, { hostId: "pc-b", path: null })
    expect(admin.statusCode).toBe(200)
    expect(admin.json()).toMatchObject({ ok: true, path: null, home: "C:\\Users\\demo" })
  })

  it("电脑离线 409 daemon_host_offline；旧版 Daemon 409 daemon_upgrade_required", async () => {
    const w = await setup()
    const offline = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    expect([offline.statusCode, offline.json()]).toEqual([409, { ok: false, error: OFFLINE, code: "daemon_host_offline" }])
    // 缺省 onRpc 回 daemon_not_supported：模拟旧版 Daemon。
    await w.pair(w.mine)
    const old = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    expect([old.statusCode, old.json()]).toEqual([409, { ok: false, error: UPGRADE, code: "daemon_upgrade_required" }])
  })

  it("Daemon 的每种失败映射成固定状态码与机器码，不透出原始文本", async () => {
    const w = await setup()
    let answer: FakeRpcAnswer = { ok: false, code: "daemon_not_found" }
    await w.pair(w.mine, { onRpc: () => answer })
    const cases: [string, number, string, string][] = [
      ["daemon_invalid_path", 400, "directory_invalid", "路径无效"],
      ["daemon_not_found", 404, "directory_not_found", "不存在"],
      ["daemon_access_denied", 403, "directory_denied", "无权"],
      ["daemon_too_large", 400, "directory_too_large", "太大"],
      ["daemon_timeout", 502, "daemon_timeout", "超时"],
      ["daemon_failed", 502, "daemon_failed", "无法读取"],
      ["daemon_whatever", 502, "daemon_failed", "无法读取"],
    ]
    for (const [daemonCode, status, code, hint] of cases) {
      answer = { ok: false, code: daemonCode, message: `sensitive-${daemonCode}` }
      const response = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: "C:\\work" })
      expect([daemonCode, response.statusCode, response.json().code]).toEqual([daemonCode, status, code])
      expect(response.json().error).toContain(hint)
      expect(JSON.stringify(response.json())).not.toContain("sensitive")
    }
  })

  it("畸形响应按 502 处理，响应里不含 Daemon 塞进来的内容", async () => {
    const w = await setup()
    await w.pair(w.mine, {
      onRpc: () => ({
        ok: true,
        result: {
          path: null, home: null,
          entries: [{ name: "C:", path: "\\\\attacker\\share" }],
          total: 1, nextOffset: null, note: "sensitive-daemon-message",
        },
      }),
    })
    const response = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    expect([response.statusCode, response.json()]).toEqual([502, { ok: false, error: FAILED, code: "daemon_failed" }])
    expect(JSON.stringify(response.json())).not.toContain("sensitive")
    expect(JSON.stringify(response.json())).not.toContain("attacker")
  })

  it("Hub 报 daemon_busy 时按 429 返回", async () => {
    const w = await setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let held = false
    await w.pair(w.mine, {
      onRpc: async (method) => {
        if (method === "inspect" && !held) {
          held = true
          await gate
        }
        return { ok: true, result: { home: null, installed: [], missing: [] } }
      },
    })
    const pending = w.post(w.member.cookie, ENV_URL, { revision: w.revision(), hostId: "pc-a" })
    await vi.waitFor(() => expect(held).toBe(true))
    try {
      const limited = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
      expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: BUSY_DAEMON }])
    } finally {
      release()
    }
    expect((await pending).statusCode).toBe(200)
  })

  it("同一台电脑同一时刻只允许一个在途列目录请求", async () => {
    const w = await setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    await w.pair(w.mine, {
      onRpc: async () => {
        if (first) {
          first = false
          await gate
        }
        return { ok: true, result: rootResult() }
      },
    })
    const pending = w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    await vi.waitFor(() => expect(first).toBe(false))
    try {
      const limited = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
      expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: BUSY_HOST }])
    } finally {
      release()
    }
    expect((await pending).statusCode).toBe(200)
    expect((await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })).statusCode).toBe(200)
  })

  it("每台电脑每分钟超过 240 次按 429 拒绝，不影响其它电脑", async () => {
    const w = await setup()
    for (let index = 0; index < 240; index += 1) {
      const response = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
      expect(response.statusCode).toBe(409)
    }
    const limited = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: TOO_FREQUENT }])
    // 频率按电脑计：另一台电脑不受影响。
    expect((await w.post(w.admin.cookie, URL, { hostId: "pc-b", path: null })).statusCode).toBe(409)
  })

  it("全局最多 8 个在途列目录请求", async () => {
    const gates: Array<() => void> = []
    const directories: AcpDirectories = {
      async list() {
        await new Promise<void>((resolve) => gates.push(resolve))
        return { path: null, home: null, entries: [], total: 0, nextOffset: null }
      },
    }
    const extras = Array.from({ length: 8 }, (_, index) => `pc-x${index + 1}`)
    const w = await setup({ daemon: false, directories, extraHosts: extras })
    const hosts = ["pc-a", ...extras]
    const pending = hosts.slice(0, 8).map((hostId) => w.post(w.member.cookie, URL, { hostId, path: null }))
    await vi.waitFor(() => expect(gates.length).toBe(8))
    try {
      const limited = await w.post(w.member.cookie, URL, { hostId: hosts[8]!, path: null })
      expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: BUSY_GLOBAL }])
    } finally {
      for (const release of gates) release()
    }
    for (const response of await Promise.all(pending)) expect(response.statusCode).toBe(200)
  })

  it("下发给 Daemon 的是 path/offset/limit=200，成功页原样返回并写审计", async () => {
    const w = await setup()
    const calls: Array<{ method: string; params: unknown }> = []
    await w.pair(w.mine, {
      onRpc: (method, params) => {
        calls.push({ method, params })
        const requested = params as { path: string | null }
        if (requested.path === null) return { ok: true, result: rootResult() }
        return {
          ok: true,
          result: { path: "C:\\work", home: null, entries: [{ name: "demo-project", path: "C:\\work\\demo-project" }], total: 250, nextOffset: null },
        }
      },
    })
    const root = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    expect([root.statusCode, root.json()]).toEqual([200, { ok: true, ...rootResult() }])
    const sub = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: "c:/work/", offset: 200 })
    expect(sub.statusCode).toBe(200)
    expect(sub.json()).toEqual({
      ok: true, path: "C:\\work", home: null,
      entries: [{ name: "demo-project", path: "C:\\work\\demo-project" }], total: 250, nextOffset: null,
    })
    expect(calls).toEqual([
      { method: "listDirs", params: { path: null, offset: 0, limit: 200 } },
      { method: "listDirs", params: { path: "C:\\work", offset: 200, limit: 200 } },
    ])
    const audit = readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-directory-list")
    expect(audit.at(-1)).toMatchObject({ category: "本机执行", target: "pc-a", scope: "C:\\work 200", allowed: true })
    expect(audit.find((record) => record.scope === "roots 200")).toMatchObject({ target: "pc-a", allowed: true })
  })

  it("列盘符根：条目路径按 C:\\Name 解析，界面的第一步就能展开", async () => {
    const w = await setup()
    await w.pair(w.mine, {
      onRpc: (_method, params) => {
        expect(params).toEqual({ path: "C:\\", offset: 0, limit: 200 })
        return {
          ok: true,
          result: { path: "C:\\", home: null, entries: [{ name: "Users", path: "C:\\Users" }], total: 1, nextOffset: null },
        }
      },
    })
    // 用户可能传正斜杠或小写盘符：平台先规范化，再按 C:\ 请求。
    const response = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: "c:/" })
    expect([response.statusCode, response.json()]).toEqual([200, {
      ok: true, path: "C:\\", home: null, entries: [{ name: "Users", path: "C:\\Users" }], total: 1, nextOffset: null,
    }])
  })

  it("被拒绝的请求写 allowed:false 的审计", async () => {
    const w = await setup()
    const response = await w.post(w.member.cookie, URL, { hostId: "pc-b", path: "C:\\work" })
    expect(response.statusCode).toBe(400)
    const audit = readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-directory-list")
    expect(audit.at(-1)).toMatchObject({ target: "pc-b", scope: "C:\\work 400", allowed: false })
  })

  it("长路径（约 3000 字符）不被 413；明显超限的请求体在解析前返回 413", async () => {
    const w = await setup()
    const calls: unknown[] = []
    await w.pair(w.mine, {
      onRpc: (_method, params) => {
        calls.push(params)
        const requested = params as { path: string | null }
        return { ok: true, result: { path: requested.path, home: null, entries: [], total: 0, nextOffset: null } }
      },
    })
    const longPath = `C:\\work\\${Array.from({ length: 50 }, (_, index) => `segment-${String(index).padStart(2, "0")}-${"x".repeat(45)}`).join("\\")}`
    expect(longPath.length).toBeGreaterThan(2500)
    const ok = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: longPath })
    expect(ok.statusCode).toBe(200)
    expect((calls[0] as { path: string }).path).toBe(longPath)
    // 明显超过 32 KiB 的请求体在进入处理器前就被 Fastify 拒绝。
    const oversized = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: `C:\\${"a".repeat(40_000)}` })
    expect(oversized.statusCode).toBe(413)
  })

  it("请求体是字符串、数组、null 或空时一律 400 通用文案，不发给 Daemon", async () => {
    const w = await setup()
    const calls: unknown[] = []
    await w.pair(w.mine, {
      onRpc: (method, params) => {
        calls.push({ method, params })
        return { ok: true, result: rootResult() }
      },
    })
    for (const payload of ["a string", [1, 2], null, ""]) {
      const response = await w.post(w.member.cookie, URL, payload)
      expect([JSON.stringify(payload), response.statusCode, response.json()])
        .toEqual([JSON.stringify(payload), 400, { ok: false, error: BAD_REQUEST }])
    }
    expect(calls).toEqual([])
  })

  it("待首次改密的会话在全局钩子被 403 拦下：响应带 password_change_required，只写全局 access-denied 审计", async () => {
    const w = await setup()
    const created = w.auth.createPlatformUser({ username: "a00002099", name: "待改密成员", email: "a00002099@example.com" })
    if (!created.ok) throw new Error("无法创建测试账号")
    const cookie = `${SESSION_COOKIE}=${w.auth.createSession(created.user.id).token}`
    const response = await w.post({ cookie }, URL, { hostId: "pc-a", path: null })
    expect([response.statusCode, response.json()]).toEqual([403, {
      ok: false, error: "请先修改初始密码", code: "password_change_required",
    }])
    const records = readAdminAudit(path.dirname(w.configDir))
    // 请求停在全局 preHandler，不会进入目录接口，因此没有 acp-directory-list 审计。
    expect(records.filter((record) => record.action === "acp-directory-list")).toEqual([])
    expect(records.filter((record) => record.action === "access-denied")).toMatchObject([{
      operator: "a00002099", category: "名单与策略", target: URL, scope: "尚未完成首次改密，拒绝访问", allowed: false,
    }])
  })

  it("仅带全局管理 Bearer 可以列任意电脑", async () => {
    const w = await setup()
    await w.pair(w.theirs, { onRpc: () => ({ ok: true, result: rootResult() }) })
    const response = await w.post(w.bearer, URL, { hostId: "pc-b", path: null })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, path: null, home: "C:\\Users\\demo" })
  })

  it("同一台电脑安装在途时列目录按 429 拒绝，且不发出 listDirs", async () => {
    const w = await setup()
    const calls: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let installHeld = false
    await w.pair(w.mine, {
      onRpc: async (method) => {
        calls.push(method)
        if (method === "install") {
          installHeld = true
          await gate
          return { ok: true, result: { tail: "" } }
        }
        if (method === "inspect") {
          return { ok: true, result: { home: null, installed: [], missing: [{ id: "deepseek", code: "package" }] } }
        }
        return { ok: false, code: "daemon_not_supported" }
      },
    })
    const pending = w.post(w.member.cookie, ENV_INSTALL_URL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" })
    await vi.waitFor(() => expect(installHeld).toBe(true))
    try {
      const limited = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
      expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: BUSY_DAEMON }])
    } finally {
      release()
    }
    await pending
    expect(calls).not.toContain("listDirs")
  })

  it("未登录 401 不写审计", async () => {
    const w = await setup()
    const response = await w.post({}, URL, { hostId: "pc-a", path: null })
    expect(response.statusCode).toBe(401)
    expect(readAdminAudit(path.dirname(w.configDir))).toEqual([])
  })

  it("offset 为超大安全整数时照常下发，Daemon 回空页即 200 空 entries", async () => {
    const w = await setup()
    const calls: unknown[] = []
    await w.pair(w.mine, {
      onRpc: (_method, params) => {
        calls.push(params)
        return { ok: true, result: { path: "C:\\work", home: null, entries: [], total: 250, nextOffset: null } }
      },
    })
    const offset = Number.MAX_SAFE_INTEGER
    const response = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: "C:\\work", offset })
    expect([response.statusCode, response.json()]).toEqual([200, {
      ok: true, path: "C:\\work", home: null, entries: [], total: 250, nextOffset: null,
    }])
    expect(calls).toEqual([{ path: "C:\\work", offset, limit: 200 }])
  })

  it("未接 Daemon 且没有合成实现时返回 503", async () => {
    const w = await setup({ daemon: false })
    const response = await w.post(w.member.cookie, URL, { hostId: "pc-a", path: null })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ ok: false, error: "当前实例未启用主机目录浏览" })
  })
})
