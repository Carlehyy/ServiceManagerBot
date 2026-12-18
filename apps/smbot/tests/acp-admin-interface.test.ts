/**
 * 管理接口对 v3 工作区（Windows Daemon 主机）ACP 绑定的验收（GET/PUT /api/admin/access-policy 与通用配置接口）。
 *
 * 请求全部经进程内注入完成：不监听端口，不连接网关或现网服务；运行目录、工作区文件、
 * 后台账号与审计都是临时目录里的合成数据。验收口径：
 * - 公开快照：管理接口只拿到工作区的 ID 与名称，以及工作区的状态；启动命令、参数、
 *   工作目录与环境变量不出现在任何响应里；
 * - 独立登记：工作区由机主维护，改动后下一次读取立即反映，策略内容与 revision 不受影响；
 * - 保存：新增或变更的绑定会对照工作区，未登记、重复、游客角色、未启用 Agent 或夹带启动参数一律整体拒绝，
 *   config.json 与工作区文件保持原样，并留下被拒的审计记录；既有绑定原样保存不依赖工作区；
 * - 黑名单优先：拉黑持有 ACP 角色的人员不需要工作区参与，保存后立即失去授权；
 * - 通用配置接口：既不回显工作区，也不能写入 access_policy 或任何未登记的键。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { accessRoleFor, newAccessRole, type AccessPolicy, type AccessRole } from "../src/acl/access-policy.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { ACP_WORKSPACE_FILE } from "../src/agent/acp/workspace.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { acpWorkspace, MEMBER_OWNER_ID } from "./fixtures/acp-workspace-fixtures.js"
import { resolvePorts } from "../src/config/ports.js"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const URL = "/api/admin/access-policy"
const CONFIG_URL = "/api/admin/config"
const TOKEN = "synthetic-management-token"
const FIRST = "a00001001"
const SECOND = "60001002"
const BIND_ERROR = "绑定 ACP 助手时必须启用 Agent，且游客角色不能绑定"

/** 只应出现在工作区文件里的合成内容：用来确认它们不会经由任何管理接口出现。 */
const PRIVATE = {
  command: "synthetic-launcher-marker-a1",
  arg: "synthetic-argument-marker-b2",
  cwd: "synthetic-workdir-marker-c3",
  envName: "ACP_API_KEY",
  envValue: "synthetic-env-secret-d4",
}

interface View {
  policy: AccessPolicy
  revision: string
  candidates: string[]
  agents: Array<{ id: string; name: string }>
  agentRegistryStatus: "ready" | "missing" | "invalid"
}

function boundRole(agentId: string, overrides: Partial<AccessRole> = {}): AccessRole {
  return {
    ...newAccessRole("复核"),
    agentId,
    capabilities: { agent: true, behaviorPrompt: "" },
    ...overrides,
  }
}

/** 一条带私有电脑名、远端目录和模型标记的 v3 合成助手（电脑只按 Daemon 主机登记）。 */
function registration(id: string, ownerId = 1) {
  return {
    id,
    ownerId,
    name: `合成 Agent ${id}`,
    hostName: `${PRIVATE.command}-host`,
    cwd: `C:\\${PRIVATE.cwd}`,
    model: PRIVATE.arg,
  }
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    rmSync(baseDir, { recursive: true, force: true })
  }
})

