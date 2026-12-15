/**
 * 管理端 Agent 运行环境接口（POST /api/admin/acp/environments 与 POST /api/admin/acp/environments/install）的回归测试。
 *
 * 请求全部经进程内注入完成：不监听端口，不连接网关或现网服务；环境服务（AdminDeps.acpEnvironments）是内存里的
 * 合成实现，inspect / install 只读写内存状态，绝不触达真实主机、网络或包管理器；AcpRegistry 的启动计划恒返回
 * null，任何路径都不可能真的拉起 ssh / wsl / 适配器。
 * 验收口径：
 * - 未登录一律 401；
 * - 隔离环境（hostDiagnostics:false）未注入环境服务时 503；
 * - 请求体只认 revision 与可选 hostId（缺省表示本机；安装另加固定预设 preset）：非法请求、未知主机、未知预设、
 *   远端主机上不支持的预设一律 400，且在触碰环境服务之前整体拒绝；
 * - revision 必须等于当前 GET /api/admin/acp/workspace 的版本：过期 409；检测期间工作区被外部改动同样 409；
 * - 同一主机（含缺省本机）在途时重复请求 429，前一次完成后恢复；
 * - 检测异常按 502 呈现，原始输出不透传到响应；
 * - 安装前先检查：已安装直接幂等成功（不再安装），无可用安装方式 400；安装后复检未找到按 502 呈现；
 * - 成功返回 {ok:true, environments, defaultCwd}：本机用工作区默认目录，远端用检测结果里的默认目录。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "../src/agent/acp/registry.js"
import { ACP_WORKSPACE_FILE } from "../src/agent/acp/workspace.js"
import type { AcpEnvironment, AcpEnvironments } from "../src/agent/acp/environments.js"
import type { AcpHost } from "../src/agent/acp/launch.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const WORKSPACE_URL = "/api/admin/acp/workspace"
const ENVS_URL = "/api/admin/acp/environments"
const INSTALL_URL = "/api/admin/acp/environments/install"
const CHANGED = "主机或助手登记已变化，请刷新后重新检测"
/** 只应存在于内存合成错误里的内容：用来确认检测异常的原始输出不会被透传到响应。 */
const RAW_LEAK = "synthetic-raw-inspect-output-8e4b"

/** 合成远端主机：只作工作区登记，从不真的连接。 */
const LAB: AcpHost = { id: "lab", name: "实验室主机", kind: "ssh", target: "buildlab", port: 2022 }

/** 合成环境条目：字段与接口契约一一对应，installPackages 为空即「无可用安装方式」。 */
const env = (id: string, overrides: Partial<AcpEnvironment> = {}): AcpEnvironment => ({
  id,
  name: `合成环境 ${id}`,
  installed: false,
  command: `${id}-acp`,
  installPackages: [`synthetic-${id}-installer`],
  instructions: `先登录再安装合成环境 ${id}`,
  ...overrides,
})

/** 请求实际进入合成服务后通知测试，等测试放行再返回。 */
function deferred() {
  let enter!: () => void
  let resolve!: () => void
  const started = new Promise<void>(settle => { enter = settle })
  const released = new Promise<void>(settle => { resolve = settle })
  return { started, resolve, wait: () => { enter(); return released } }
}
type Deferred = ReturnType<typeof deferred>

/** 合成环境服务：环境清单与安装动作全部发生在内存，绝不触达真实主机、网络或包管理器。 */
function syntheticEnvironments(initial: readonly AcpEnvironment[]) {
  const environments = initial.map((item) => ({ ...item }))
  const inspectCalls: Array<AcpHost | undefined> = []
  const installCalls: Array<{ id: string; host?: AcpHost }> = []
  const state = {
    /** 检测结果里的默认目录：本机场景填工作区默认目录，远端场景填远端值。 */
    defaultCwd: undefined as string | undefined,
    /** inspect 抛出的合成异常（携带不应透传的原始输出）。 */
    error: undefined as Error | undefined,
    inspectGate: undefined as Deferred | undefined,
    installGate: undefined as Deferred | undefined,
    /** 安装成功后的状态变化；缺省把对应环境标记为已安装（复检未找到场景改成删除条目）。 */
    onInstall: undefined as ((id: string) => void) | undefined,
  }
  const service: AcpEnvironments = {
    async inspect(host) {
      inspectCalls.push(host)
      if (state.inspectGate) await state.inspectGate.wait()
      if (state.error) throw state.error
      return { environments: environments.map((item) => ({ ...item, installPackages: [...item.installPackages] })), defaultCwd: state.defaultCwd }
    },
    async install(id, host) {
      installCalls.push({ id, host })
      if (state.installGate) await state.installGate.wait()
      if (state.onInstall) state.onInstall(id)
      else {
        const target = environments.find((item) => item.id === id)
        if (target) target.installed = true
      }
    },
  }
  return { service, environments, inspectCalls, installCalls, state }
}

