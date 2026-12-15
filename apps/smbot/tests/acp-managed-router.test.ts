/**
 * AcpAgentRouter × AcpRegistry 托管助手（eabot_config/acp-workspace.json）集成测试。
 *
 * 与 acp-router.test.ts（机主登记文件 acp-agents.json 的本地直启）互补，这里只覆盖托管侧的行为；
 * 撤权口径、排队、冷启动等通用路由行为不重复。全部使用临时目录与合成数据：不连接真实
 * ssh / WSL / Agent，不联网，不读真实凭据或本机 OpenSSH 配置。
 *
 * 测试通过 AcpRegistry(file, plan) 注入启动规划：先跑真实 planLaunch（读到的是临时主目录、
 * 临时 PATH/SystemRoot 与两个探针密钥构成的环境），只把可执行文件换成 node +
 * tests/fixtures/acp-managed.mjs 的合成 agent。因此夹具进程看到的 argv / cwd / env 就是真实规划的
 * 传输参数，本文件据此验证：
 * - 只有 acp-workspace.json（机主登记文件缺失）时 catalog 也能就绪；公开快照只暴露 ID 与名称；
 * - ssh / wsl / 本机三个位置的传输参数、白名单 env、sessionCwd 与 model 原样生效：
 *   远端位置的本机进程 cwd 是主目录，远端会话目录只经 session/new 传递，两者不混；
 * - 模型经协议层选择：新版 configOptions（含分组）走 session/set_config_option，旧版 models 走
 *   session/set_model；未指定或等于当前值时不重发；清单外模型按 acp_model_unavailable 失败且不提交 prompt；
 *   agent 确认的当前模型与请求不符按 acp_protocol_error 失败且不提交 prompt；
 * - 同角色两个用户、同一用户两个话题各自新会话，切回续用；改主机 A→B→A 每次都换代（catalog 可观测），
 *   旧A会话不能复用、其他助手指纹不受影响；执行中撤权时结果中止、不交付；
 * - 逐助手下线：公开快照仍含全部助手，路由与在途复核一律拒绝（acp_agent_offline）且不启动进程，
 *   已有会话作废；下线再上线换代（新进程新会话），其他助手不受影响。
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { emptyAccessPolicy, validateAccessPolicy, type AccessPolicy, type AccessRole } from "../src/acl/access-policy.js"
import { AcpAgentRouter } from "../src/agent/acp/router.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "../src/agent/acp/registry.js"
import { planLaunch, remoteExecScript, sshCommandArgs, wslCommandArgs } from "../src/agent/acp/launch.js"
import { ConcurrencyGate } from "../src/agent/gate.js"
import type { AgentResult } from "../src/agent/result.js"
import { AgentSessionStore } from "../src/agent/session-store.js"
import { parseSessionKey } from "../src/session/router.js"
import { readAcpSessionMetadata } from "../src/session/sqlite.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/acp-managed.mjs", import.meta.url))
const IS_WINDOWS = process.platform === "win32"

/** 合成身份（仅测试用，不是任何真实名单）。P1/P4 同角色（reviewer→pssh），P2→pwsl，P3→plocal。 */
const P1 = "a00000001"
const P2 = "b00000002"
const P3 = "c00000003"
const P4 = "d00000004"
const DM1 = `dm_${P1}`
const DM2 = `dm_${P2}`
const DM3 = `dm_${P3}`
const DM4 = `dm_${P4}`
const slot = (scene: string, scope: string, topic = "main"): string => `${scene}|${scope}|public|${topic}`
const CHAT1 = slot("chat", DM1)
const CHAT2 = slot("chat", DM2)
const CHAT3 = slot("chat", DM3)
const CHAT4 = slot("chat", DM4)
const TOPIC1 = slot("chat", DM1, "t1")

const BEHAVIOR = "回答保持简洁，不扩展话题。"
const NO_PUSH: AccessRole["push"] = { scope: "reply_only", recipients: [], immediate: false }
function boundRole(agentId: string, behaviorPrompt = BEHAVIOR): AccessRole {
  return { name: "复核", agentId, push: NO_PUSH, capabilities: { agent: true, behaviorPrompt } }
}

