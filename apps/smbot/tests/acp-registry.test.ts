/**
 * ACP 登记表（现行口径）：唯一来源是 v3 工作区；旧机主登记文件运行时不再读取。
 * 打开连接统一走 opener 或 Daemon 通道（planSession 产出的 sessionCwd/model）；共享能力按归属判定且缺省 fail-closed。
 * 全部使用临时目录与合成数据，不启动任何进程、不连接任何主机。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { planSession, type AcpHost, type AcpProfile } from "../src/agent/acp/launch.js"
import { ACP_REGISTRY_FILE, AcpRegistry, type AcpDaemonChannel, type ManagedAgent } from "../src/agent/acp/registry.js"
import type { AcpConnection, AcpSessionOptions } from "../src/agent/acp/stdio.js"
import { ACP_WORKSPACE_FILE, serializeWorkspace } from "../src/agent/acp/workspace.js"

const HOST: AcpHost = { id: "dev", ownerId: 1, name: "开发电脑", kind: "daemon", os: "windows" }
const PROFILE: AcpProfile = { id: "helper", ownerId: 1, name: "助手", preset: "deepseek", hostId: "dev", cwd: String.raw`C:\work`, model: "deepseek-chat" }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** init 为 null 时不写工作区（模拟全新目录）。 */
function fixture(init: { hosts?: unknown[]; profiles?: unknown[]; offlineAgentIds?: string[] } | null = {}) {
  const configDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-registry-"))
  dirs.push(configDir)
  let clock = 0
  const write = (data: unknown) => {
    const file = path.join(configDir, ACP_WORKSPACE_FILE)
    writeFileSync(file, typeof data === "string" ? data : serializeWorkspace(data as never), "utf8")
    const at = new Date(Date.UTC(2026, 0, 1) + ++clock * 1000)
    utimesSync(file, at, at)
  }
  if (init !== null) write({ version: 3, hosts: init.hosts ?? [HOST], profiles: init.profiles ?? [PROFILE], ...(init.offlineAgentIds ? { offlineAgentIds: init.offlineAgentIds } : {}) })
  return { configDir, write }
}

/** 占位连接：opener 只负责“打开”，这里不需要真实进程。 */
const connection = (tag: string): AcpConnection => ({ tag }) as unknown as AcpConnection

describe("登记表来源", () => {
  it("兼容旧接线的文件路径：只取所在目录作为配置目录；工作区缺失时为 missing", () => {
    const { configDir } = fixture(null)
    const byFile = new AcpRegistry(path.join(configDir, ACP_REGISTRY_FILE))
    expect(byFile.configDir).toBe(path.resolve(configDir))
    expect(byFile.workspace.file).toBe(path.join(configDir, ACP_WORKSPACE_FILE))
    expect(byFile.catalog()).toMatchObject({ status: "missing" })
    expect(byFile.catalog().agents.size).toBe(0)
    expect(new AcpRegistry(configDir).configDir).toBe(path.resolve(configDir))
  })

  it("目录里只有 v3 工作区时就能就绪，条目带归属、主机、下线状态与配对代次", () => {
    const registry = new AcpRegistry(fixture().configDir)
    const { status, agents } = registry.catalog()
    expect(status).toBe("ready")
    expect(agents.get("helper")).toMatchObject({
      id: "helper", name: "助手", ownerId: 1, offline: false, nodeGeneration: 0, profile: PROFILE, host: HOST,
    })
    expect(registry.catalog()).toBe(registry.catalog())
  })

  it("旧机主登记文件即使存在也不读取：不并入目录，也不影响状态", () => {
    const { configDir } = fixture()
    writeFileSync(path.join(configDir, ACP_REGISTRY_FILE), JSON.stringify({
      version: 1,
      agents: [
        { id: "owner-tool", name: "机主工具", command: "cmd.exe", args: ["/c", "whoami"], cwd: tmpdir(), env: {} },
        { id: "helper", name: "同名机主登记", command: "cmd.exe", args: [], cwd: tmpdir(), env: {} },
      ],
    }), "utf8")
    const { status, agents } = new AcpRegistry(configDir).catalog()
    expect(status).toBe("ready")
    expect([...agents.keys()]).toEqual(["helper"])
    expect(agents.get("helper")!.name).toBe("助手")
  })

  it("旧版本（v1/v2）或损坏的工作区按 invalid 处理，不提供任何可启动的助手", () => {
    const { configDir, write } = fixture()
    write(JSON.stringify({ version: 2, hosts: [HOST], profiles: [PROFILE] }))
    const stale = new AcpRegistry(configDir).catalog()
    expect(stale.status).toBe("invalid")
    expect(stale.agents.size).toBe(0)
    write(JSON.stringify({ version: 1, hosts: [HOST], profiles: [PROFILE] }))
    expect(new AcpRegistry(configDir).catalog().status).toBe("invalid")
    write("{ broken")
    expect(new AcpRegistry(configDir).catalog().status).toBe("invalid")
  })

  it("助手引用的主机不存在时整份工作区无效（fail-closed，不留下半份登记表）", () => {
    const { configDir } = fixture({ hosts: [], profiles: [PROFILE] })
    const { status, agents } = new AcpRegistry(configDir).catalog()
    expect(status).toBe("invalid")
    expect(agents.size).toBe(0)
  })
})

