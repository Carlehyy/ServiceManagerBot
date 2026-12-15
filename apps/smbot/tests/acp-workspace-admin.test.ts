/**
 * 管理端助手工作区接口（GET/PUT /api/admin/acp/workspace 与 POST /api/admin/acp/test）的验收。
 *
 * 请求全部经进程内注入完成：不监听端口，不连接网关或现网服务；运行目录、机主登记文件、后台账号与
 * 审计都是临时目录里的合成数据。连接测试经 AcpRegistry 的离线启动计划拉起本地假适配器
 * （tests/fixtures/fake-acp.mjs，不联网，除 FAKE_ACP_LOG 外不写任何文件），不触碰真实 ssh/wsl/Agent。
 * 验收口径：
 * - 未登录一律 401，令牌方式可用；
 * - 保存读回：revision 一致才可保存，保存后读取与磁盘一致，revision 等于文件内容哈希，默认工作目录落盘；
 * - 热加载：机主改登记文件、外部改工作区文件，下一次读取立即反映，A→B→A 也能被当前进程观察到；
 * - 机主私有登记：管理端只见 ID 与名称，不能被同名预设覆盖，登记文件不被改写；
 * - 无效主机/预设/字段/ID 冲突/revision 冲突整体拒绝，磁盘保持原样并留审计；
 * - 文件损坏（工作区、机主登记、权限策略）时拒绝保存且不覆盖；
 * - 受治理的角色变更：被角色绑定的助手不能删，先解绑再删；成功与被拒都留审计；
 * - 逐助手下线：offlineAgentIds 默认空（兼容旧文件），PUT 支持该字段且旧请求缺失时保留已有下线状态，
 *   不存在/重复/非法 ID 整体拒绝，删除助手时清理条目，机主登记只读不改写，下线不影响连接测试诊断；
 * - 连接测试：真实握手只有 initialize 与 session/new（不发 session/prompt），错误按口径呈现，并发重复被限流。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { newAccessRole, type AccessPolicy, type AccessRole } from "../src/acl/access-policy.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "../src/agent/acp/registry.js"
import type { AcpHost, AcpProfile } from "../src/agent/acp/launch.js"
import type { AcpConnectionOptions } from "../src/agent/acp/stdio.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))
const WORKSPACE_URL = "/api/admin/acp/workspace"
const TEST_URL = "/api/admin/acp/test"
const POLICY_URL = "/api/admin/access-policy"
const TOKEN = "synthetic-workspace-token"
const FIRST = "a00001001"
const CHANGED = "助手或主机配置已更新，请核对最新配置后重试"
const BROKEN = "登记文件损坏，未覆盖配置。请先修复登记文件"
const SHAPE_ERROR = "请提交完整的助手和主机配置及版本号"

/** 只应出现在机主登记文件里的合成内容：用来确认它们不会经由管理接口或审计出现。 */
const PRIVATE = { flag: "synthetic-owner-flag-7f3a", secret: "synthetic-owner-secret-9b1c" }

interface WorkspaceView {
  status: "missing" | "invalid" | "ready"
  revision: string
  hosts: AcpHost[]
  profiles: AcpProfile[]
  offlineAgentIds: string[]
  defaultCwd: string
  presets: Array<{ id: string; name: string; remote: boolean; installed: boolean }>
  agents: Array<{ id: string; name: string }>
  agentRegistryStatus: "ready" | "missing" | "invalid"
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    // Windows：假适配器子进程异步退出期间其 cwd 仍锁定临时目录，等待退出后再清理。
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

async function setup() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-ws-"))
  const apps: FastifyInstance[] = []
  fixtures.push({ baseDir, apps })
  const logFile = (id: string) => path.join(baseDir, "logs", `fake-${id}.jsonl`)