/** 一份完整、自洽的合成策略：每次保存换新的 generation（与后台保存一致）。 */
function rawPolicy(o: { blocked?: string[] } = {}): Record<string, unknown> {
  const base = emptyAccessPolicy()
  return {
    version: 1,
    people: { [P1]: "reviewer", [P2]: "writer", [P3]: "editor", [P4]: "reviewer" },
    blocked: o.blocked ?? [],
    roles: { ...base.roles, reviewer: boundRole("pssh"), writer: boundRole("pwsl", ""), editor: boundRole("plocal", "") },
    adminBindings: {},
  }
}

class PolicyState {
  current: AccessPolicy | null = null
  private saves = 0
  readonly get = (): AccessPolicy | null => this.current
  save(raw: unknown): AccessPolicy {
    const { policy, errors } = validateAccessPolicy(raw)
    if (!policy) throw new Error(`合成策略未通过校验：${errors.join("；")}`)
    this.saves += 1
    this.current = { ...policy, generation: `g${this.saves}` }
    return this.current
  }
}

/** 合成的主机与助手（acp-workspace.json 的内容）：三个位置各一个，远端目录是 POSIX 绝对路径。 */
const SSH_HOST = { id: "hweb", name: "构建机", kind: "ssh", target: "build@web.example.com", port: 2222 }
const WSL_HOST = { id: "hwsl", name: "本机发行版", kind: "wsl", target: "Ubuntu-22.04" }
const hosts = (): unknown[] => [SSH_HOST, WSL_HOST]
function baseProfiles(workDir: string): Array<Record<string, unknown>> {
  return [
    { id: "pssh", name: "SSH 助手", preset: "claude", hostId: "hweb", cwd: "/srv/build", model: "m-b" },
    { id: "pwsl", name: "WSL 助手", preset: "opencode", hostId: "hwsl", cwd: "/home/dev/work", model: "m-a" },
    { id: "plocal", name: "本机助手", preset: "deepseek", cwd: workDir },
  ]
}
const withProfile = (workDir: string, id: string, patch: Record<string, unknown>): Array<Record<string, unknown>> =>
  baseProfiles(workDir).map((profile) => (profile.id === id ? { ...profile, ...patch } : profile))

/** 真实 planLaunch 读取时被临时替换进 process.env 的探针密钥：断言它们不进任何启动环境。 */
const PROBES = { ANTHROPIC_API_KEY: "synthetic-anthropic-key-1f", SMBOT_MANAGED_SECRET: "synthetic-managed-secret-9a" }

interface LaunchRecord {
  profileId: string
  command: string
  args: string[]
  cwd: string
  sessionCwd: string
  model: string
  envKeys: string[]
}

interface World {
  dir: string
  workspaceFile: string
  registry: AcpRegistry
  dbFile: string
  home: string
  workDir: string
  binDir: string
  systemRoot: string
  control: string
  logs: Record<string, string>
  modes: Record<string, string>
  launches: LaunchRecord[]
  policy: PolicyState
  gate: ConcurrencyGate
  routers: AcpAgentRouter[]
  stores: AgentSessionStore[]
  wsClock: number
}

const worlds: World[] = []

/**
 * 注入的启动规划：以真实 planLaunch 的产物为基础（传输参数、白名单 env、sessionCwd、model 原样保留），
 * 只把可执行文件换成 node + 合成夹具，并附带夹具所需的观测变量。planLaunch 只在调用期间读到
 * 临时主目录、临时 PATH/SystemRoot 和探针密钥构成的环境，调用结束即恢复；解析出的传输程序
 * （临时 SystemRoot 下的 ssh.exe / wsl.exe）记录在 launches 里供断言。唯一例外是传给子进程的
 * SystemRoot 恢复为真实值：node 子进程初始化会用到真实的系统目录，假的值会让它启动即崩溃。
 */