interface WorkspaceView { revision: string; defaultCwd: string }

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    rmSync(baseDir, { recursive: true, force: true })
  }
})

async function setup(environments?: AcpEnvironments) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-env-"))
  const apps: FastifyInstance[] = []
  fixtures.push({ baseDir, apps })
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  // 启动计划恒返回 null：本文件的所有用例都不允许真的拉起适配器（环境服务本身也是内存合成）。
  const loader = new ConfigLoader(baseDir, undefined, new AcpRegistry(path.join(configDir, ACP_REGISTRY_FILE), () => null))
  mkdirSync(configDir, { recursive: true })
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()

  const runtimeEnv = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env: runtimeEnv })
  const headers = { cookie: `${SESSION_COOKIE}=${auth.createSession(1).token}` }
  const app = Fastify()
  apps.push(app)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, token: "synthetic-environment-token", env: runtimeEnv, ports: resolvePorts(runtimeEnv), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
    acpEnvironments: environments,
  })

  let clock = 0
  /** 外部进程改写工作区文件：每次用不同的修改时间，下一次读取一定重新解析并换 revision。 */
  const writeWorkspace = (hosts: unknown[]) => {
    clock += 1
    const file = path.join(configDir, ACP_WORKSPACE_FILE)
    writeFileSync(file, JSON.stringify({ version: 1, hosts, profiles: [] }), "utf8")
    const at = new Date(Date.UTC(2026, 0, 1) + clock * 1000)
    utimesSync(file, at, at)
  }

  const read = async (): Promise<WorkspaceView> => {
    const res = await app.inject({ method: "GET", url: WORKSPACE_URL, headers })
    expect(res.statusCode).toBe(200)
    return res.json<WorkspaceView>()
  }
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, headers, payload })

  return { app, headers, read, writeWorkspace, post }
}

describe("管理端环境接口：登录与服务可用性", () => {
  it("未登录时检测与安装一律 401", async () => {
    const f = await setup()
    for (const res of [
      await f.app.inject({ method: "POST", url: ENVS_URL, payload: { revision: "missing" } }),
      await f.app.inject({ method: "POST", url: INSTALL_URL, payload: { revision: "missing", preset: "claude" } }),
    ]) {
      expect(res.statusCode).toBe(401)
      expect(res.json()).toMatchObject({ ok: false, error: "请先登录" })
    }
  })

  it("隔离环境未注入环境服务时 503", async () => {
    const f = await setup()
    const view = await f.read()
    for (const [url, payload] of [
      [ENVS_URL, { revision: view.revision }],
      [INSTALL_URL, { revision: view.revision, preset: "claude" }],
    ] as const) {
      const res = await f.post(url, payload)
      expect(res.statusCode).toBe(503)
      expect(res.json()).toMatchObject({ ok: false })
    }
  })
})

