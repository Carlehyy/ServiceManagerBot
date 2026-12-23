/**
 * 管理端「查看 Agent 配置」接口（POST /api/admin/acp/environments/config）的回归测试。
 *
 * 走真实回环接入监听 + 假 Daemon（与 acp-directories-admin.test.ts 同一套夹具）：
 * FakeDaemon 经 onRpc 钩子应答 agentConfig，不读取任何真实配置文件，运行目录与审计都在临时目录里。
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
import { ACP_AGENT_CONFIG_ERROR, agentConfigError, type AcpAgentConfig } from "../src/agent/acp/agent-config.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { startDaemonHarness, type DaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon, type FakeDaemonOptions, type FakeRpcAnswer } from "./fixtures/fake-daemon.js"

const TOKEN = "synthetic-agent-config-token"
const URL = "/api/admin/acp/environments/config"
const MEMBER = "a00003002"
/** 与 acp-agent-config.ts 的文案逐字一致。 */
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const BAD_REQUEST = "请选择已登记的电脑和有效的 Agent 预设"
const UNKNOWN_PRESET = "所选 Agent 预设无效"
const CHANGED = "主机或助手登记已变化，请刷新后重新查看"
const WORKSPACE_INVALID = "主机登记无效或仍是旧版本，请先运行助手工作区迁移"
const DISABLED = "当前实例未启用主机配置查看"
const OFFLINE = "这台电脑未连接，请确认 Daemon 正在运行"
const UPGRADE = "这台电脑上的 Daemon 版本较旧，暂不支持查看配置，请先升级 Daemon。"
const FAILED = "无法读取这个 Agent 的配置，请查看这台电脑上的 Daemon 日志后重试。"
const BUSY = "这台电脑正在处理其它请求，请稍后重试。"
const TOO_FREQUENT = "查看配置过于频繁，请稍后再试"
const BUSY_HOST = "这台电脑正在读取配置，请稍后重试"
const BUSY_GLOBAL = "正在读取配置的请求过多，请稍后再试"
/** 假配置里的显眼标记：它出现在响应里，但绝不能出现在审计里。 */
const MARKER = "sensitive-config-marker-9f2c"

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
  post: (auth: string | Record<string, string>, payload: unknown) => Promise<{ statusCode: number; json: <T = any>() => T }>
}

interface SetupOptions {
  daemon?: boolean
  /** 隔离预览式的合成实现：不连接 Daemon，用来单独验证路由自身的并发与限流。 */
  agentConfig?: AcpAgentConfig
  /** 额外登记到成员名下的电脑 ID（全局并发上限用）。 */
  extraHosts?: readonly string[]
}

async function setup(options: SetupOptions = {}): Promise<World> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-agent-config-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const harness = options.daemon === false ? null : await startDaemonHarness({ configDir })
  const registry = harness?.registry ?? new AcpRegistry(configDir)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  const created = auth.createPlatformUser({ username: MEMBER, name: "成员三", email: `${MEMBER}@example.com` })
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
    ...(options.agentConfig ? { acpAgentConfig: options.agentConfig } : {}),
  })
  const post = (authValue: string | Record<string, string>, payload: unknown) =>
    app.inject({ method: "POST", url: URL, headers: typeof authValue === "string" ? { cookie: authValue } : authValue, payload: payload as InjectOptions["payload"] })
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

/** 一份形状合法的 Daemon 配置结果；来源说明里埋了标记串。 */
const configResult = (overrides: Record<string, unknown> = {}) => ({
  preset: "zcode",
  mcpSupported: true,
  mcpFound: true,
  mcpSource: MARKER,
  mcp: [{ name: "demo-mcp", transport: "stdio", enabled: true, target: "demo-mcp.cmd", hasSecrets: false }],
  skillFound: true,
  skillSource: MARKER,
  skills: [{ name: "demo-skill", description: MARKER, modelInvocable: true, userInvocable: false }],
  ...overrides,
})

const body = (revision: string, overrides: Record<string, unknown> = {}) => ({ revision, hostId: "pc-a", preset: "zcode", ...overrides })