function planFor(w: World): typeof planLaunch {
  const realSystemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
  return (profile, host) => {
    const overrides: Record<string, string> = { SystemRoot: w.systemRoot, PATH: w.binDir, USERPROFILE: w.home, HOME: w.home, ...PROBES }
    const saved: Record<string, string | undefined> = {}
    for (const key of Object.keys(overrides)) {
      saved[key] = process.env[key]
      process.env[key] = overrides[key]!
    }
    try {
      const real = planLaunch(profile, host)
      if (real === null) return null
      w.launches.push({
        profileId: profile.id,
        command: real.command,
        args: [...real.args],
        cwd: real.cwd,
        sessionCwd: real.sessionCwd ?? real.cwd,
        model: real.model ?? "",
        envKeys: Object.keys(real.env).sort(),
      })
      const env: Record<string, string> = {
        ...real.env,
        FAUX_MANAGED_LOG: w.logs[profile.id] ?? path.join(w.dir, `log-${profile.id}.jsonl`),
        FAUX_MANAGED_CONTROL: w.control,
        FAUX_MANAGED_LABEL: profile.id,
        FAUX_MANAGED_MODELS: w.modes[profile.id] ?? "none",
      }
      // Windows 的 node 子进程需要真实的系统目录（缺失时操作系统会自动补上；假的值会让它启动即崩溃）。
      // 环境键不区分大小写：把规划时换进去的假值按原有大小写改回真实值。
      if (IS_WINDOWS) {
        for (const key of Object.keys(env)) {
          if (key.toUpperCase() !== "SYSTEMROOT") continue
          if (realSystemRoot === undefined) delete env[key]
          else env[key] = realSystemRoot
        }
      }
      return { ...real, command: process.execPath, args: [FIXTURE, ...real.args], env }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
}

function world(): World {
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-managed-"))
  const home = path.join(dir, "home")
  const workDir = path.join(dir, "work")
  const control = path.join(dir, "control")
  const binDir = path.join(dir, "bin")
  const systemRoot = path.join(dir, "sysroot")
  for (const target of [path.join(dir, "eabot_config"), home, workDir, control, binDir]) mkdirSync(target)
  // 假入口只要求文件存在（planLaunch 只做存在性检测，从不执行）；Windows 优先系统目录里的 ssh/wsl。
  if (IS_WINDOWS) {
    mkdirSync(path.join(systemRoot, "System32", "OpenSSH"), { recursive: true })
    writeFileSync(path.join(systemRoot, "System32", "OpenSSH", "ssh.exe"), "")
    writeFileSync(path.join(systemRoot, "System32", "wsl.exe"), "")
    writeFileSync(path.join(binDir, "dsh-acp.exe"), "")
  } else {
    writeFileSync(path.join(binDir, "ssh"), "")
    writeFileSync(path.join(binDir, "wsl"), "")
    writeFileSync(path.join(binDir, "dsh-acp"), "")
  }
  const w: World = {
    dir,
    workspaceFile: "",
    registry: undefined!,
    dbFile: path.join(dir, "sessions.db"),
    home,
    workDir,
    binDir,
    systemRoot,
    control,
    logs: Object.fromEntries(["pssh", "pwsl", "plocal"].map((id) => [id, path.join(dir, `log-${id}.jsonl`)])),
    modes: { pssh: "grouped", pwsl: "legacy", plocal: "none" },
    launches: [],
    policy: new PolicyState(),
    gate: new ConcurrencyGate(4),
    routers: [],
    stores: [],
    wsClock: 0,
  }
  // 机主登记文件（acp-agents.json）保持缺失：托管助手只来自 acp-workspace.json。
  const configDir = path.join(dir, "eabot_config")
  w.registry = new AcpRegistry(path.join(configDir, ACP_REGISTRY_FILE), planFor(w))
  w.workspaceFile = path.join(configDir, "acp-workspace.json")
  w.policy.save(rawPolicy())
  putWorkspace(w, hosts(), baseProfiles(workDir))
  worlds.push(w)
  return w
}

/** 整文件替换工作区。修改时间取递增的固定值：连续改写（内容相同时也一样）都会被重新读取。 */
function putWorkspace(w: World, hostList: unknown[], profiles: Array<Record<string, unknown>>, offlineAgentIds: string[] = []): void {
  w.wsClock += 1
  writeFileSync(w.workspaceFile, JSON.stringify({ version: 1, hosts: hostList, profiles, ...(offlineAgentIds.length ? { offlineAgentIds } : {}) }, null, 2), "utf8")
  const at = new Date(Date.UTC(2026, 0, 1) + w.wsClock * 1000)
  utimesSync(w.workspaceFile, at, at)
}

function open(w: World): AcpAgentRouter {
  w.stores.push(new AgentSessionStore(path.join(w.dir, "state.json"), () => Date.now() / 1000, w.dbFile))
  const router = new AcpAgentRouter({
    registry: w.registry,
    accessPolicy: w.policy.get,
    gate: w.gate,
    store: w.stores[w.stores.length - 1]!,
  })
  w.routers.push(router)
  return router
}

async function shutdown(w: World): Promise<void> {
  for (const router of w.routers.splice(0)) router.close()
  await Promise.all(Object.keys(w.logs).map((id) => until(() => pids(w, id).every((pid) => exited(w, id, pid) || !running(pid)), `${id} 的 Agent 进程全部退出`)))
  for (const store of w.stores.splice(0)) store.close()
}

type Entry = { pid: number } & Record<string, unknown>
type AcpRow = { conv_key: string; person: string; agent_id: string }
/** 合成 agent 的回显：标签|pid|会话id|prompt 原文。 */
interface Echo { agent: string; pid: number; sessionId: string; text: string }

function entries(w: World, agentId: string): Entry[] {
  let text = ""
  try {
    text = readFileSync(w.logs[agentId]!, "utf8")
  } catch {
    return [] // 这个 Agent 还没有被启动过
  }
  const out: Entry[] = []
  for (const line of text.split("\n")) {
    if (!line) continue
    try {
      out.push(JSON.parse(line) as Entry)
    } catch {
      /* 读到尚未写完的半行：下一次轮询再读 */
    }
  }
  return out
}

const pids = (w: World, agentId: string): number[] =>
  [...new Set(entries(w, agentId).filter((e) => e.__event === "ready").map((e) => e.pid))]
const methodsOf = (w: World, agentId: string, pid: number): string[] =>
  entries(w, agentId).filter((e) => e.pid === pid && typeof e.method === "string").map((e) => e.method as string)
const promptsBy = (w: World, agentId: string, pid: number): Entry[] =>
  entries(w, agentId).filter((e) => e.pid === pid && e.method === "session/prompt")
const exited = (w: World, agentId: string, pid: number): boolean =>
  entries(w, agentId).some((e) => e.pid === pid && e.__event === "exit")
function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 直接读会话库里的 ACP 列表元数据（只读连接，不经过路由器）。 */
function acpRows(w: World): AcpRow[] {
  const db = new DatabaseSync(w.dbFile, { readOnly: true })
  try {
    return readAcpSessionMetadata(db).map(({ conv_key, person, agent_id }) => ({ conv_key, person, agent_id }))
  } finally {
    db.close()
  }
}

async function until(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** 某个助手最近一次的启动记录（同一测试里可能多次启动）。 */
const launchOf = (w: World, profileId: string): LaunchRecord => w.launches.filter((l) => l.profileId === profileId).at(-1)!

/** 以入站编排的形态发起一次会话请求（全部用 public 层级的 chat 场景槽）。 */
function ask(router: AcpAgentRouter, chatKey: string, requesterId: string, text: string, o: { timeoutSec?: number } = {}): Promise<AgentResult> {
  return router.ask(text, {
    chatKey,
    timeoutSec: o.timeoutSec ?? 30,
    requesterId,
    role: "reviewer",
    source: { convKey: parseSessionKey(chatKey)!.scope!, tier: "public", stillAllowed: () => true },
  })
}

/** 成功的 ACP 回复及其回显（进程、会话、实际送达的 prompt）。 */
function echo(result: AgentResult): Echo {
  expect(result.ok, `ACP 请求应当成功：${JSON.stringify(result)}`).toBe(true)
  const match = /^([a-z0-9]+)\|(\d+)\|(s-\d+-\d+)\|([\s\S]*)$/.exec(result.text)
  expect(match, `回复应是合成 agent 的回显：${JSON.stringify(result.text)}`).not.toBeNull()
  expect(result.sessionId).toBe(match![3])
  expect(result).toMatchObject({ error: "", accepted: true, meta: { backend: "acp", agentId: match![1] } })
  return { agent: match![1]!, pid: Number(match![2]), sessionId: match![3]!, text: match![4]! }
}

beforeEach(() => {
  // 路由层的诊断日志走 console.log：收集后丢弃，保持测试输出干净。
  vi.spyOn(console, "log").mockImplementation(() => undefined)
})

afterEach(async () => {
  try {
    for (const w of worlds.splice(0)) {
      await shutdown(w).finally(() => {
        try {
          rmSync(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
        } catch {
          /* Windows 上文件可能被安全软件短暂占用：留下一个临时目录无害 */
        }
      })
    }
  } finally {
    vi.restoreAllMocks()
  }
}, 30_000)

describe("AcpRegistry 托管助手：登记合并与公开快照", () => {
  it("机主登记文件缺失时只有 acp-workspace.json 也能就绪；公开快照只暴露 ID 与名称", () => {
    const w = world()
    const snapshot = w.registry.catalog()
    expect(snapshot.status).toBe("ready")
    expect([...snapshot.agents.keys()].sort()).toEqual(["plocal", "pssh", "pwsl"])
    expect(w.registry.publicSnapshot()).toEqual({
      agents: [
        { id: "plocal", name: "本机助手" },
        { id: "pssh", name: "SSH 助手" },
        { id: "pwsl", name: "WSL 助手" },
      ],
      agentRegistryStatus: "ready",
    })
    // 公开快照里不出现主机目标、预设、会话目录、模型、传输程序或探针密钥
    const text = JSON.stringify(w.registry.publicSnapshot())
    for (const secret of ["web.example.com", "Ubuntu-22.04", "/srv/build", "/home/dev/work", "claude-agent-acp", "dsh-acp", "m-b", "System32", ...Object.values(PROBES)]) {
      expect(text).not.toContain(secret)
    }
  })
})

describe("AcpAgentRouter：ssh / wsl / 本机三个位置", () => {
  it("ssh：系统 ssh、固定传输参数、目标在 -- 之后；本机进程 cwd 是主目录，远端目录只经 session/new 传递", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    const reply = echo(await ask(router, CHAT1, P1, "第一问"))
    expect(reply.agent).toBe("pssh")
    expect(reply.text).toBe(`【角色行为要求】\n${BEHAVIOR}\n\n第一问`)

    const plan = launchOf(w, "pssh")
    expect(plan.command).toBe(IS_WINDOWS ? path.join(w.systemRoot, "System32", "OpenSSH", "ssh.exe") : path.join(w.binDir, "ssh"))
    expect(plan.args).toEqual(sshCommandArgs("build@web.example.com", 2222, remoteExecScript("claude-agent-acp", [])))
    expect(plan.cwd, "远端位置的传输进程从本机主目录出发").toBe(w.home)
    expect(plan.sessionCwd, "会话目录是远端机器上的路径").toBe("/srv/build")
    expect(plan.model).toBe("m-b")
    expect(plan.args.join(" ")).not.toContain("/srv/build")

    // 夹具进程看到的正是真实规划的参数（可执行文件已换成 node 夹具），cwd 没有混入远端路径
    const ready = entries(w, "pssh").find((e) => e.__event === "ready")!
    expect(ready.argv).toEqual(plan.args)
    expect(realpathSync(ready.cwd as string)).toBe(realpathSync(w.home))
    expect(String(ready.cwd)).not.toContain("/srv/build")
    const created = entries(w, "pssh").find((e) => e.method === "session/new")!
    expect((created.params as { cwd?: string }).cwd).toBe("/srv/build")
    expect((created.params as { mcpServers?: unknown[] }).mcpServers).toEqual([])

    // 分组 configOptions：session/set_config_option 展开分组后选中 m-b
    const set = entries(w, "pssh").find((e) => e.method === "session/set_config_option")!
    expect(set.params).toMatchObject({ sessionId: reply.sessionId, configId: "cfg-model", value: "m-b" })
    expect(methodsOf(w, "pssh", reply.pid)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"])

    // 白名单 env：探针密钥不透传
    expect(plan.envKeys).toContain("PATH")
    for (const key of Object.keys(PROBES)) {
      expect(plan.envKeys).not.toContain(key)
      expect(ready.envKeys).not.toContain(key)
    }
    expect(ready.envKeys).toContain("FAUX_MANAGED_LOG")
  })

  it("wsl：wsl.exe、WSL_UTF8=1 与固定参数；旧版 models 走 session/set_model", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    const reply = echo(await ask(router, CHAT2, P2, "WSL 会话"))
    expect(reply.agent).toBe("pwsl")
    expect(reply.text).toBe("WSL 会话")

    const plan = launchOf(w, "pwsl")
    expect(plan.command).toBe(IS_WINDOWS ? path.join(w.systemRoot, "System32", "wsl.exe") : path.join(w.binDir, "wsl"))
    expect(plan.args).toEqual(wslCommandArgs("Ubuntu-22.04", remoteExecScript("opencode", ["acp"])))
    expect(plan.cwd).toBe(w.home)
    expect(plan.sessionCwd).toBe("/home/dev/work")
    expect(plan.model).toBe("m-a")

    const ready = entries(w, "pwsl").find((e) => e.__event === "ready")!
    expect(realpathSync(ready.cwd as string)).toBe(realpathSync(w.home))
    expect(ready.envKeys).toContain("WSL_UTF8")
    expect(entries(w, "pwsl").find((e) => e.method === "session/new")!.params).toMatchObject({ cwd: "/home/dev/work" })

    const set = entries(w, "pwsl").find((e) => e.method === "session/set_model")!
    expect(set.params).toMatchObject({ sessionId: reply.sessionId, modelId: "m-a" })
    expect(methodsOf(w, "pwsl", reply.pid)).toEqual(["initialize", "session/new", "session/set_model", "session/prompt"])
  })

  it("本机：预设入口直启，进程 cwd 与会话目录都是本机工作目录；未指定模型不发选择请求", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    const reply = echo(await ask(router, CHAT3, P3, "本机问题"))
    expect(reply.agent).toBe("plocal")

    const plan = launchOf(w, "plocal")
    expect(plan.command).toBe(path.join(w.binDir, IS_WINDOWS ? "dsh-acp.exe" : "dsh-acp"))
    expect(plan.args).toEqual([])
    expect(plan.cwd).toBe(w.workDir)
    expect(plan.sessionCwd).toBe(w.workDir)
    expect(plan.model).toBe("")

    const ready = entries(w, "plocal").find((e) => e.__event === "ready")!
    expect(realpathSync(ready.cwd as string)).toBe(realpathSync(w.workDir))
    expect(entries(w, "plocal").find((e) => e.method === "session/new")!.params).toMatchObject({ cwd: w.workDir })
    expect(methodsOf(w, "plocal", reply.pid)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(entries(w, "plocal").some((e) => typeof e.method === "string" && e.method.startsWith("session/set_"))).toBe(false)
  })
})

describe("托管助手：模型选择", () => {
  it("模型等于当前值时不重发选择请求，照常建立会话", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    w.modes.plocal = "legacy"
    putWorkspace(w, hosts(), withProfile(w.workDir, "plocal", { model: "m-default" }))

    const reply = echo(await ask(router, CHAT3, P3, "默认模型"))
    expect(reply.agent).toBe("plocal")
    expect(methodsOf(w, "plocal", reply.pid)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(entries(w, "plocal").some((e) => e.method === "session/set_model")).toBe(false)
  })

  it("清单外的模型：acp_model_unavailable，prompt 不提交、不留会话，错误结果不带传输细节", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    putWorkspace(w, hosts(), withProfile(w.workDir, "pssh", { model: "m-missing" }))

    const result = await ask(router, CHAT1, P1, "不该送达的问题")
    expect(result).toMatchObject({ ok: false, error: "acp_model_unavailable", text: "", sessionId: "", accepted: false, meta: { backend: "acp", agentId: "pssh" } })
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])
    expect(methodsOf(w, "pssh", pids(w, "pssh")[0]!), "握手与会话建立之后没有任何模型选择或 prompt").toEqual(["initialize", "session/new"])
    expect(entries(w, "pssh").some((e) => e.method === "session/prompt")).toBe(false)

    const text = JSON.stringify(result)
    for (const secret of ["/srv/build", "web.example.com", "claude-agent-acp", ...Object.values(PROBES)]) expect(text).not.toContain(secret)
  })

  it("agent 确认的当前模型与请求不符：acp_protocol_error，prompt 不提交、不留会话", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    w.modes.pssh = "grouped-lie" // session/new 声明 m-b 可选，但 set_config_option 的确认回读成 m-lie

    const result = await ask(router, CHAT1, P1, "不该送达的问题")
    expect(result).toMatchObject({ ok: false, error: "acp_protocol_error", text: "", sessionId: "", accepted: false, meta: { backend: "acp", agentId: "pssh" } })
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])
    expect(methodsOf(w, "pssh", pids(w, "pssh")[0]!), "握手、建会话与选择请求之后没有 prompt").toEqual(["initialize", "session/new", "session/set_config_option"])
    expect(entries(w, "pssh").some((e) => e.method === "session/prompt")).toBe(false)
  })
})