  /** 离线启动计划：任何预设、任何主机（含 SSH/WSL）都只拉起本地假适配器，绝不启动真实进程。 */
  const plan = (profile: AcpProfile, _host?: AcpHost): AcpConnectionOptions => ({
    command: process.execPath,
    args: profile.id === "slow-helper" ? [FAKE_ACP, "ok", "--delay=700"]
      : profile.id === "lab-helper" ? [FAKE_ACP, "offline"]
        : [FAKE_ACP, profile.id === "model-helper" ? "preview_models" : "ok"],
    cwd: baseDir,
    env: { FAKE_ACP_LOG: logFile(profile.id) },
    sessionCwd: profile.cwd,
    ...(profile.model === undefined ? {} : { model: profile.model }),
  })
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  const loader = new ConfigLoader(baseDir, undefined, new AcpRegistry(path.join(configDir, ACP_REGISTRY_FILE), plan))
  mkdirSync(configDir, { recursive: true })
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()

  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  const headers = { cookie: `${SESSION_COOKIE}=${auth.createSession(1).token}` }
  const app = Fastify()
  apps.push(app)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
  })

  let clock = 0
  /** 机主/外部进程改写文件：每次用不同的修改时间，下一次读取一定重新解析。 */
  const stamp = (file: string, text: string) => {
    clock += 1
    writeFileSync(file, text, "utf8")
    const at = new Date(Date.UTC(2026, 0, 1) + clock * 1000)
    utimesSync(file, at, at)
  }
  const registryFile = path.join(configDir, ACP_REGISTRY_FILE)
  const workspaceFile = path.join(configDir, "acp-workspace.json")
  /** 机主登记带私有启动参数的合成助手（auth_required 场景，用于错误呈现）。 */
  const ownerRegisters = (ids: string[]) => stamp(registryFile, JSON.stringify({
    version: 1,
    agents: ids.map((id) => ({
      id,
      name: `机主助手 ${id}`,
      command: process.execPath,
      args: [FAKE_ACP, "auth_required", `--marker=${PRIVATE.flag}`],
      cwd: baseDir,
      env: { ACP_API_KEY: PRIVATE.secret, FAKE_ACP_LOG: logFile(id) },
    })),
  }))
  const writeWorkspace = (hosts: unknown, profiles: unknown) => stamp(workspaceFile, JSON.stringify({ version: 1, hosts, profiles }))

  const read = async (sendWith: Record<string, string> = headers): Promise<WorkspaceView> => {
    const res = await app.inject({ method: "GET", url: WORKSPACE_URL, headers: sendWith })
    expect(res.statusCode).toBe(200)
    return res.json<WorkspaceView>()
  }
  const save = (hosts: unknown[], profiles: unknown[], revision: string, sendWith: Record<string, string> = headers, extra: Record<string, unknown> = {}) =>
    app.inject({ method: "PUT", url: WORKSPACE_URL, headers: sendWith, payload: { revision, hosts, profiles, ...extra } })
  const connect = (agentId: unknown, revision: unknown) =>
    app.inject({ method: "POST", url: TEST_URL, headers, payload: { agentId, revision } })

  const policyView = async () => {
    const res = await app.inject({ method: "GET", url: POLICY_URL, headers })
    expect(res.statusCode).toBe(200)
    return res.json<{ policy: AccessPolicy; revision: string }>()
  }
  const savePolicy = async (policy: unknown, revision: string) => {
    const res = await app.inject({ method: "PUT", url: POLICY_URL, headers, payload: { policy, revision } })
    expect(res.statusCode).toBe(200)
    return res.json<{ policy: AccessPolicy; revision: string }>()
  }

  return {
    app, baseDir, loader, headers, bearer: { authorization: `Bearer ${TOKEN}` },
    registryFile, workspaceFile, logFile, ownerRegisters, writeWorkspace,
    read, save, connect, policyView, savePolicy,
  }
}

const fileText = (file: string): string => readFileSync(file, "utf8")
const revisionOf = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex")

/** 本机助手档案：预设与服务运行账号可解析的位置（默认工作目录）。 */
const localProfile = (view: WorkspaceView, id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ id, name: `合成助手 ${id}`, preset: "zcode", cwd: view.defaultCwd, ...overrides })
/** 相对工作目录的错误提示按平台口径断言（win32 要求盘符或 UNC 共享，POSIX 要求 / 开头）。 */
const IS_WINDOWS = process.platform === "win32"
const RELATIVE_CWD_ERROR = IS_WINDOWS ? "本机工作目录需要带盘符或 UNC 共享的绝对路径" : "请填写以 / 开头的绝对工作目录"

function expectNoLaunchDetails(text: string): void {
  for (const value of Object.values(PRIVATE)) expect(text).not.toContain(value)
}