describe("管理端环境接口：检测", () => {
  it("本机检测成功：返回环境清单，defaultCwd 用工作区默认目录，服务收到 undefined 主机", async () => {
    const synth = syntheticEnvironments([env("claude"), env("zcode", { installed: true })])
    const f = await setup(synth.service)
    const view = await f.read()
    synth.state.defaultCwd = view.defaultCwd

    const res = await f.post(ENVS_URL, { revision: view.revision })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, environments: [env("claude"), env("zcode", { installed: true })], defaultCwd: view.defaultCwd })
    expect(synth.inspectCalls).toEqual([undefined])
    expect(synth.installCalls).toEqual([])
  })

  it("远端主机检测成功：服务收到该主机，defaultCwd 用检测结果里的远端值", async () => {
    const synth = syntheticEnvironments([env("claude")])
    const f = await setup(synth.service)
    f.writeWorkspace([LAB])
    const view = await f.read()
    synth.state.defaultCwd = "/home/build"

    const res = await f.post(ENVS_URL, { revision: view.revision, hostId: "lab" })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, environments: [env("claude")], defaultCwd: "/home/build" })
    expect(synth.inspectCalls).toEqual([LAB])
  })

  it("非法请求与未知主机 400：在触碰环境服务之前整体拒绝", async () => {
    const synth = syntheticEnvironments([])
    const f = await setup(synth.service)
    const view = await f.read()
    for (const [label, payload] of [
      ["缺少 revision", {}],
      ["revision 非字符串", { revision: 1 }],
      ["夹带未约定字段", { revision: view.revision, extra: 1 }],
      ["hostId 非字符串", { revision: view.revision, hostId: 7 }],
      ["未知主机", { revision: view.revision, hostId: "ghost" }],
    ] as const) {
      const res = await f.post(ENVS_URL, payload)
      expect(res.statusCode, label).toBe(400)
      expect(res.json(), label).toMatchObject({ ok: false })
    }
    expect(synth.inspectCalls).toEqual([])
  })

  it("过期 revision 409：检测与安装都不再触碰环境服务", async () => {
    const synth = syntheticEnvironments([])
    const f = await setup(synth.service)
    const view = await f.read()
    for (const [url, payload] of [
      [ENVS_URL, { revision: "stale-revision" }],
      [INSTALL_URL, { revision: "stale-revision", preset: "claude" }],
    ] as const) {
      const res = await f.post(url, payload)
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ ok: false, error: CHANGED })
    }
    expect(synth.inspectCalls).toEqual([])
    expect(synth.installCalls).toEqual([])
  })

  it("检测期间工作区被外部改动：按 409 呈现，不返回环境清单", async () => {
    const synth = syntheticEnvironments([env("claude")])
    const f = await setup(synth.service)
    const view = await f.read()
    const gate = deferred()
    synth.state.inspectGate = gate

    const pending = f.post(ENVS_URL, { revision: view.revision })
    await gate.started
    // 另一个进程直接改写磁盘：检测仍在途时 revision 已换代。
    f.writeWorkspace([LAB])
    gate.resolve()
    const res = await pending
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ ok: false, error: CHANGED })
    expect(res.body).not.toContain("environments")
  })

  it("同一主机在途时重复请求 429，完成后恢复（本机与远端同理，安装同样受限）", async () => {
    const synth = syntheticEnvironments([env("claude"), env("codex")])
    const f = await setup(synth.service)
    f.writeWorkspace([LAB])
    const view = await f.read()

    // 远端主机检测在途：同一主机的重复检测被限流。
    const remoteGate = deferred()
    synth.state.inspectGate = remoteGate
    const firstRemote = f.post(ENVS_URL, { revision: view.revision, hostId: "lab" })
    await remoteGate.started
    const duplicateRemote = await f.post(ENVS_URL, { revision: view.revision, hostId: "lab" })
    expect(duplicateRemote.statusCode).toBe(429)
    expect(duplicateRemote.json()).toMatchObject({ ok: false })
    remoteGate.resolve()
    expect((await firstRemote).statusCode).toBe(200)

    // 本机（缺省 hostId）同样按主机限流。
    const localGate = deferred()
    synth.state.inspectGate = localGate
    const firstLocal = f.post(ENVS_URL, { revision: view.revision })
    await localGate.started
    const duplicateLocal = await f.post(ENVS_URL, { revision: view.revision })
    expect(duplicateLocal.statusCode).toBe(429)
    localGate.resolve()
    expect((await firstLocal).statusCode).toBe(200)

    // 同一主机的重复安装同样被限流，且不会真的安装两次。
    const installGate = deferred()
    synth.state.installGate = installGate
    const firstInstall = f.post(INSTALL_URL, { revision: view.revision, hostId: "lab", preset: "codex" })
    await installGate.started
    const duplicateInstall = await f.post(INSTALL_URL, { revision: view.revision, hostId: "lab", preset: "codex" })
    expect(duplicateInstall.statusCode).toBe(429)
    installGate.resolve()
    expect((await firstInstall).statusCode).toBe(200)
    expect(synth.installCalls).toEqual([{ id: "codex", host: LAB }])
  })

  it("检测异常 502：原始输出不透传到响应", async () => {
    const synth = syntheticEnvironments([])
    const f = await setup(synth.service)
    const view = await f.read()
    synth.state.error = new Error(`ssh: connect to host 10.0.0.9 port 22: Connection refused\n${RAW_LEAK}`)

    const res = await f.post(ENVS_URL, { revision: view.revision })
    expect(res.statusCode).toBe(502)
    expect(res.json()).toMatchObject({ ok: false })
    expect(res.body).not.toContain(RAW_LEAK)
    expect(res.body).not.toContain("10.0.0.9")
    expect(synth.installCalls).toEqual([])
  })
})