async function setup() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-admin-"))
  const apps: FastifyInstance[] = []
  fixtures.push({ baseDir, apps })
  const loader = new ConfigLoader(baseDir)
  loader.acpRegistry.isAdminOwner = ownerId => ownerId === 1
  mkdirSync(loader.configDir(), { recursive: true })
  // 通用配置接口按仓库的 config.schema.json 判定未知键：把它复制进临时目录，不引用仓库里的文件做写入。
  copyFileSync(path.join(REPO_ROOT, "eabot_config", "config.schema.json"), path.join(loader.configDir(), "config.schema.json"))
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: loader.configDir(), env })
  const headers = { cookie: `${SESSION_COOKIE}=${auth.createSession(1).token}` }
  const accessPolicy = () => loader.accessPolicy()
  const messenger = new Messenger(new OutboxTransport(), { accessPolicy, chunkGapMs: 0, chunkChars: 50 })
  const app = Fastify()
  apps.push(app)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), accessPolicy,
    hostDiagnostics: false,
    pushDispatch: (text, recipient, actor, recheck) => messenger.push(text, recipient, actor, "immediate", recheck),
  })

  let clock = 0
  /** 改写 v3 工作区：每次用不同的修改时间，下一次读取一定重新解析。 */
  const ownerRegisters = (ids: string[], ownerId = 1) => {
    clock += 1
    const file = path.join(loader.configDir(), ACP_WORKSPACE_FILE)
    writeFileSync(file, JSON.stringify(acpWorkspace(ids.map((id) => registration(id, ownerId)))), "utf8")
    const at = new Date(Date.UTC(2026, 0, 1) + clock * 1000)
    utimesSync(file, at, at)
  }
  const ownerBreaksRegistry = () => {
    clock += 1
    const file = path.join(loader.configDir(), ACP_WORKSPACE_FILE)
    writeFileSync(file, "{broken", "utf8")
    const at = new Date(Date.UTC(2026, 0, 1) + clock * 1000)
    utimesSync(file, at, at)
  }
  const workspaceFile = (): Buffer => readFileSync(path.join(loader.configDir(), ACP_WORKSPACE_FILE))
  const configText = (): string => readFileSync(loader.configPath(), "utf8")

  const read = async (auth: Record<string, string> = headers): Promise<View> => {
    const res = await app.inject({ method: "GET", url: URL, headers: auth })
    expect(res.statusCode).toBe(200)
    return res.json<View>()
  }
  const save = (policy: unknown, revision: string) => app.inject({ method: "PUT", url: URL, headers, payload: { policy, revision } })

  /** 两次保存得到「FIRST 与 SECOND 都持有 ACP 角色」的已保存策略。 */
  const assigned = async (): Promise<View> => {
    const view = await read()
    const first = await save({ ...view.policy, roles: { ...view.policy.roles, reviewer: boundRole("reviewer") }, people: { [FIRST]: "reviewer", [SECOND]: "reviewer" } }, view.revision)
    expect(first.statusCode).toBe(200)
    const next = await read()
    const second = await save({ ...next.policy, people: { [FIRST]: "reviewer", [SECOND]: "reviewer" } }, next.revision)
    expect(second.statusCode).toBe(200)
    return read()
  }

  return { app, baseDir, loader, headers, bearer: { authorization: `Bearer ${TOKEN}` }, ownerRegisters, ownerBreaksRegistry, workspaceFile, configText, read, save, assigned }
}

const privateValues = Object.values(PRIVATE)
function expectNoLaunchDetails(text: string): void {
  for (const value of privateValues) expect(text).not.toContain(value)
}