describe("管理端工作区：登录与读取", () => {
  it("未登录时读取、保存与连接测试一律 401", async () => {
    const f = await setup()
    for (const res of [
      await f.app.inject({ method: "GET", url: WORKSPACE_URL }),
      await f.app.inject({ method: "PUT", url: WORKSPACE_URL, payload: { revision: "missing", hosts: [], profiles: [] } }),
      await f.app.inject({ method: "POST", url: TEST_URL, payload: { agentId: "x", revision: "missing" } }),
    ]) {
      expect(res.statusCode).toBe(401)
      expect(res.json()).toMatchObject({ ok: false, error: "请先登录" })
    }
  })

  it("初始快照：工作区与登记表都缺失；预设只含 ID/名称/是否远端/是否安装", async () => {
    const f = await setup()
    const view = await f.read(f.bearer)
    expect(view.status).toBe("missing")
    expect(view.revision).toBe("missing")
    expect(view.hosts).toEqual([])
    expect(view.profiles).toEqual([])
    expect(view.agents).toEqual([])
    expect(view.agentRegistryStatus).toBe("missing")
    expect(view.presets).toHaveLength(10)
    expect(Object.keys(view.presets[0]!).sort()).toEqual(["id", "installed", "name", "remote"])
    expectNoLaunchDetails(JSON.stringify(view))
  })

  it("保存后读回：内容与磁盘一致，revision 等于文件内容哈希，默认工作目录被创建", async () => {
    const f = await setup()
    const first = await f.read()
    const hosts = [{ id: "lab", name: "实验室主机", kind: "ssh", target: "buildlab.example", port: 2022 }]
    const profiles = [
      localProfile(first, "archivist", { model: "glm-4.7" }),
      { id: "remote-helper", name: "远端助手", preset: "claude", hostId: "lab", cwd: "/srv/build" },
    ]
    const saved = await f.save(hosts, profiles, first.revision)
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toEqual({ ok: true })

    const view = await f.read()
    expect(view.status).toBe("ready")
    expect(view.hosts).toEqual(hosts)
    expect(view.profiles).toEqual([
      { id: "archivist", name: "合成助手 archivist", preset: "zcode", cwd: first.defaultCwd, model: "glm-4.7" },
      { id: "remote-helper", name: "远端助手", preset: "claude", hostId: "lab", cwd: "/srv/build" },
    ])
    expect(view.revision).toBe(revisionOf(f.workspaceFile))
    expect(JSON.parse(fileText(f.workspaceFile))).toMatchObject({ version: 1, hosts, profiles })
    expect(existsSync(first.defaultCwd)).toBe(true)

    // 形状不完整或夹带未约定字段整体拒绝；旧 revision 不能再保存。
    expect((await f.app.inject({ method: "PUT", url: WORKSPACE_URL, headers: f.headers, payload: { hosts: [], profiles: [] } })).statusCode).toBe(400)
    const extra = await f.app.inject({ method: "PUT", url: WORKSPACE_URL, headers: f.headers, payload: { revision: view.revision, hosts: [], profiles: [], note: "x" } })
    expect(extra.json()).toMatchObject({ ok: false, error: SHAPE_ERROR })
    expect((await f.save([], [], first.revision)).json()).toMatchObject({ ok: false, error: CHANGED })
    expect((await f.save([], [], view.revision)).statusCode).toBe(200)
  })

  it.skipIf(!IS_WINDOWS)("本机工作目录接受 UNC 共享绝对路径并原样读回", async () => {
    const f = await setup()
    const view = await f.read()
    const cwd = "\\\\fileserver\\share\\agents"
    const res = await f.save([], [{ id: "unc-helper", name: "共享助手", preset: "zcode", cwd }], view.revision)
    expect(res.statusCode).toBe(200)
    expect((await f.read()).profiles).toEqual([{ id: "unc-helper", name: "共享助手", preset: "zcode", cwd }])
  })
})

describe("管理端工作区：热加载与机主私有登记", () => {
  it("外部改工作区文件立即反映；A→B→A 也能被当前进程观察到", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [localProfile(view, "a-one")], view.revision)).statusCode).toBe(200)
    expect((await f.read()).agents.map((a) => a.id)).toEqual(["a-one"])

    // 另一个进程直接改写磁盘：无需重启，下一次读取即新内容与 revision；旧 revision 保存被拒。
    f.writeWorkspace([], [localProfile(view, "b-two")])
    const changed = await f.read()
    expect(changed.profiles.map((p) => p.id)).toEqual(["b-two"])
    expect(changed.revision).toBe(revisionOf(f.workspaceFile))
    expect((await f.save([], [], view.revision)).json()).toMatchObject({ ok: false, error: CHANGED })

    // 连续修改回到先前内容（A→B→A）不被缓存吃掉。
    expect((await f.save([], [localProfile(view, "a-one")], changed.revision)).statusCode).toBe(200)
    expect((await f.read()).agents.map((a) => a.id)).toEqual(["a-one"])
  })

  it("机主登记只公开 ID 与名称：不泄漏启动参数，不能被同名预设覆盖，登记文件不被改写", async () => {
    const f = await setup()
    f.ownerRegisters(["owner-tool", "owner-archivist"])
    const view = await f.read()
    expect(view.agents).toEqual([
      { id: "owner-archivist", name: "机主助手 owner-archivist" },
      { id: "owner-tool", name: "机主助手 owner-tool" },
    ])
    expect(view.agentRegistryStatus).toBe("ready")
    expectNoLaunchDetails(JSON.stringify(view))

    // 同名助手 ID 不能覆盖机主登记；登记文件字节不变。
    const registryBefore = fileText(f.registryFile)
    expect((await f.save([], [localProfile(view, "owner-tool")], view.revision)).json())
      .toMatchObject({ ok: false, error: "助手 ID 与机主登记重复，请换一个 ID" })

    // 保存其他助手成功：公开快照合并两处来源（按 ID 排序），登记文件仍保持原样。
    expect((await f.save([], [localProfile(view, "team-helper")], view.revision)).statusCode).toBe(200)
    const merged = await f.read()
    expect(merged.agents.map((a) => a.id)).toEqual(["owner-archivist", "owner-tool", "team-helper"])
    expect(JSON.parse(fileText(f.workspaceFile)).profiles.map((p: { id: string }) => p.id)).toEqual(["team-helper"])
    expect(fileText(f.registryFile)).toBe(registryBefore)

    // 机主撤销登记：下一次读取立即消失，只剩管理端保存的助手。
    f.ownerRegisters([])
    expect((await f.read()).agents.map((a) => a.id)).toEqual(["team-helper"])
  })
})

