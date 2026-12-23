/**
 * 管理端远端 ACP 环境接口（POST /api/admin/acp/environments 与 /install）的回归测试（Daemon 版）。
 *
 * 检测与安装都经 Daemon 通道完成：这里在 127.0.0.1 的空闲端口上启动真实接入监听，
 * 由 FakeDaemon 经回环 WebSocket 连上并应答 rpc（inspect / install），不执行真实 ssh、npm 或 Agent。
 * 请求全部经进程内注入完成；运行目录、工作区与审计都在临时目录里。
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
import { serializeWorkspace, type WorkspaceData } from "../src/agent/acp/workspace.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { startDaemonHarness, type DaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon, type FakeDaemonOptions, type FakeRpcAnswer } from "./fixtures/fake-daemon.js"

const TOKEN = "synthetic-environment-token"
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const OFFLINE = "这台电脑未连接，请确认 Daemon 正在运行后重新检测"
const CHANGED = "主机或助手登记已变化，请刷新后重新检测"
const URL_INSPECT = "/api/admin/acp/environments"
const URL_INSTALL = "/api/admin/acp/environments/install"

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

type Rpc = { method: string; params: unknown }

interface World {
  app: FastifyInstance
  configDir: string
  daemon: DaemonHarness | null
  registry: AcpRegistry
  member: { cookie: string }
  admin: { cookie: string }
  bearer: { authorization: string }
  mine: WorkspaceData["hosts"][number]
  theirs: WorkspaceData["hosts"][number]
  revision: () => string
  /** 打分：成员的电脑存在但还没有 Daemon 接进来；需要在线时用 pair() 连一个。 */
  pair: (options?: Partial<FakeDaemonOptions> & { onRpc?: (method: string, params: unknown) => FakeRpcAnswer | Promise<FakeRpcAnswer> }) => Promise<FakeDaemon>
  /** 身份既可以直接给 Cookie 字符串，也可以给完整的请求头（如全局 Bearer）。 */
  post: (auth: string | Record<string, string>, url: string, payload: unknown) => Promise<{ statusCode: number; json: <T = any>() => T }>
}

async function setup(options: { daemon?: boolean } = { daemon: true }): Promise<World> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-env-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const harness = options.daemon ? await startDaemonHarness({ configDir }) : null
  const registry = harness?.registry ?? new AcpRegistry(configDir)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  const created = auth.createPlatformUser({ username: "a00002001", name: "成员一", email: "a00002001@example.com" })
  if (!created.ok) throw new Error("无法创建测试账号")
  expect(auth.changePassword(created.user.id, created.initialPassword, "synthetic-member-pass")).toBe("ok")
  const mine = { id: "pc-a", ownerId: created.user.id, name: "成员电脑", kind: "daemon" as const, os: "windows" as const }
  const theirs = { id: "pc-b", ownerId: 1, name: "管理员电脑", kind: "daemon" as const, os: "windows" as const }
  writeFileSync(path.join(configDir, "acp-workspace.json"), serializeWorkspace({ version: 3, hosts: [mine, theirs], profiles: [] }), "utf8")
  const app = Fastify()
  const entry = { baseDir, apps: [app], daemons: [] as FakeDaemon[], harnesses: harness ? [harness] : [] }
  fixtures.push(entry)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
    ...(harness ? { acpDaemon: harness.service } : {}),
  })
  const post = (auth: string | Record<string, string>, url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers: typeof auth === "string" ? { cookie: auth } : auth, payload: payload as InjectOptions["payload"] })
      .then((response) => ({ statusCode: response.statusCode, json: <T = any>() => response.json<T>() }))
  return {
    app, configDir, daemon: harness, registry, mine, theirs,
    member: { cookie: `${SESSION_COOKIE}=${auth.createSession(created.user.id).token}` },
    admin: { cookie: `${SESSION_COOKIE}=${auth.createSession(1).token}` },
    bearer: { authorization: `Bearer ${TOKEN}` },
    revision: () => registry.workspace.read().revision,
    pair: async (pairOptions = {}) => {
      const pairing = harness!.service.createPairing(mine.ownerId, { hostId: mine.id })
      const fake = await FakeDaemon.connect({ url: harness!.url, pairCode: pairing.pairingCode, ...pairOptions })
      entry.daemons.push(fake)
      await fake.waitFor((frame) => frame.t === "welcome")
      return fake
    },
    post,
  }
}