describe("管理接口：工作区的公开快照", () => {
  it("未登录拿不到快照", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    const res = await f.app.inject({ method: "GET", url: URL })
    expect(res.statusCode).toBe(401)
    expect(res.body).not.toContain("agents")
    expectNoLaunchDetails(res.body)
  })

  it("快照只含每个 Agent 的 ID 与名称，按 ID 排序；启动参数与环境变量不出现在响应里", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer", "faq-writer"])
    const view = await f.read()
    expect(view.agents).toEqual([
      { id: "faq-writer", name: "合成 Agent faq-writer" },
      { id: "reviewer", name: "合成 Agent reviewer" },
    ])
    expect(view.agentRegistryStatus).toBe("ready")
    expectNoLaunchDetails(JSON.stringify(view))

    // 令牌方式登录看到的也是同一份公开快照。
    const byToken = await f.read(f.bearer)
    expect(byToken.agents).toEqual(view.agents)
    expectNoLaunchDetails(JSON.stringify(byToken))
  })

  it("工作区不存在、可用、无法解析三种状态如实出现在快照里；无法解析时仍能读到策略", async () => {
    const f = await setup()
    expect(await f.read()).toMatchObject({ agents: [], agentRegistryStatus: "missing" })

    f.ownerRegisters(["reviewer"])
    const ready = await f.assigned()
    expect(ready.agentRegistryStatus).toBe("ready")
    expect(ready.policy.roles.reviewer?.agentId).toBe("reviewer")

    f.ownerBreaksRegistry()
    const broken = await f.read()
    expect(broken.agentRegistryStatus).toBe("invalid")
    expect(broken.agents).toEqual([])
    // 策略与已保存的绑定照常返回，管理员据此解除绑定。
    expect(broken.policy).toEqual(ready.policy)
    expect(broken.revision).toBe(ready.revision)
  })

  it("工作区与策略相互独立：机主改了工作区，下一次读取立即反映，策略内容与 revision 不变", async () => {
    const f = await setup()
    const empty = await f.read()
    f.ownerRegisters(["reviewer"])
    const registered = await f.read()
    expect(registered.agents.map((agent) => agent.id)).toEqual(["reviewer"])
    expect(registered.revision).toBe(empty.revision)
    expect(registered.policy).toEqual(empty.policy)

    const saved = await f.save(registered.policy, registered.revision)
    expect(saved.statusCode).toBe(200)
    const configured = await f.read()
    f.ownerRegisters(["reviewer", "writer"])
    const grown = await f.read()
    expect(grown.agents.map((agent) => agent.id)).toEqual(["reviewer", "writer"])
    expect(grown.revision).toBe(configured.revision)
    expect(grown.policy).toEqual(configured.policy)
  })
})