describe("管理端工作区：无效输入整体拒绝", () => {
  it("无效主机/预设/字段/ID 冲突：磁盘保持原样并留被拒审计", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [], view.revision)).statusCode).toBe(200)
    const before = await f.read()
    const diskBefore = fileText(f.workspaceFile)
    const ssh = { id: "lab", name: "实验室", kind: "ssh", target: "buildlab" }
    const wsl = { id: "dev", name: "发行版", kind: "wsl", target: "Ubuntu-22.04" }
    // win32 专属：单根 \ 目录与盘符相对路径都不是可用的本机工作目录。
    const windowsCases: Array<[string, unknown[], unknown[], string]> = IS_WINDOWS ? [
      ["单根反斜杠目录", [], [localProfile(before, "x", { cwd: "\\agents" })], RELATIVE_CWD_ERROR],
      ["盘符相对路径", [], [localProfile(before, "x", { cwd: "C:agents" })], RELATIVE_CWD_ERROR],
    ] : []
    const cases: Array<[string, unknown[], unknown[], string]> = [
      ["主机类型", [{ ...ssh, kind: "tcp" }], [], "请选择 SSH 或 WSL"],
      ["WSL 带端口", [{ ...wsl, port: 22 }], [], "仅 SSH 可指定端口，范围为 1 到 65535"],
      ["SSH 目标非法", [{ ...ssh, target: "-unsafe" }], [], "请填写 SSH 主机别名、主机地址或 用户名@主机"],
      ["主机 ID 重复", [ssh, { ...ssh, name: "重复" }], [], "ID lab 已被使用"],
      ["助手夹带字段", [], [{ ...localProfile(before, "x"), command: "launcher.exe" }], "助手配置包含无效字段"],
      ["助手 ID 语法", [], [localProfile(before, "X1")], "ID 须以小写字母开头"],
      ["未知预设", [], [localProfile(before, "x", { preset: "nope" })], "当前运行位置不支持所选 Agent"],
      ["本机预设上远端", [wsl], [{ id: "x", name: "x", preset: "zcode", hostId: "dev", cwd: "/srv" }], "当前运行位置不支持所选 Agent"],
      ["引用缺失主机", [], [{ id: "x", name: "x", preset: "claude", hostId: "ghost", cwd: "/srv" }], "引用的主机不存在"],
      ["远端目录非绝对", [ssh], [{ id: "x", name: "x", preset: "claude", hostId: "lab", cwd: "srv" }], "请填写以 / 开头的绝对工作目录"],
      ["本机目录非绝对", [], [localProfile(before, "x", { cwd: "relative/path" })], RELATIVE_CWD_ERROR],
      ["模型 ID 非法", [], [localProfile(before, "x", { model: "bad model!" })], "请填写有效的模型 ID，或留空使用默认模型"],
      ["助手 ID 重复", [], [localProfile(before, "dup"), localProfile(before, "dup")], "ID dup 已被使用"],
      ...windowsCases,
    ]
    for (const [label, hosts, profiles, error] of cases) {
      const res = await f.save(hosts, profiles, before.revision)
      expect(res.statusCode, label).toBe(400)
      expect(res.json(), label).toMatchObject({ ok: false, error: expect.stringContaining(error) })
      expectNoLaunchDetails(res.body)
    }
    expect(fileText(f.workspaceFile)).toBe(diskBefore)
    expect((await f.read()).profiles).toEqual([])

    const audit = readAdminAudit(f.baseDir).filter((r) => r.action === "acp-workspace-update")
    expect(audit.filter((r) => !r.allowed)).toHaveLength(cases.length)
    expect(audit.every((r) => !r.allowed || r.scope.includes("助手"))).toBe(true)
    expectNoLaunchDetails(JSON.stringify(audit))
  })
})