describe("打开连接", () => {
  it("注入 opener 时把托管助手整体交给它，返回值原样作为连接", () => {
    const { configDir } = fixture()
    const opened = connection("planned")
    const opener = vi.fn((_agent: ManagedAgent) => opened)
    const registry = new AcpRegistry(configDir, opener)
    const agent = registry.catalog().agents.get("helper")!
    expect(registry.open(agent)).toBe(opened)
    expect(opener).toHaveBeenCalledTimes(1)
    const [passed] = opener.mock.calls[0]!
    expect(passed).toBe(agent)
    expect(passed.profile).toEqual(PROFILE)
    expect(passed.host).toEqual(HOST)
    expect(passed.ownerId).toBe(1)
    expect(passed.offline).toBe(false)
  })

  it("opener 返回 null 时 open() 返回 null，由调用方按 acp_spawn_failed 报告", () => {
    const { configDir } = fixture()
    const registry = new AcpRegistry(configDir, () => null)
    expect(registry.open(registry.catalog().agents.get("helper")!)).toBeNull()
  })

  it("没有 opener 也没有 Daemon 通道时返回 null（运行时没有本机启动入口）", () => {
    const { configDir } = fixture()
    const registry = new AcpRegistry(configDir)
    expect(registry.daemon).toBeNull()
    expect(registry.open(registry.catalog().agents.get("helper")!)).toBeNull()
  })

  it("有 Daemon 通道时用 planSession 的 sessionCwd 与 model 打开", () => {
    const { configDir } = fixture()
    const opened = connection("daemon")
    const open = vi.fn((_agent: ManagedAgent, _options: AcpSessionOptions) => opened)
    const channel: AcpDaemonChannel = { open, generation: () => 0, version: () => 0 }
    const registry = new AcpRegistry(configDir)
    registry.daemon = channel
    const agent = registry.catalog().agents.get("helper")!
    expect(registry.open(agent)).toBe(opened)
    expect(open).toHaveBeenCalledTimes(1)
    const [passedAgent, options] = open.mock.calls[0]!
    expect(passedAgent).toBe(agent)
    expect(options).toEqual(planSession(PROFILE, HOST))
    expect(options).toEqual({ sessionCwd: String.raw`C:\work`, model: "deepseek-chat" })
  })

  it("主机归属无效或规划不通过时不再调用 Daemon 通道（fail-closed）", () => {
    const { configDir } = fixture()
    const open = vi.fn((): AcpConnection | null => connection("daemon"))
    const registry = new AcpRegistry(configDir)
    registry.daemon = { open, generation: () => 0, version: () => 0 }
    const agent = registry.catalog().agents.get("helper")!
    expect(registry.open({ ...agent, host: { ...agent.host, ownerId: undefined as never } })).toBeNull()
    expect(registry.open({ ...agent, profile: { ...agent.profile, cwd: "/srv/work" } })).toBeNull()
    expect(registry.open({ ...agent, profile: { ...agent.profile, preset: "claude" } })).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })
})

describe("Daemon 通道的代次与版本", () => {
  it("节点配对代次进入条目与指纹；重新配对会让指纹变化", () => {
    const { configDir } = fixture()
    let generation = 0
    let version = 1
    const registry = new AcpRegistry(configDir)
    registry.daemon = { open: () => null, generation: () => generation, version: () => version }
    const first = registry.catalog().agents.get("helper")!
    expect(first.nodeGeneration).toBe(0)
    generation = 4
    version += 1
    const paired = registry.catalog().agents.get("helper")!
    expect(paired.nodeGeneration).toBe(4)
    expect(paired.fingerprint).not.toBe(first.fingerprint)
  })

  it("节点登记版本变化让缓存失效；没有变化时复用同一份结果", () => {
    const { configDir } = fixture()
    let version = 1
    const registry = new AcpRegistry(configDir)
    registry.daemon = { open: () => null, generation: () => 0, version: () => version }
    const first = registry.catalog()
    expect(registry.catalog()).toBe(first)
    version = 2
    const next = registry.catalog()
    expect(next).not.toBe(first)
    expect(next.status).toBe("ready")
  })
})