describe("管理接口：保存时对照工作区", () => {
  it("成员个人助手不出现在共享快照，也不能绑定共享角色", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"], MEMBER_OWNER_ID)
    const view = await f.read()
    expect(view.agents).toEqual([])
    expect(view.agentRegistryStatus).toBe("ready")
    const draft = { ...view.policy, roles: { ...view.policy.roles, reviewer: boundRole("reviewer") }, people: { [FIRST]: "reviewer" } }
    const res = await f.save(draft, view.revision)
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      ok: false,
      error: "角色 reviewer 不能绑定个人助手（仅管理员名下的助手可用于共享角色）",
    })
    expect(f.configText()).not.toContain("access_policy")
  })

  it("绑定已登记的 Agent：保存成功，读取与落盘都只含 ID，工作区文件不被改写", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    const registryBefore = f.workspaceFile()
    const view = await f.assigned()

    expect(view.policy.roles.reviewer?.agentId).toBe("reviewer")
    expect(view.policy.people).toEqual({ [FIRST]: "reviewer", [SECOND]: "reviewer" })
    expect(view.agents).toEqual([{ id: "reviewer", name: "合成 Agent reviewer" }])
    expect(accessRoleFor(view.policy, FIRST)?.role.agentId).toBe("reviewer")
    // 策略落盘的内容里没有任何启动参数；它们只在工作区文件里。
    const stored = JSON.parse(f.configText()) as { access_policy: { roles: Record<string, Record<string, unknown>> } }
    expect(Object.keys(stored.access_policy.roles.reviewer!).sort()).toEqual(["agentId", "capabilities", "name", "push"])
    expectNoLaunchDetails(f.configText())
    expect(f.workspaceFile().equals(registryBefore)).toBe(true)
  })

  it("未登记的 Agent 不能绑定；机主登记之后，同一份内容可以原样保存", async () => {
    const f = await setup()
    const view = await f.read()
    const draft = { ...view.policy, roles: { ...view.policy.roles, reviewer: boundRole("reviewer") }, people: { [FIRST]: "reviewer" } }
    const rejected = await f.save(draft, view.revision)
    expect(rejected.statusCode).toBe(400)
    expect(rejected.json()).toMatchObject({ ok: false, error: "角色 reviewer 绑定了未登记的 ACP Agent reviewer" })
    expect(f.configText()).not.toContain("access_policy")

    f.ownerRegisters(["reviewer"])
    const accepted = await f.save(draft, view.revision)
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json<View>().policy.roles.reviewer?.agentId).toBe("reviewer")
  })

  it("不合规的绑定一律整体拒绝：config.json 与工作区文件保持原样，并留下被拒的审计记录", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer", "writer"])
    const before = await f.assigned()
    const configBefore = f.configText()
    const registryBefore = f.workspaceFile()
    const bound = before.policy.roles.reviewer!
    const roles = (reviewer: AccessRole) => ({ ...before.policy.roles, reviewer })
    const withRole = (reviewer: AccessRole): AccessPolicy => ({ ...before.policy, roles: roles(reviewer) })
    const launches: Record<string, unknown> = { command: PRIVATE.command, args: [PRIVATE.arg], cwd: PRIVATE.cwd, env: { [PRIVATE.envName]: PRIVATE.envValue } }

    const cases: Array<[string, unknown, string]> = [
      ["未登记", withRole({ ...bound, agentId: "ghost" }), "角色 reviewer 绑定了未登记的 ACP Agent ghost"],
      ["ID 语法不符", withRole({ ...bound, agentId: "Reviewer" }), "角色 reviewer 配置或能力无效"],
      ["夹带启动参数", withRole({ ...bound, ...launches } as unknown as AccessRole), "角色 reviewer 配置或能力无效"],
      ["未启用 Agent", withRole({ ...bound, capabilities: { agent: false, behaviorPrompt: "" } }), `角色 reviewer ${BIND_ERROR}`],
      ["游客角色", { ...before.policy, roles: { ...before.policy.roles, guest: { ...before.policy.roles.guest!, agentId: "writer" } } }, `角色 guest ${BIND_ERROR}`],
      ["同一个 Agent 绑定两个角色", { ...before.policy, roles: { ...before.policy.roles, duty: boundRole("reviewer") } }, "ACP Agent reviewer 已由角色 reviewer 绑定，不能同时绑定角色 duty"],
    ]
    for (const [label, policy, error] of cases) {
      const res = await f.save(policy, before.revision)
      expect(res.statusCode, label).toBe(400)
      const body = res.json<{ ok: boolean; error: string; errors: string[] }>()
      expect(body.ok, label).toBe(false)
      expect(body.errors, label).toContain(error)
      expect(body.error, label).toBe(body.errors[0])
      // 拒绝原因只说角色与 Agent ID，不回显提交上来的启动参数。
      expectNoLaunchDetails(res.body)
    }

    // 工作区损坏时无法核对新绑定：改绑被拒；既有绑定原样保存不受影响（见下个用例）。
    f.ownerBreaksRegistry()
    const broken = await f.save(withRole({ ...bound, agentId: "writer" }), before.revision)
    expect(broken.statusCode).toBe(400)
    expect(broken.json()).toMatchObject({ errors: ["ACP 登记配置无效，无法校验角色 reviewer 的绑定"] })
    const unchanged = await f.save(before.policy, before.revision)
    expect(unchanged.statusCode).toBe(200)

    expect(f.configText()).toBe(configBefore)
    f.ownerRegisters(["reviewer", "writer"])
    expect(f.workspaceFile().equals(registryBefore)).toBe(true)
    const audit = readAdminAudit(f.baseDir).filter((record) => record.action === "access-policy-update" && !record.allowed)
    expect(audit).toHaveLength(cases.length + 1)
    expect(audit.every((record) => record.scope === "配置校验失败")).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(TOKEN)
  })

  it("工作区损坏时仍可解除绑定：只含默认后端角色的策略不依赖工作区", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    const before = await f.assigned()
    f.ownerBreaksRegistry()

    const unbound = { ...before.policy, roles: { ...before.policy.roles, reviewer: newAccessRole("复核") } }
    const res = await f.save(unbound, before.revision)
    expect(res.statusCode).toBe(200)
    const view = await f.read()
    expect(Object.hasOwn(view.policy.roles.reviewer!, "agentId")).toBe(false)
    expect(view.agentRegistryStatus).toBe("invalid")
  })
})