describe("管理端工作区：文件损坏不被覆盖", () => {
  it("工作区文件损坏：状态如实呈现，保存被拒，修复后恢复", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [localProfile(view, "a-one")], view.revision)).statusCode).toBe(200)
    f.writeWorkspace([], [])
    const before = await f.read()
    const broken = "{broken"
    writeFileSync(f.workspaceFile, broken, "utf8")

    const invalid = await f.read()
    expect(invalid.status).toBe("invalid")
    expect(invalid.revision).toBe("invalid")
    expect(invalid.hosts).toEqual([])
    expect(invalid.profiles).toEqual([])
    expect(invalid.agentRegistryStatus).toBe("invalid")
    expect(invalid.agents).toEqual([])

    const res = await f.save([], [localProfile(before, "b-two")], invalid.revision)
    expect(res.json()).toMatchObject({ ok: false, error: BROKEN })
    expect(fileText(f.workspaceFile)).toBe(broken)

    // 机主手工修复后恢复可用。
    f.writeWorkspace([], [localProfile(before, "b-two")])
    const repaired = await f.read()
    expect(repaired.status).toBe("ready")
    expect(repaired.profiles.map((p) => p.id)).toEqual(["b-two"])
  })

  it("机主登记文件损坏：保存被拒且登记文件不变；权限策略损坏同样拒绝", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [localProfile(view, "a-one")], view.revision)).statusCode).toBe(200)
    const current = await f.read()

    writeFileSync(f.registryFile, "{broken", "utf8")
    const brokenView = await f.read()
    expect(brokenView.agentRegistryStatus).toBe("invalid")
    expect(brokenView.agents).toEqual([])
    expect((await f.save([], [localProfile(view, "b-two")], current.revision)).json()).toMatchObject({ ok: false, error: BROKEN })
    expect(fileText(f.registryFile)).toBe("{broken")

    // config.json 里的权限策略无效：先修复登记文件，让保存走到策略校验。
    f.ownerRegisters([])
    writeFileSync(f.loader.configPath(), JSON.stringify({ bot_display_name: "合成机器人", access_policy: { version: 9 } }), "utf8")
    const policyBroken = await f.save([], [localProfile(view, "b-two")], current.revision)
    expect(policyBroken.statusCode).toBe(400)
    expect(policyBroken.json()).toMatchObject({ ok: false, error: "请先修复无效的权限策略" })
    expect(JSON.parse(fileText(f.workspaceFile)).profiles.map((p: { id: string }) => p.id)).toEqual(["a-one"])
  })
})

describe("管理端工作区：受治理的角色变更", () => {
  it("被角色绑定的助手不能删除，先解绑再删除；全程留审计", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [localProfile(view, "reviewer"), localProfile(view, "writer")], view.revision)).statusCode).toBe(200)
    const bound = await f.read()

    // 绑定已登记的托管助手。
    const role: AccessRole = { ...newAccessRole("复核"), agentId: "reviewer", capabilities: { agent: true, behaviorPrompt: "" } }
    const policyView = await f.policyView()
    await f.savePolicy({ ...policyView.policy, roles: { ...policyView.policy.roles, reviewer: role }, people: { [FIRST]: "reviewer" } }, policyView.revision)

    // 删除仍被绑定的助手被拒；磁盘不变。
    const removed = await f.save([], [localProfile(view, "writer")], bound.revision)
    expect(removed.statusCode).toBe(400)
    expect(removed.json()).toMatchObject({ ok: false, error: "该助手 ID 仍被角色绑定，请先解除绑定并保存权限策略" })
    expect(JSON.parse(fileText(f.workspaceFile)).profiles.map((p: { id: string }) => p.id)).toEqual(["reviewer", "writer"])

    // 保留被绑定的助手、另存其他变更不受影响。
    expect((await f.save([], [localProfile(view, "reviewer"), localProfile(view, "writer"), localProfile(view, "audit")], bound.revision)).statusCode).toBe(200)

    // 解绑后再删除成功。
    const afterBind = await f.policyView()
    await f.savePolicy({ ...afterBind.policy, roles: { ...afterBind.policy.roles, reviewer: newAccessRole("复核") } }, afterBind.revision)
    const latest = await f.read()
    expect((await f.save([], [localProfile(view, "writer"), localProfile(view, "audit")], latest.revision)).statusCode).toBe(200)
    expect((await f.read()).profiles.map((p) => p.id)).toEqual(["writer", "audit"])

    const audit = readAdminAudit(f.baseDir).filter((r) => r.action === "acp-workspace-update")
    expect(audit.filter((r) => r.allowed)).toHaveLength(3)
    expect(audit.find((r) => !r.allowed)?.scope).toBe("保存失败 400")
  })

  it("机主登记消失后，仍被角色绑定的助手 ID 不能被同名托管预设静默接管", async () => {
    const f = await setup()
    f.ownerRegisters(["owner-tool"])
    const role: AccessRole = { ...newAccessRole("复核"), agentId: "owner-tool", capabilities: { agent: true, behaviorPrompt: "" } }
    const bound = await f.policyView()
    await f.savePolicy({ ...bound.policy, roles: { ...bound.policy.roles, reviewer: role }, people: { [FIRST]: "reviewer" } }, bound.revision)

    // 机主撤销登记：绑定仍在，此时用同名托管预设补位会被拒，工作区文件从未落盘。
    f.ownerRegisters([])
    const view = await f.read()
    expect(view.agents).toEqual([])
    const takeover = await f.save([], [localProfile(view, "owner-tool")], view.revision)
    expect(takeover.statusCode).toBe(400)
    expect(takeover.json()).toMatchObject({ ok: false, error: "该助手 ID 仍被角色绑定，请先解除绑定并保存权限策略" })
    expect(existsSync(f.workspaceFile)).toBe(false)

    // 先解除绑定，同名托管预设才能建立。
    const after = await f.policyView()
    await f.savePolicy({ ...after.policy, roles: { ...after.policy.roles, reviewer: newAccessRole("复核") } }, after.revision)
    const fresh = await f.read()
    expect((await f.save([], [localProfile(fresh, "owner-tool")], fresh.revision)).statusCode).toBe(200)
    expect((await f.read()).agents).toEqual([{ id: "owner-tool", name: "合成助手 owner-tool" }])
  })
})