describe("管理端环境接口：安装", () => {
  it("本机安装成功：安装后环境标记为已安装并返回最新清单", async () => {
    const synth = syntheticEnvironments([env("claude"), env("zcode", { installed: true })])
    const f = await setup(synth.service)
    const view = await f.read()
    synth.state.defaultCwd = view.defaultCwd

    const res = await f.post(INSTALL_URL, { revision: view.revision, preset: "claude" })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      ok: true,
      environments: [env("claude", { installed: true }), env("zcode", { installed: true })],
      defaultCwd: view.defaultCwd,
    })
    expect(synth.installCalls).toEqual([{ id: "claude", host: undefined }])
  })

  it("远端主机安装成功：安装请求携带该主机", async () => {
    const synth = syntheticEnvironments([env("codex")])
    const f = await setup(synth.service)
    f.writeWorkspace([LAB])
    const view = await f.read()
    synth.state.defaultCwd = "/home/build"

    const res = await f.post(INSTALL_URL, { revision: view.revision, preset: "codex", hostId: "lab" })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, environments: [env("codex", { installed: true })], defaultCwd: "/home/build" })
    expect(synth.installCalls).toEqual([{ id: "codex", host: LAB }])
  })

  it("安装期间同一主机 ID 改了目标，提示核对原主机，不对新目标复检", async () => {
    const synth = syntheticEnvironments([env("codex")])
    const f = await setup(synth.service)
    f.writeWorkspace([LAB])
    const view = await f.read()
    const gate = deferred()
    synth.state.installGate = gate
    const pending = f.post(INSTALL_URL, { revision: view.revision, hostId: LAB.id, preset: "codex" })
    await gate.started
    f.writeWorkspace([{ ...LAB, target: "otherlab" }])
    gate.resolve()
    const result = await pending
    expect(result.statusCode).toBe(409)
    expect(result.json()).toMatchObject({ ok: false, error: expect.stringContaining("核对原主机") })
    expect(synth.inspectCalls).toEqual([LAB])
    expect(synth.installCalls).toEqual([{ id: "codex", host: LAB }])
  })

  it("已安装时幂等成功：不再触发安装动作", async () => {
    const synth = syntheticEnvironments([env("zcode", { installed: true })])
    const f = await setup(synth.service)
    const view = await f.read()
    synth.state.defaultCwd = view.defaultCwd

    const res = await f.post(INSTALL_URL, { revision: view.revision, preset: "zcode" })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, environments: [env("zcode", { installed: true })], defaultCwd: view.defaultCwd })
    expect(synth.installCalls).toEqual([])
  })

  it("无可用安装方式 400：不触发安装动作", async () => {
    const synth = syntheticEnvironments([env("pi", { installPackages: [] })])
    const f = await setup(synth.service)
    const view = await f.read()

    const res = await f.post(INSTALL_URL, { revision: view.revision, preset: "pi" })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ ok: false })
    expect(synth.installCalls).toEqual([])
  })

  it("非法请求、未知预设与未知主机、远端不支持的预设 400", async () => {
    const synth = syntheticEnvironments([env("claude"), env("zcode")])
    const f = await setup(synth.service)
    f.writeWorkspace([LAB])
    const view = await f.read()
    for (const [label, payload] of [
      ["缺少 revision 与 preset", {}],
      ["缺少 preset", { revision: view.revision }],
      ["未知预设", { revision: view.revision, preset: "nope" }],
      ["未知主机", { revision: view.revision, preset: "claude", hostId: "ghost" }],
      ["本机专属预设装到远端", { revision: view.revision, preset: "zcode", hostId: "lab" }],
      ["夹带未约定字段", { revision: view.revision, preset: "claude", extra: true }],
    ] as const) {
      const res = await f.post(INSTALL_URL, payload)
      expect(res.statusCode, label).toBe(400)
      expect(res.json(), label).toMatchObject({ ok: false })
    }
    expect(synth.installCalls).toEqual([])
  })

  it("安装后复检未找到 502", async () => {
    const synth = syntheticEnvironments([env("opencode")])
    // 安装“成功”后条目反而消失：复检找不到该环境，按 502 呈现。
    synth.state.onInstall = (id) => {
      const at = synth.environments.findIndex((item) => item.id === id)
      if (at >= 0) synth.environments.splice(at, 1)
    }
    const f = await setup(synth.service)
    const view = await f.read()

    const res = await f.post(INSTALL_URL, { revision: view.revision, preset: "opencode" })
    expect(res.statusCode).toBe(502)
    expect(res.json()).toMatchObject({ ok: false })
    expect(synth.installCalls).toEqual([{ id: "opencode", host: undefined }])
  })
})
