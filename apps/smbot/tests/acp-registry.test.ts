/**
 * ACP 登记表（现行口径）：唯一来源是 v2 工作区；旧机主登记文件运行时不再读取。
 * 启动计划统一经 SSH 身份材料解析；共享能力按归属判定且缺省 fail-closed。
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { planLaunch, validateLaunchContext } from "../src/agent/acp/launch.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "../src/agent/acp/registry.js"
import { sshIdentityPaths } from "../src/agent/acp/ssh-identity.js"
import { ACP_WORKSPACE_FILE, serializeWorkspace } from "../src/agent/acp/workspace.js"

const HOST = { id: "dev", ownerId: 1, name: "开发机", kind: "ssh" as const, os: "linux" as const, target: "dev@example", port: 2222 }
const PROFILE = { id: "helper", ownerId: 1, name: "助手", preset: "deepseek", hostId: "dev", cwd: "/home/dev/work", model: "deepseek-chat" }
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
  if (init !== null) write({ version: 2, hosts: init.hosts ?? [HOST], profiles: init.profiles ?? [PROFILE], ...(init.offlineAgentIds ? { offlineAgentIds: init.offlineAgentIds } : {}) })
  return { configDir, write }
}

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

  it("目录里只有 v2 工作区时就能就绪，条目带归属、主机与下线状态", () => {
    const registry = new AcpRegistry(fixture().configDir)
    const { status, agents } = registry.catalog()
    expect(status).toBe("ready")
    expect(agents.get("helper")).toMatchObject({ id: "helper", name: "助手", ownerId: 1, offline: false, profile: PROFILE, host: HOST })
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

  it("旧版本或损坏的工作区按 invalid 处理，不提供任何可启动的助手", () => {
    const { configDir, write } = fixture()
    write(JSON.stringify({ version: 1, hosts: [HOST], profiles: [PROFILE] }))
    const stale = new AcpRegistry(configDir).catalog()
    expect(stale.status).toBe("invalid")
    expect(stale.agents.size).toBe(0)
    write("{ broken")
    expect(new AcpRegistry(configDir).catalog().status).toBe("invalid")
  })
})

describe("启动计划", () => {
  it("把按主机解析出的 SSH 身份材料作为第三参交给启动规划", () => {
    const { configDir } = fixture()
    const plan = vi.fn(() => ({ command: "planned" }) as never)
    const registry = new AcpRegistry(configDir, plan)
    const agent = registry.catalog().agents.get("helper")!
    expect(registry.launchOptions(agent)).toEqual({ command: "planned" })
    expect(plan).toHaveBeenCalledTimes(1)
    const [profile, host, identity] = plan.mock.calls[0]! as unknown as [unknown, unknown, { identityFile: string; knownHostsFile: string }]
    expect(profile).toEqual(PROFILE)
    expect(host).toEqual(HOST)
    expect(identity).toEqual(sshIdentityPaths(configDir, HOST))
    expect(path.dirname(identity.identityFile)).toContain(path.join("acp-ssh", "1", "dev"))
    expect(validateLaunchContext(identity)).toBe(true)
  })

  it("默认规划即真实 planLaunch，身份材料与共享模块解析结果一致", () => {
    const { configDir } = fixture()
    const registry = new AcpRegistry(configDir)
    const launch = registry.launchOptions(registry.catalog().agents.get("helper")!)
    const identity = sshIdentityPaths(configDir, HOST)
    // 与直接调用真实规划的结果逐字段相同（本机没有 OpenSSH 时两边同为 null）。
    expect(launch).toEqual(planLaunch(PROFILE, HOST, identity))
    if (launch === null) return
    expect(path.basename(launch.command).toLowerCase()).toBe("ssh.exe")
    // 启动层把 known-hosts 路径统一成正斜杠并加引号后交给 ssh；这里只核对它确实来自共享材料模块。
    const normalized = identity.knownHostsFile.split(path.sep).join("/")
    const expected = process.platform === "win32" ? `UserKnownHostsFile="${normalized}"` : `UserKnownHostsFile=${normalized}`
    expect(launch.args).toContain(expected)
    expect(launch.args).toContain(identity.identityFile)
    expect(launch.args.at(-2)).toBe("dev@example")
    expect(launch.args.at(-1)).toContain("dsh-acp")
    expect(launch.sessionCwd).toBe("/home/dev/work")
    expect(launch.model).toBe("deepseek-chat")
    expect(Object.values(launch.env).some((value) => value.includes("deepseek-chat"))).toBe(false)
  })

  it("主机归属无效时无法启动（fail-closed）", () => {
    const registry = new AcpRegistry(fixture().configDir, planLaunch)
    const agent = registry.catalog().agents.get("helper")!
    expect(registry.launchOptions({ ...agent, host: { ...agent.host, ownerId: undefined as never } })).toBeNull()
  })
})

describe("代次与共享能力", () => {
  it("配置未变时代次稳定；改配置、上下线、改回原样都会换代", () => {
    const { configDir, write } = fixture()
    const registry = new AcpRegistry(configDir)
    const fingerprint = () => registry.catalog().agents.get("helper")!.fingerprint
    const first = fingerprint()
    expect(fingerprint()).toBe(first)
    write({ version: 2, hosts: [HOST], profiles: [{ ...PROFILE, name: "改名" }] })
    const renamed = fingerprint()
    expect(renamed).not.toBe(first)
    write({ version: 2, hosts: [HOST], profiles: [PROFILE], offlineAgentIds: ["helper"] })
    const offline = fingerprint()
    expect(offline).not.toBe(renamed)
    expect(registry.catalog().agents.get("helper")!.offline).toBe(true)
    write({ version: 2, hosts: [HOST], profiles: [PROFILE] })
    expect(fingerprint()).not.toBe(first)
    expect(fingerprint()).not.toBe(offline)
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