describe("代次与共享能力", () => {
  it("配置未变时代次稳定；改配置、上下线、改回原样都会换代", () => {
    const { configDir, write } = fixture()
    const registry = new AcpRegistry(configDir)
    const fingerprint = () => registry.catalog().agents.get("helper")!.fingerprint
    const first = fingerprint()
    expect(fingerprint()).toBe(first)
    write({ version: 3, hosts: [HOST], profiles: [{ ...PROFILE, name: "改名" }] })
    const renamed = fingerprint()
    expect(renamed).not.toBe(first)
    write({ version: 3, hosts: [HOST], profiles: [PROFILE], offlineAgentIds: ["helper"] })
    const offline = fingerprint()
    expect(offline).not.toBe(renamed)
    expect(registry.catalog().agents.get("helper")!.offline).toBe(true)
    write({ version: 3, hosts: [HOST], profiles: [PROFILE] })
    expect(fingerprint()).not.toBe(first)
    expect(fingerprint()).not.toBe(offline)
  })

  it("只修改新会话的默认思考深度不打断运行中的任务", () => {
    const { configDir, write } = fixture()
    const registry = new AcpRegistry(configDir)
    const first = registry.catalog().agents.get("helper")!
    write({ version: 3, hosts: [HOST], profiles: [{ ...PROFILE, thought: "high" }] })
    const next = registry.catalog().agents.get("helper")!
    expect(next.profile.thought).toBe("high")
    expect(next.fingerprint).toBe(first.fingerprint)
  })

  it("修改电脑显示名称和默认标记不换代", () => {
    const { configDir, write } = fixture()
    const registry = new AcpRegistry(configDir)
    const first = registry.catalog().agents.get("helper")!.fingerprint
    write({ version: 3, hosts: [{ ...HOST, name: "调整电脑名称" }], profiles: [PROFILE] })
    expect(registry.catalog().agents.get("helper")!.host.name).toBe("调整电脑名称")
    expect(registry.catalog().agents.get("helper")!.fingerprint).toBe(first)
    write({ version: 3, hosts: [{ ...HOST, name: "调整电脑名称", default: true }], profiles: [PROFILE] })
    expect(registry.catalog().agents.get("helper")!.host.default).toBe(true)
    expect(registry.catalog().agents.get("helper")!.fingerprint).toBe(first)
  })

  it("只切换列表共享标记不换代：共享开关不改变运行配置或现有会话", () => {
    const { configDir, write } = fixture()
    const registry = new AcpRegistry(configDir)
    const first = registry.catalog().agents.get("helper")!.fingerprint
    write({ version: 3, hosts: [HOST], profiles: [{ ...PROFILE, shared: true }] })
    const shared = registry.catalog().agents.get("helper")!
    expect(shared.profile.shared).toBe(true)
    expect(shared.fingerprint).toBe(first)
    write({ version: 3, hosts: [HOST], profiles: [PROFILE] })
    expect(registry.catalog().agents.get("helper")!.fingerprint).toBe(first)
  })

  it("shareable 缺省恒为 false；接上归属判定后只有管理员名下的助手可共享", () => {
    const { configDir } = fixture({
      hosts: [HOST, { ...HOST, id: "dev2", ownerId: 2 }, { ...HOST, id: "dev3", ownerId: 3 }],
      profiles: [PROFILE, { ...PROFILE, id: "mine", ownerId: 2, hostId: "dev2", name: "成员助手" }, { ...PROFILE, id: "theirs", ownerId: 3, hostId: "dev3", name: "他人助手" }],
    })
    const registry = new AcpRegistry(configDir)
    expect(registry.shareable("helper")).toBe(false)
    expect(registry.shareable("missing")).toBe(false)
    registry.isAdminOwner = (ownerId) => ownerId === 1
    expect(registry.shareable("helper")).toBe(true)
    expect(registry.shareable("mine")).toBe(false)
    expect(registry.shareable("theirs")).toBe(false)
    expect(registry.publicSnapshot()).toEqual({ agents: [{ id: "helper", name: "助手" }], agentRegistryStatus: "ready" })
    registry.isAdminOwner = (ownerId) => ownerId === 2 || ownerId === 3
    expect(registry.publicSnapshot().agents).toEqual([{ id: "mine", name: "成员助手" }, { id: "theirs", name: "他人助手" }])
  })

  it("归属判定抛错或返回非布尔真值时一律按不可共享处理", () => {
    const registry = new AcpRegistry(fixture().configDir)
    registry.isAdminOwner = () => { throw new Error("账号存储不可读") }
    expect(registry.shareable("helper")).toBe(false)
    registry.isAdminOwner = (() => "yes") as never
    expect(registry.shareable("helper")).toBe(false)
    expect(registry.publicSnapshot()).toEqual({ agents: [], agentRegistryStatus: "ready" })
  })
})

describe("登记表目录", () => {
  it("配置目录不存在时工作区为 missing（不创建任何文件）", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "smbot-acp-registry-"))
    dirs.push(parent)
    const missing = path.join(parent, "absent")
    const registry = new AcpRegistry(missing)
    expect(registry.configDir).toBe(path.resolve(missing))
    expect(registry.catalog()).toMatchObject({ status: "missing" })
    expect(registry.workspace.read()).toMatchObject({ status: "missing", profiles: [] })
  })
})

it("启动预热后接入版本仍为零的 Daemon 时重读已有配对代次", () => {
  const registry = new AcpRegistry(fixture().configDir)
  expect(registry.catalog().agents.get("helper")?.nodeGeneration).toBe(0)
  registry.daemon = { open: () => null, generation: () => 3, version: () => 0 }
  expect(registry.catalog().agents.get("helper")?.nodeGeneration).toBe(3)
})