describe("管理端工作区：逐助手下线", () => {
  it("GET 一律返回 offlineAgentIds（默认 []）；旧形状保存不往磁盘新增字段", async () => {
    const f = await setup()
    const first = await f.read()
    expect(first.offlineAgentIds).toEqual([])

    // 旧客户端形状（不带 offlineAgentIds）保存：磁盘不出现新字段，读回仍是空清单。
    expect((await f.save([], [localProfile(first, "a-one")], first.revision)).statusCode).toBe(200)
    const view = await f.read()
    expect(view.offlineAgentIds).toEqual([])
    expect(Object.keys(JSON.parse(fileText(f.workspaceFile)))).toEqual(["version", "hosts", "profiles"])
  })

  it("PUT 提交 offlineAgentIds：保存与读回一致，revision 等于文件内容哈希", async () => {
    const f = await setup()
    const first = await f.read()
    const profiles = [localProfile(first, "a"), localProfile(first, "b")]
    expect((await f.save([], profiles, first.revision)).statusCode).toBe(200)
    const view = await f.read()

    const res = await f.save([], profiles, view.revision, f.headers, { offlineAgentIds: ["a"] })
    expect(res.statusCode).toBe(200)
    const after = await f.read()
    expect(after.offlineAgentIds).toEqual(["a"])
    expect(JSON.parse(fileText(f.workspaceFile))).toMatchObject({ version: 1, offlineAgentIds: ["a"] })
    expect(after.revision).toBe(revisionOf(f.workspaceFile))
    expect((await f.save([], profiles, view.revision)).json()).toMatchObject({ ok: false, error: CHANGED })
  })

  it("旧请求缺失字段：保留已有下线状态不误上线；删除助手时清理其下线条目", async () => {
    const f = await setup()
    const first = await f.read()
    const profiles = [localProfile(first, "a"), localProfile(first, "b")]
    expect((await f.save([], profiles, first.revision)).statusCode).toBe(200)
    let view = await f.read()
    expect((await f.save([], profiles, view.revision, f.headers, { offlineAgentIds: ["a", "b"] })).statusCode).toBe(200)
    view = await f.read()
    expect(view.offlineAgentIds).toEqual(["a", "b"])

    // 旧客户端只改助手清单：下线状态原样保留，不会把助手误上线。
    expect((await f.save([], profiles, view.revision)).statusCode).toBe(200)
    expect((await f.read()).offlineAgentIds).toEqual(["a", "b"])

    // 旧客户端删除 a：a 的下线条目随之清理，b 仍下线。
    const afterDelete = await f.read()
    expect((await f.save([], [localProfile(first, "b")], afterDelete.revision)).statusCode).toBe(200)
    const cleaned = await f.read()
    expect(cleaned.offlineAgentIds).toEqual(["b"])
    expect(JSON.parse(fileText(f.workspaceFile)).offlineAgentIds).toEqual(["b"])

    // 新客户端显式提交空清单是明确的全员上线，不是「未携带」。
    expect((await f.save([], [localProfile(first, "b")], cleaned.revision, f.headers, { offlineAgentIds: [] })).statusCode).toBe(200)
    expect((await f.read()).offlineAgentIds).toEqual([])
  })

  it("下线清单校验：不存在、重复、非法格式与非数组整体拒绝，磁盘保持原样并留被拒审计", async () => {
    const f = await setup()
    const first = await f.read()
    expect((await f.save([], [localProfile(first, "a")], first.revision)).statusCode).toBe(200)
    f.ownerRegisters(["owner-tool"])
    const before = await f.read()
    const diskBefore = fileText(f.workspaceFile)

    const cases: Array<[string, unknown, string]> = [
      ["不存在的助手", ["ghost"], "下线助手 ghost 尚未登记"],
      ["重复 ID", ["a", "a"], "下线助手 ID a 重复"],
      ["非法格式", ["Bad-ID"], "下线助手 ID 须以小写字母开头"],
      ["非数组", "a", "下线助手清单格式错误"],
    ]
    for (const [label, offlineAgentIds, error] of cases) {
      const res = await f.save([], [localProfile(first, "a")], before.revision, f.headers, { offlineAgentIds })
      expect(res.statusCode, label).toBe(400)
      expect(res.json(), label).toMatchObject({ ok: false, error: expect.stringContaining(error) })
      expectNoLaunchDetails(res.body)
    }
    expect(fileText(f.workspaceFile)).toBe(diskBefore)

    const audit = readAdminAudit(f.baseDir).filter((r) => r.action === "acp-workspace-update" && !r.allowed)
    expect(audit.filter((r) => r.scope === "保存失败 400").length).toBeGreaterThanOrEqual(cases.length)
    expectNoLaunchDetails(JSON.stringify(audit))
  })

  it("机主登记助手可下线：登记文件不被改写，公开快照仍只有 ID 与名称", async () => {
    const f = await setup()
    const view = await f.read()
    f.ownerRegisters(["owner-tool"])
    const current = await f.read()
    const registryBefore = fileText(f.registryFile)

    expect((await f.save([], [], current.revision, f.headers, { offlineAgentIds: ["owner-tool"] })).statusCode).toBe(200)
    const after = await f.read()
    expect(after.offlineAgentIds).toEqual(["owner-tool"])
    expect(after.agents).toEqual([{ id: "owner-tool", name: "机主助手 owner-tool" }])
    expectNoLaunchDetails(JSON.stringify(after))
    expect(fileText(f.registryFile)).toBe(registryBefore)

    const audit = readAdminAudit(f.baseDir).filter((r) => r.action === "acp-workspace-update" && r.allowed)
    expect(audit.at(-1)?.scope).toContain("下线 1 个")
    expectNoLaunchDetails(JSON.stringify(audit))
  })

  it("机主暂时撤销私有登记不阻塞其他保存，恢复登记后仍下线", async () => {
    const f = await setup()
    f.ownerRegisters(["owner-tool", "other"])
    const first = await f.read()
    expect((await f.save([], [], first.revision, f.headers, { offlineAgentIds: ["owner-tool"] })).statusCode).toBe(200)

    f.ownerRegisters(["other"])
    const removed = await f.read()
    expect(removed.agents.map(agent => agent.id)).toEqual(["other"])
    const profiles = [localProfile(removed, "local-helper")]
    expect((await f.save([], profiles, removed.revision, f.headers, { offlineAgentIds: [...removed.offlineAgentIds, "ghost"] })).statusCode).toBe(400)
    expect((await f.save([], profiles, removed.revision, f.headers, { offlineAgentIds: removed.offlineAgentIds })).statusCode).toBe(200)
    const saved = await f.read()
    expect((await f.save([], profiles, saved.revision)).statusCode).toBe(200)

    f.ownerRegisters(["owner-tool", "other"])
    expect((await f.read()).offlineAgentIds).toEqual(["owner-tool"])
    expect(f.loader.acpRegistry.catalog().agents.get("owner-tool")?.offline).toBe(true)
    expect(f.loader.acpRegistry.catalog().agents.get("local-helper")?.offline).toBe(false)
  })

  it("连接测试在下线时仍可用于诊断：托管助手下线后照常握手", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [localProfile(view, "local-helper")], view.revision)).statusCode).toBe(200)
    const saved = await f.read()
    expect((await f.save([], [localProfile(view, "local-helper")], saved.revision, f.headers, { offlineAgentIds: ["local-helper"] })).statusCode).toBe(200)

    const fresh = await f.read()
    const res = await f.connect("local-helper", fresh.revision)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, models: [] })
    expectNoLaunchDetails(res.body)
    // 握手仍然只有 initialize 与 session/new。
    const lines = fileText(f.logFile("local-helper")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines.filter((entry) => typeof entry.method === "string").map((entry) => entry.method)).toEqual(["initialize", "session/new"])
  })
})