const inspectResult = (installed: string[], missing: { id: string; code: string | null }[] = [], home: string | null = "C:\\Users\\dev") => ({ home, installed, missing })

describe("环境检测与安装（经 Daemon）", () => {
  it("必须指定已登记且自己名下的主机；他人主机与未登记主机回同一句话且不发 RPC", async () => {
    const w = await setup()
    const revision = w.revision()
    expect((await w.post({}, URL_INSPECT, { revision, hostId: "pc-a" })).statusCode).toBe(401)
    expect((await w.post(w.member.cookie, URL_INSPECT, { revision })).statusCode).toBe(400)
    const foreign = await w.post(w.member.cookie, URL_INSPECT, { revision, hostId: "pc-b" })
    const missing = await w.post(w.member.cookie, URL_INSPECT, { revision, hostId: "nope" })
    expect([foreign.statusCode, foreign.json()]).toEqual([400, { ok: false, error: NO_HOST }])
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
    // 请求体不能指定目标或包名：多带字段一律 400。
    expect((await w.post(w.member.cookie, URL_INSPECT, { revision, hostId: "pc-a", target: "evil@example" })).statusCode).toBe(400)
    expect((await w.post(w.member.cookie, URL_INSTALL, { revision, hostId: "pc-a", preset: "deepseek", packages: ["x"] })).statusCode).toBe(400)
  })

  it("未接 Daemon 时两条路由都 503，并留下被拒审计", async () => {
    const w = await setup({ daemon: false })
    const response = await w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ ok: false, error: "当前实例未启用主机环境操作" })
    const install = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" })
    expect(install.statusCode).toBe(503)
    const denied = readAdminAudit(path.dirname(w.configDir)).filter((record) => !record.allowed && record.action.startsWith("acp-environment"))
    expect(denied.map((record) => record.action).sort()).toEqual(["acp-environment-inspect", "acp-environment-install"])
  })

  it("电脑未连接时按冲突返回固定文案与 daemon_host_offline", async () => {
    const w = await setup()
    const response = await w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ ok: false, error: OFFLINE, code: "daemon_host_offline" })
    const install = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" })
    expect(install.statusCode).toBe(409)
    expect(install.json()).toEqual({ ok: false, error: OFFLINE, code: "daemon_host_offline" })
  })

  it("在线检测经 rpc(inspect) 取原始事实并映射成环境清单；响应不含默认目录", async () => {
    const w = await setup()
    const calls: Rpc[] = []
    await w.pair({
      onRpc: (method, params) => {
        calls.push({ method, params })
        return { ok: true, result: inspectResult(["zcode"], [{ id: "codeagent", code: "app" }, { id: "deepseek", code: "package" }]) }
      },
    })
    const response = await w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      ok: true,
      environments: [
        { id: "zcode", name: "ZCode", installed: true, command: "zcode-acp", installPackages: [], instructions: expect.any(String) },
        { id: "codeagent", name: "CodeAgent 3.x", installed: false, command: "codeagent", missing: expect.stringContaining("codeagentcli.exe") },
        { id: "deepseek", name: "DeepSeek", installed: false, command: "dsh-acp", installPackages: ["@openma/deepseek-harness-acp"], missing: expect.stringContaining("@openma/deepseek-harness-acp") },
        { id: "codex", installed: false, installPackages: [], missing: expect.stringContaining("升级 Daemon") },
      ],
    })
    expect(response.json().environments[0]).not.toHaveProperty("missing")
    expect(response.json()).not.toHaveProperty("defaultCwd")
    // 平台只按主机 ID 请求检测，不下发任何目标或命令。
    expect(calls).toEqual([{ method: "inspect", params: {} }])
    const audit = readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-environment-inspect")
    expect(audit.at(-1)).toMatchObject({ allowed: true, scope: "daemon/pc-a 200" })
  })

  it("Codex 安装只发送白名单 ID，旧节点不可安装，升级后复检", async () => {
    const w = await setup()
    let supported = false
    let installed = false
    const calls: Rpc[] = []
    await w.pair({
      onRpc: (method, params) => {
        calls.push({ method, params })
        if (method === "install") {
          installed = true
          return { ok: true, result: { tail: "" } }
        }
        return { ok: true, result: inspectResult(installed ? ["codex"] : [], supported && !installed ? [{ id: "codex", code: "package" }] : []) }
      },
    })
    const body = { revision: w.revision(), hostId: "pc-a", preset: "codex" }
    expect((await w.post(w.member.cookie, URL_INSTALL, body)).statusCode).toBe(400)
    expect(installed).toBe(false)
    supported = true
    expect((await w.post(w.member.cookie, URL_INSTALL, { ...body, command: "other" })).statusCode).toBe(400)
    const result = await w.post(w.member.cookie, URL_INSTALL, body)
    expect(result.statusCode).toBe(200)
    expect(result.json().environments).toContainEqual(expect.objectContaining({ id: "codex", installed: true }))
    expect(calls.filter(c => c.method === "install")).toEqual([{ method: "install", params: { preset: "codex" } }])
    expect(calls.at(-1)?.method).toBe("inspect")
  })

  it("安装走 rpc(install, { preset })：先安装再复检，只有复检到运行入口才算成功", async () => {
    const w = await setup()
    const calls: Rpc[] = []
    const state = { installed: ["zcode"] as string[], missing: [{ id: "deepseek", code: "package" as string | null }] }
    await w.pair({
      onRpc: (method, params) => {
        calls.push({ method, params })
        if (method === "install") {
          state.installed = ["zcode", "deepseek"]
          state.missing = []
          return { ok: true, result: { tail: "added 1 package" } }
        }
        return { ok: true, result: inspectResult(state.installed, state.missing) }
      },
    })
    const response = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" })
    expect(response.statusCode).toBe(200)
    expect(response.json().environments.find((entry: { id: string }) => entry.id === "deepseek")).toMatchObject({ installed: true })
    expect(calls).toEqual([
      { method: "inspect", params: {} },
      { method: "install", params: { preset: "deepseek" } },
      { method: "inspect", params: {} },
    ])
    const audit = readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-environment-install")
    expect(audit.at(-1)).toMatchObject({ allowed: true, scope: "daemon/pc-a deepseek 200" })
    // 需要手动安装的预设不会被自动安装；已安装的预设直接成功、不重复安装。
    const manual = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "zcode" })
    expect(manual.statusCode).toBe(200)
    expect((await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "claude" })).json()).toEqual({ ok: false, error: "所选 Agent 预设无效" })
    expect(calls.filter((call) => call.method === "install")).toHaveLength(1)
  })

  it("没有可自动安装的包时按手动安装拒绝，不发起安装", async () => {
    const w = await setup()
    const calls: Rpc[] = []
    await w.pair({
      onRpc: (method, params) => {
        calls.push({ method, params })
        return { ok: true, result: inspectResult([], [{ id: "zcode", code: "package" }]) }
      },
    })
    const response = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "zcode" })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ ok: false, error: "此环境需要手动安装，请在这台电脑上按「安装说明」手动安装" })
    expect(calls.filter((call) => call.method === "install")).toEqual([])
  })

  it("安装后复检仍未检测到入口时返回 502，且不启动第二次安装", async () => {
    const w = await setup()
    const calls: Rpc[] = []
    await w.pair({
      onRpc: (method, params) => {
        calls.push({ method, params })
        // 合成安装没有改变检测结果：复检仍然缺包。
        return method === "install" ? { ok: true, result: { tail: "" } } : { ok: true, result: inspectResult([], [{ id: "deepseek", code: "package" }]) }
      },
    })
    const response = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" })
    expect(response.statusCode).toBe(502)
    // 复检结果带着缺什么：页面据此直接给出下一步，而不是只报一句失败。
    expect(response.json().error).toContain("安装后仍未检测到：")
    expect(response.json().error).toContain("@openma/deepseek-harness-acp")
    expect(calls.filter((call) => call.method === "install")).toHaveLength(1)
    expect(calls.filter((call) => call.method === "inspect")).toHaveLength(2)
  })

  it("检测与安装失败只回固定文案，不透出 Daemon 的异常细节", async () => {
    const w = await setup()
    await w.pair({ onRpc: () => ({ ok: false, code: "daemon_spawn_failed", message: "sensitive-spawn-output" }) })
    const failed = await w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })
    expect(failed.statusCode).toBe(502)
    expect(failed.json()).toEqual({ ok: false, error: "检测失败，请确认这台电脑上的 Daemon 正在运行，并查看 Daemon 日志后重试" })
    expect(JSON.stringify(failed.json())).not.toContain("sensitive-spawn-output")
  })

  it("安装失败与复检失败都归到「安装或复检失败」", async () => {
    const w = await setup()
    const state = { installed: [] as string[] }
    await w.pair({
      onRpc: (method) => method === "install"
        ? { ok: false, code: "daemon_failed", message: "sensitive-install-output" }
        : { ok: true, result: inspectResult(state.installed, [{ id: "deepseek", code: "package" }]) },
    })
    const response = await w.post(w.member.cookie, URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" })
    expect(response.statusCode).toBe(502)
    expect(response.json().error).toContain("安装或复检失败")
    expect(JSON.stringify(response.json())).not.toContain("sensitive-install-output")
  })

  it("同一主机检测未结束时拒绝并发操作，完成后释放限流", async () => {
    const w = await setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    await w.pair({
      onRpc: async () => {
        if (first) {
          first = false
          await gate
        }
        return { ok: true, result: inspectResult([]) }
      },
    })
    const pending = w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })
    await vi.waitFor(() => expect(first).toBe(false))
    try {
      const limited = await w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })
      expect(limited.statusCode).toBe(429)
      expect(limited.json()).toEqual({ ok: false, error: "这台电脑正在执行环境操作，请稍后重新检测" })
    } finally {
      release()
    }
    expect((await pending).statusCode).toBe(200)
    expect((await w.post(w.member.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })).statusCode).toBe(200)
  })

  it("列目录在途时检测与安装按 acp_env_busy 返回 429，不误报成检测失败", async () => {
    const w = await setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let held = false
    await w.pair({
      onRpc: async (method) => {
        if (method === "listDirs") {
          held = true
          await gate
          return { ok: true, result: { path: null, home: null, entries: [], total: 0, nextOffset: null } }
        }
        return { ok: false, code: "daemon_not_supported" }
      },
    })
    const pending = w.post(w.member.cookie, "/api/admin/acp/directories", { hostId: "pc-a", path: null })
    await vi.waitFor(() => expect(held).toBe(true))
    try {
      for (const [url, payload] of [
        [URL_INSPECT, { revision: w.revision(), hostId: "pc-a" }],
        [URL_INSTALL, { revision: w.revision(), hostId: "pc-a", preset: "deepseek" }],
      ] as const) {
        const response = await w.post(w.member.cookie, url, payload)
        expect([url, response.statusCode, response.json()]).toEqual([url, 429, {
          ok: false,
          error: "这台电脑正在处理其它请求（例如浏览目录），请稍后重试。",
          code: "acp_env_busy",
        }])
      }
    } finally {
      release()
    }
    expect((await pending).statusCode).toBe(200)
  })

  it("版本不一致或登记仍是旧版本时拒绝；管理员与全局 Bearer 可操作任意主机", async () => {
    const w = await setup()
    await w.pair({ onRpc: () => ({ ok: true, result: inspectResult(["zcode"]) }) })
    expect((await w.post(w.member.cookie, URL_INSPECT, { revision: "stale", hostId: "pc-a" })).statusCode).toBe(409)
    expect((await w.post(w.member.cookie, URL_INSPECT, { revision: "stale", hostId: "pc-a" })).json()).toEqual({ ok: false, error: CHANGED })
    expect((await w.post(w.admin.cookie, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })).statusCode).toBe(200)
    expect((await w.post(w.bearer, URL_INSPECT, { revision: w.revision(), hostId: "pc-a" })).statusCode).toBe(200)
    writeFileSync(path.join(w.configDir, "acp-workspace.json"), JSON.stringify({ version: 2, hosts: [], profiles: [] }), "utf8")
    const stale = await w.post(w.admin.cookie, URL_INSPECT, { revision: "invalid", hostId: "pc-a" })
    expect(stale.statusCode).toBe(400)
    expect(stale.json().error).toContain("迁移")
  })
})