describe("托管助手：会话槽", () => {
  it("同角色两个用户、同一用户两个话题：各自新进程新会话，切回续用", { timeout: 60_000 }, async () => {
    const w = world()
    const router = open(w)
    const mine = echo(await ask(router, CHAT1, P1, "P1 主话题"))
    const peer = echo(await ask(router, CHAT4, P4, "P4 的话题"))
    const topic = echo(await ask(router, TOPIC1, P1, "P1 的话题一"))
    expect(new Set([mine.pid, peer.pid, topic.pid]).size).toBe(3)
    expect(new Set([mine.sessionId, peer.sessionId, topic.sessionId]).size).toBe(3)

    expect((echo(await ask(router, CHAT1, P1, "切回主话题"))).sessionId).toBe(mine.sessionId)
    expect((echo(await ask(router, CHAT4, P4, "切回 P4"))).sessionId).toBe(peer.sessionId)
    expect((echo(await ask(router, TOPIC1, P1, "切回话题一"))).sessionId).toBe(topic.sessionId)
    expect(pids(w, "pssh")).toHaveLength(3)
    expect(acpRows(w).map((row) => row.conv_key).sort()).toEqual([CHAT1, CHAT4, TOPIC1].sort())
  })
})

describe("托管助手：主机与授权变化", () => {
  it("改主机 A→B→A：每次变化都换代（catalog 可观测），旧A会话不能复用，其他助手不受影响", { timeout: 60_000 }, async () => {
    const w = world()
    const router = open(w)
    const fp = (id: string): string => w.registry.catalog().agents.get(id)!.fingerprint
    const original = hosts()

    const sessionA = echo(await ask(router, CHAT1, P1, "主机A"))
    const wsl = echo(await ask(router, CHAT2, P2, "WSL 会话"))
    const fpA1 = fp("pssh")
    const fpWsl = fp("pwsl")
    const route = router.captureRoute(P1)
    expect(route()).toBe(true)

    // A→B：只有 pssh 换代，旧槽立即失效
    putWorkspace(w, [{ ...SSH_HOST, target: "build@web2.example.com" }, WSL_HOST], baseProfiles(w.workDir))
    const fpB = fp("pssh")
    expect(fpB).not.toBe(fpA1)
    expect(fp("pwsl"), "未改动的助手指纹不变").toBe(fpWsl)
    expect(router.hasSession(CHAT1), "换主机后旧槽立即失效").toBe(false)
    expect(route()).toBe(false)
    expect(router.hasSession(CHAT2), "未改动的主机照常续用").toBe(true)
    expect(acpRows(w).map((row) => row.conv_key)).toEqual([CHAT2])
    await until(() => exited(w, "pssh", sessionA.pid), "旧主机的 Agent 进程退出")

    const sessionB = echo(await ask(router, CHAT1, P1, "主机B"))
    expect(sessionB.pid).not.toBe(sessionA.pid)
    expect(sessionB.sessionId).not.toBe(sessionA.sessionId)
    expect(launchOf(w, "pssh").args).toEqual(sshCommandArgs("build@web2.example.com", 2222, remoteExecScript("claude-agent-acp", [])))

    // B→A：改回原配置也是新的一代，不能复用更早一代（A）的会话
    putWorkspace(w, original, baseProfiles(w.workDir))
    const fpA2 = fp("pssh")
    expect(new Set([fpA1, fpB, fpA2]).size).toBe(3)
    expect(fp("pwsl")).toBe(fpWsl)
    expect(router.hasSession(CHAT1), "改回原样后B代会话同样失效").toBe(false)
    await until(() => exited(w, "pssh", sessionB.pid), "B 代 Agent 进程退出")

    const sessionA2 = echo(await ask(router, CHAT1, P1, "改回主机A"))
    expect(new Set([sessionA.pid, sessionB.pid, sessionA2.pid])).toHaveLength(3)
    expect(new Set([sessionA.sessionId, sessionB.sessionId, sessionA2.sessionId])).toHaveLength(3)
    expect(launchOf(w, "pssh").args).toEqual(sshCommandArgs("build@web.example.com", 2222, remoteExecScript("claude-agent-acp", [])))
    expect((echo(await ask(router, CHAT2, P2, "续用"))).sessionId).toBe(wsl.sessionId)
  })

  it("执行中撤权：结果以 acp_authorization_changed 中止且不交付，会话与元数据丢弃，Agent 收到取消", { timeout: 60_000 }, async () => {
    const w = world()
    const router = open(w)
    const warm = echo(await ask(router, CHAT1, P1, "先建立会话"))
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:revoke]]", { timeoutSec: 8 })
    await until(() => promptsBy(w, "pssh", warm.pid).length === 2, "在途 prompt 已送达")

    w.policy.save(rawPolicy({ blocked: [P1] }))
    expect(await pending).toMatchObject({ ok: false, error: "acp_authorization_changed", text: "", sessionId: "", accepted: true, meta: { backend: "acp", agentId: "pssh" } })
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])
    await until(() => exited(w, "pssh", warm.pid), "撤权后 Agent 进程退出")
    expect(methodsOf(w, "pssh", warm.pid)).toContain("session/cancel")
  })
})