describe("查看 Agent 配置（经 Daemon）", () => {
  it("未登录 401；请求体严格校验，缺字段、多字段、ID 不合规或空 revision 都 400", async () => {
    const w = await setup()
    expect((await w.post({}, body(w.revision()))).statusCode).toBe(401)
    const invalid: unknown[] = [
      {},
      { revision: w.revision() },
      { hostId: "pc-a", preset: "zcode" },
      { revision: w.revision(), hostId: "pc-a" },
      { revision: w.revision(), preset: "zcode" },
      { ...body(w.revision()), extra: true },
      { ...body(w.revision()), limit: 10 },
      body(""),
      body(1 as unknown as string),
      body(w.revision(), { hostId: "PC-A" }),
      body(w.revision(), { hostId: "pc a" }),
      body(w.revision(), { hostId: "" }),
      body(w.revision(), { preset: "ZCode" }),
      body(w.revision(), { preset: "z code" }),
      body(w.revision(), { preset: "" }),
    ]
    for (const payload of invalid) {
      const response = await w.post(w.member.cookie, payload)
      expect([JSON.stringify(payload), response.statusCode]).toEqual([JSON.stringify(payload), 400])
      expect(response.json()).toEqual({ ok: false, error: BAD_REQUEST })
    }
    // 字符串、数组、null 请求体同样按 400 通用文案处理。
    for (const payload of ["a string", [1, 2], null]) {
      const response = await w.post(w.member.cookie, payload)
      expect([JSON.stringify(payload), response.statusCode, response.json()])
        .toEqual([JSON.stringify(payload), 400, { ok: false, error: BAD_REQUEST }])
    }
  })

  it("未知或不提供本机配置的预设返回 400，且不调用服务", async () => {
    const calls: string[] = []
    const w = await setup({ daemon: false, agentConfig: { async read() { calls.push("read"); return configResult() } } })
    const unsupported = await w.post(w.member.cookie, body(w.revision(), { preset: "codex" }))
    expect(unsupported.statusCode).toBe(400)
    expect(unsupported.json().error).toContain("暂不支持查看本机配置")
    for (const preset of ["claude", "not-a-preset"]) {
      const response = await w.post(w.member.cookie, body(w.revision(), { preset }))
      expect([preset, response.statusCode, response.json()]).toEqual([preset, 400, { ok: false, error: UNKNOWN_PRESET }])
    }
    expect(calls).toEqual([])
  })

  it("revision 不匹配 409；工作区仍是旧版本 400", async () => {
    const w = await setup()
    const stale = await w.post(w.member.cookie, body("stale"))
    expect([stale.statusCode, stale.json()]).toEqual([409, { ok: false, error: CHANGED }])
    // 旧格式工作区必须先跑迁移，不能拿它里面的主机清单去读配置。
    const revision = w.revision()
    writeFileSync(path.join(w.configDir, "acp-workspace.json"), JSON.stringify({ version: 2, hosts: [], profiles: [] }), "utf8")
    const invalid = await w.post(w.member.cookie, body(revision))
    expect([invalid.statusCode, invalid.json()]).toEqual([400, { ok: false, error: WORKSPACE_INVALID }])
  })

  it("别人的电脑与不存在的电脑回同一句 400，且都不发 RPC", async () => {
    const w = await setup()
    const calls: Array<{ method: string; params: unknown }> = []
    await w.pair(w.theirs, {
      onRpc: (method, params) => {
        calls.push({ method, params })
        return { ok: true, result: configResult() }
      },
    })
    const foreign = await w.post(w.member.cookie, body(w.revision(), { hostId: "pc-b" }))
    const missing = await w.post(w.member.cookie, body(w.revision(), { hostId: "pc-nope" }))
    expect([foreign.statusCode, foreign.json()]).toEqual([400, { ok: false, error: NO_HOST }])
    // 两者不可区分：否则接口会变成探测他人电脑是否存在的手段。
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
    expect(calls).toEqual([])
    // 管理员与全局 Bearer 可以读任意主机。
    expect((await w.post(w.admin.cookie, body(w.revision(), { hostId: "pc-b" }))).statusCode).toBe(200)
    expect((await w.post(w.bearer, body(w.revision(), { hostId: "pc-b" }))).statusCode).toBe(200)
  })

  it("成功返回 { ok: true, config }，只写一条不含配置内容的审计", async () => {
    const w = await setup()
    const calls: Array<{ method: string; params: unknown }> = []
    await w.pair(w.mine, {
      onRpc: (method, params) => {
        calls.push({ method, params })
        return { ok: true, result: configResult() }
      },
    })
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([200, { ok: true, config: configResult() }])
    // 下发给 Daemon 的只有预设：平台无法指定要读哪个文件。
    expect(calls).toEqual([{ method: "agentConfig", params: { preset: "zcode" } }])
    const audit = readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-agent-config-read")
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      operator: MEMBER, category: "本机执行", target: "ACP", scope: "daemon/pc-a zcode 200", allowed: true,
    })
    // 配置内容与来源说明都不进审计。
    expect(JSON.stringify(audit)).not.toContain(MARKER)
    expect(JSON.stringify(audit)).not.toContain("demo-mcp")
  })

  it("旧 Daemon 不支持 409 daemon_upgrade_required，文案要求先升级 Daemon", async () => {
    const w = await setup()
    // 缺省 onRpc 回 daemon_not_supported：模拟旧版 Daemon 不认识这个方法。
    await w.pair(w.mine)
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([409, { ok: false, error: UPGRADE, code: "daemon_upgrade_required" }])
  })

  it("电脑离线 409 daemon_host_offline", async () => {
    const w = await setup()
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([409, { ok: false, error: OFFLINE, code: "daemon_host_offline" }])
  })

  it("服务报正忙时按 429 返回，且不带机器码", async () => {
    const w = await setup({ daemon: false, agentConfig: { async read() { throw agentConfigError(ACP_AGENT_CONFIG_ERROR.BUSY) } } })
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([429, { ok: false, error: BUSY }])
    // 429 沿用现有接口的写法：只有中文提示，没有机器码。
    expect(response.json()).not.toHaveProperty("code")
  })

  it("同一台电脑同一时刻只允许一个在途读取请求", async () => {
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
        return { ok: true, result: configResult() }
      },
    })
    const pending = w.post(w.member.cookie, body(w.revision()))
    await vi.waitFor(() => expect(first).toBe(false))
    try {
      const limited = await w.post(w.member.cookie, body(w.revision()))
      expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: BUSY_HOST }])
    } finally {
      release()
    }
    expect((await pending).statusCode).toBe(200)
    // 在途请求结束后立即释放：同一台电脑可以继续读。
    expect((await w.post(w.member.cookie, body(w.revision()))).statusCode).toBe(200)
  })

  it("全局最多 4 个在途读取请求", async () => {
    const gates: Array<() => void> = []
    const w = await setup({
      daemon: false,
      extraHosts: ["pc-x1", "pc-x2", "pc-x3", "pc-x4"],
      agentConfig: {
        async read() {
          await new Promise<void>((resolve) => gates.push(resolve))
          return configResult()
        },
      },
    })
    const hosts = ["pc-a", "pc-x1", "pc-x2", "pc-x3", "pc-x4"]
    const pending = hosts.slice(0, 4).map((hostId) => w.post(w.member.cookie, body(w.revision(), { hostId })))
    await vi.waitFor(() => expect(gates.length).toBe(4))
    try {
      const limited = await w.post(w.member.cookie, body(w.revision(), { hostId: hosts[4]! }))
      expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: BUSY_GLOBAL }])
    } finally {
      for (const release of gates) release()
    }
    for (const response of await Promise.all(pending)) expect(response.statusCode).toBe(200)
  })

  it("每台电脑每分钟超过 60 次按 429 拒绝，不影响其它电脑", async () => {
    const w = await setup({ daemon: false, agentConfig: { async read() { throw agentConfigError(ACP_AGENT_CONFIG_ERROR.OFFLINE) } } })
    const revision = w.revision()
    for (let index = 0; index < 60; index += 1) {
      expect((await w.post(w.member.cookie, body(revision))).statusCode).toBe(409)
    }
    const limited = await w.post(w.member.cookie, body(revision))
    expect([limited.statusCode, limited.json()]).toEqual([429, { ok: false, error: TOO_FREQUENT }])
    // 频率按电脑计：另一台电脑不受影响。
    expect((await w.post(w.admin.cookie, body(revision, { hostId: "pc-b" }))).statusCode).toBe(409)
  })

  it("被拒绝的请求写 allowed:false 的审计", async () => {
    const w = await setup()
    const response = await w.post(w.member.cookie, body(w.revision(), { hostId: "pc-b" }))
    expect(response.statusCode).toBe(400)
    const audit = readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-agent-config-read")
    expect(audit.at(-1)).toMatchObject({ operator: MEMBER, category: "本机执行", target: "ACP", scope: "400", allowed: false })
  })

  it("未知异常按 502 agent_config_failed 返回，不透出原始错误文本", async () => {
    const w = await setup({
      daemon: false,
      agentConfig: { async read() { throw new Error("sensitive-agent-config-failure") } },
    })
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([502, { ok: false, error: FAILED, code: "agent_config_failed" }])
    expect(JSON.stringify(response.json())).not.toContain("sensitive")
  })

  it("未接 Daemon 且没有合成实现时返回 503", async () => {
    const w = await setup({ daemon: false })
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([503, { ok: false, error: DISABLED }])
  })

  it("未登录 401 不写审计", async () => {
    const w = await setup()
    expect((await w.post({}, body(w.revision()))).statusCode).toBe(401)
    expect(readAdminAudit(path.dirname(w.configDir))).toEqual([])
  })

  it("待首次改密的会话在全局钩子被 403 拦下：响应带 password_change_required，只写全局 access-denied 审计", async () => {
    const w = await setup()
    const created = w.auth.createPlatformUser({ username: "a00003099", name: "待改密成员", email: "a00003099@example.com" })
    if (!created.ok) throw new Error("无法创建测试账号")
    const cookie = `${SESSION_COOKIE}=${w.auth.createSession(created.user.id).token}`
    const response = await w.post({ cookie }, body(w.revision()))
    expect([response.statusCode, response.json()]).toEqual([403, {
      ok: false, error: "请先修改初始密码", code: "password_change_required",
    }])
    const records = readAdminAudit(path.dirname(w.configDir))
    // 请求停在全局 preHandler，不会进入配置接口，因此没有 acp-agent-config-read 审计。
    expect(records.filter((record) => record.action === "acp-agent-config-read")).toEqual([])
    expect(records.filter((record) => record.action === "access-denied")).toMatchObject([{
      operator: "a00003099", category: "名单与策略", target: URL, scope: "尚未完成首次改密，拒绝访问", allowed: false,
    }])
  })

  it("普通成员可以查看自己电脑的配置", async () => {
    const w = await setup()
    await w.pair(w.mine, { onRpc: (): FakeRpcAnswer => ({ ok: true, result: configResult() }) })
    const response = await w.post(w.member.cookie, body(w.revision()))
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, config: { preset: "zcode", mcpSupported: true } })
  })
})