describe("管理端工作区：连接测试", () => {
  it("成功路径：真实握手只有 initialize 与 session/new，没有 session/prompt，环境不带宿主变量", async () => {
    const f = await setup()
    const view = await f.read()
    expect((await f.save([], [localProfile(view, "local-helper")], view.revision)).statusCode).toBe(200)
    const current = await f.read()

    const res = await f.connect("local-helper", current.revision)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, models: [] })
    expectNoLaunchDetails(res.body)

    // 假适配器的线路记录：握手两步，绝不发送 prompt；子进程环境只有离线计划给的变量。
    const lines = fileText(f.logFile("local-helper")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines.filter((entry) => typeof entry.method === "string").map((entry) => entry.method)).toEqual(["initialize", "session/new"])
    expect(fileText(f.logFile("local-helper"))).not.toContain("session/prompt")
    const ready = lines.find((entry) => entry.__event === "ready") as { env: Record<string, string> } | undefined
    // 子进程环境只来自离线启动计划（Windows 会强制补系统基础变量）：不带宿主的凭据类变量。
    expect(ready?.env).toHaveProperty("FAKE_ACP_LOG")
    expect(ready?.env).not.toHaveProperty("ACP_API_KEY")
    expect(ready?.env).not.toHaveProperty("SMBOT_ADMIN_PASSWORD")
  })

  it("下线助手可切换到已配置的模型进行诊断，不发送业务问题", async () => {
    const f = await setup()
    const view = await f.read()
    const profile = localProfile(view, "model-helper", { model: "demo/fast" })
    const saved = await f.save([], [profile], view.revision, f.headers, { offlineAgentIds: ["model-helper"] })
    expect(saved.statusCode).toBe(200)
    const res = await f.connect("model-helper", (await f.read()).revision)
    expect(res.json()).toEqual({ ok: true, models: ["demo/default", "demo/fast"] })
    const requests = fileText(f.logFile("model-helper")).trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.method)
    expect(requests.map(entry => entry.method)).toEqual(["initialize", "session/new", "session/set_model"])
    expect(requests[2].params.modelId).toBe("demo/fast")
  })

  it("错误呈现：SSH 传输失败、助手要求登录、未登记与非法输入、旧 revision、并发重复", async () => {
    const f = await setup()
    const view = await f.read()
    const hosts = [{ id: "lab", name: "实验室主机", kind: "ssh", target: "buildlab" }]
    const profiles = [
      localProfile(view, "slow-helper"),
      { id: "lab-helper", name: "远端助手", preset: "claude", hostId: "lab", cwd: "/srv/build" },
    ]
    expect((await f.save(hosts, profiles, view.revision)).statusCode).toBe(200)
    f.ownerRegisters(["owner-tool"])
    const current = await f.read()

    const ssh = await f.connect("lab-helper", current.revision)
    expect(ssh.statusCode).toBe(502)
    expect(ssh.json()).toMatchObject({ ok: false, error: "SSH 助手启动失败，请检查已知主机、非交互登录与远端适配器" })

    const auth = await f.connect("owner-tool", current.revision)
    expect(auth.statusCode).toBe(502)
    expect(auth.json()).toMatchObject({ ok: false, error: "请在助手所在的机器上先登录 Agent" })
    expectNoLaunchDetails(auth.body)

    expect((await f.connect("ghost", current.revision)).json()).toMatchObject({ ok: false, error: "助手尚未登记或登记已失效" })
    expect((await f.connect("Bad-ID", current.revision)).json()).toMatchObject({ ok: false, error: "请选择已登记的助手" })
    expect((await f.app.inject({ method: "POST", url: TEST_URL, headers: f.headers, payload: { agentId: "local-helper", revision: current.revision, extra: 1 } })).json())
      .toMatchObject({ ok: false, error: "请选择已登记的助手" })
    expect((await f.connect("slow-helper", "missing")).json()).toMatchObject({ ok: false, error: CHANGED })

    // 同一助手在途时不接受重复测试。
    const first = f.connect("slow-helper", current.revision)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const duplicate = await f.connect("slow-helper", current.revision)
    expect(duplicate.statusCode).toBe(429)
    expect(duplicate.json()).toMatchObject({ ok: false, error: "连接测试正在进行，请稍后重试" })
    expect((await first).statusCode).toBe(200)

    const audit = readAdminAudit(f.baseDir).filter((r) => r.action === "acp-test")
    expect(audit.some((r) => r.allowed)).toBe(true)
    expect(audit.filter((r) => !r.allowed).length).toBeGreaterThanOrEqual(5)
    expectNoLaunchDetails(JSON.stringify(audit))
    expect(JSON.stringify(audit)).not.toContain(TOKEN)
  })
})