describe("托管助手：逐助手下线", () => {
  it("下线助手照常出现在公开快照与合并目录，但每次路由都拒绝：不启动进程、不留会话", { timeout: 40_000 }, async () => {
    const w = world()
    const router = open(w)
    putWorkspace(w, hosts(), baseProfiles(w.workDir), ["pssh"])

    // 公开快照仍含全部助手（ID 与名称不丢失），绑定侧不受影响。
    expect(w.registry.publicSnapshot().agents.map(({ id }) => id)).toEqual(["plocal", "pssh", "pwsl"])
    expect(w.registry.catalog().agents.get("pssh")?.offline).toBe(true)
    expect(w.registry.catalog().agents.get("pwsl")?.offline).toBe(false)
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "pssh", error: "acp_agent_offline" })
    expect(await ask(router, CHAT1, P1, "不该送达的问题")).toMatchObject({
      ok: false, error: "acp_agent_offline", text: "", sessionId: "", accepted: false, meta: { backend: "acp", agentId: "pssh" },
    })
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(pids(w, "pssh")).toEqual([])
    expect(acpRows(w)).toEqual([])
    // 未下线的助手照常服务。
    expect((echo(await ask(router, CHAT2, P2, "WSL 正常"))).agent).toBe("pwsl")
  })

  it("会话中的助手下线：在途回合按 acp_agent_offline 中止，会话与元数据丢弃，进程退出", { timeout: 60_000 }, async () => {
    const w = world()
    const router = open(w)
    const warm = echo(await ask(router, CHAT1, P1, "先建立会话"))
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:offline]]", { timeoutSec: 8 })
    await until(() => promptsBy(w, "pssh", warm.pid).length === 2, "在途 prompt 已送达")

    putWorkspace(w, hosts(), baseProfiles(w.workDir), ["pssh"])
    expect(await pending).toMatchObject({ ok: false, error: "acp_agent_offline", text: "", sessionId: "", accepted: true, meta: { backend: "acp", agentId: "pssh" } })
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])
    await until(() => exited(w, "pssh", warm.pid), "下线后 Agent 进程退出")
    expect(methodsOf(w, "pssh", warm.pid)).toContain("session/cancel")
  })

  it("下线再上线必须换代：三代指纹互不相同，新进程新会话；其他助手指纹与会话不受影响", { timeout: 60_000 }, async () => {
    const w = world()
    const router = open(w)
    const fp = (id: string): string => w.registry.catalog().agents.get(id)!.fingerprint
    const first = echo(await ask(router, CHAT1, P1, "上线第一代"))
    const wsl = echo(await ask(router, CHAT2, P2, "WSL 会话"))
    const fpOnline1 = fp("pssh")
    const fpWsl = fp("pwsl")

    putWorkspace(w, hosts(), baseProfiles(w.workDir), ["pssh"])
    const fpOffline = fp("pssh")
    expect(fpOffline).not.toBe(fpOnline1)
    expect(fp("pwsl"), "未下线的助手指纹不变").toBe(fpWsl)
    expect(router.hasSession(CHAT1), "下线后旧槽立即失效").toBe(false)
    await until(() => exited(w, "pssh", first.pid), "下线后 Agent 进程退出")

    // 重新上线是新一代：不能复用下线前（或下线期间）的任何会话。
    putWorkspace(w, hosts(), baseProfiles(w.workDir))
    const fpOnline2 = fp("pssh")
    expect(new Set([fpOnline1, fpOffline, fpOnline2]).size).toBe(3)
    expect(fp("pwsl")).toBe(fpWsl)

    const again = echo(await ask(router, CHAT1, P1, "重新上线"))
    expect(again.pid).not.toBe(first.pid)
    expect(again.sessionId).not.toBe(first.sessionId)
    expect((echo(await ask(router, CHAT2, P2, "续用"))).sessionId).toBe(wsl.sessionId)
  })
})