describe("管理接口：黑名单优先于 ACP 角色绑定", () => {
  it("拉黑持有 ACP 角色的人员：保存成功并立即失去授权，同角色的其他人员不受影响", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    const before = await f.assigned()
    // 候选名单是当前生效的人员，按字符串顺序排列。
    expect(before.candidates).toEqual([FIRST, SECOND].sort())

    const res = await f.save({ ...before.policy, blocked: [FIRST] }, before.revision)
    expect(res.statusCode).toBe(200)
    const after = res.json<View>()
    expect(after.policy.people).toEqual({ [SECOND]: "reviewer" })
    expect(after.policy.roles.reviewer?.agentId).toBe("reviewer")
    expect(after.candidates).toEqual([SECOND])
    expect(accessRoleFor(after.policy, FIRST)).toBeNull()
    expect(accessRoleFor(f.loader.accessPolicy(), FIRST)).toBeNull()
    expect(accessRoleFor(f.loader.accessPolicy(), SECOND)?.role.agentId).toBe("reviewer")
  })

  it("被拉黑的人员不能靠改指派回到 ACP 角色：指派会被忽略，拉黑保留", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    const before = await f.assigned()
    expect((await f.save({ ...before.policy, blocked: [FIRST] }, before.revision)).statusCode).toBe(200)
    const blocked = await f.read()

    const res = await f.save({ ...blocked.policy, people: { [FIRST]: "reviewer", [SECOND]: "reviewer" } }, blocked.revision)
    expect(res.statusCode).toBe(200)
    const after = res.json<View>()
    expect(after.policy.blocked).toEqual([FIRST])
    expect(after.policy.people).toEqual({ [SECOND]: "reviewer" })
    expect(accessRoleFor(after.policy, FIRST)).toBeNull()
  })
})

describe("管理接口：通用配置接口碰不到工作区", () => {
  it("GET /api/admin/config 不返回工作区内容，也不返回 access_policy", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    await f.assigned()
    const res = await f.app.inject({ method: "GET", url: CONFIG_URL, headers: f.headers })
    expect(res.statusCode).toBe(200)
    const body = res.json<{ values: Record<string, unknown> }>()
    expect(Object.keys(body.values)).not.toContain("access_policy")
    expect(JSON.stringify(body.values)).not.toContain("agentId")
    expectNoLaunchDetails(res.body)
  })

  it("PUT /api/admin/config 不能写入 access_policy，也没有任何键能写入登记或启动参数", async () => {
    const f = await setup()
    f.ownerRegisters(["reviewer"])
    const registryBefore = f.workspaceFile()
    const configBefore = f.configText()
    const put = (values: Record<string, unknown>) => f.app.inject({ method: "PUT", url: CONFIG_URL, headers: f.bearer, payload: { values } })

    const policy = await put({ access_policy: { version: 1, people: {}, blocked: [], roles: {}, adminBindings: {} } })
    expect(policy.statusCode).toBe(400)
    expect(policy.json().rejected).toEqual(["access_policy"])

    // 任何未在 schema 登记的键都会被当成未知配置项：启动参数在 config.json 里没有可写入的位置。
    for (const key of ["acp_agents", "acp_agents_json", "acpAgentRegistry", "reviewer_command", "reviewer_env"]) {
      const res = await put({ [key]: { command: "C:\\launcher\\reviewer.exe", env: { ACP_API_KEY: "synthetic" } } })
      expect(res.statusCode, key).toBe(400)
      expect(res.json().error, key).toBe("未知配置项")
      expect(res.json().unknown, key).toEqual([key])
    }

    expect(f.configText()).toBe(configBefore)
    expect(f.workspaceFile().equals(registryBefore)).toBe(true)
  })
})
