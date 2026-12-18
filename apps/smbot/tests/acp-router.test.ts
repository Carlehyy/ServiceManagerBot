/**
 * AcpAgentRouter 路由集成测试（ACP 唯一后端的运行时路由层）。
 *
 * 全部使用临时目录与合成数据，不连接真实 Agent、网关、现网服务或 3111：
 * - 策略在内存里按真实契约（validateAccessPolicy）解析；缺省每次保存换新的 generation，与后台保存时一致；
 * - v3 工作区（一台 Windows Daemon 主机）、会话库（SQLite）和 Agent 的工作目录都在临时目录；
 * - ACP Agent 是本地 faux 进程（tests/fixtures/faux-acp-router.mjs）：回复回显进程号与会话 id，
 *   测试据此判断两次调用是否复用了同一进程、同一会话；需要「执行中」的用例由测试决定何时放行。
 *
 * 传输层的协议行为由 acp-stdio.test.ts 覆盖，这里不重复；本文件只验证路由：
 * - ACP 是唯一后端：未绑定（acp_agent_unbound）、无能力（access_denied）与匿名一律拒绝，没有其他后端可回落；
 * - 来源槽（群、用户、场景、话题）互相隔离，同槽复用同一进程与会话；
 * - 排队和执行中的撤权、换绑、工作区更新都会作废在途请求；
 * - 换回原绑定不复用旧会话；显式重置与冷启动后的会话元数据不用于恢复；
 * - 工作区助手可逐个下线（工作区文件的下线清单）：每次路由与在途复核拒绝，重新上线是新一代。
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { emptyAccessPolicy, validateAccessPolicy, type AccessPolicy, type AccessRole } from "../src/acl/access-policy.js"
import { AcpAgentRouter } from "../src/agent/acp/router.js"
import { ACP_HOST_BUSY } from "../src/agent/acp/daemon-service.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "../src/agent/acp/registry.js"
import { ACP_WORKSPACE_FILE } from "../src/agent/acp/workspace.js"
import { AcpError } from "../src/agent/acp/stdio.js"
import type { AgentSource } from "../src/agent/clients.js"
import { ConcurrencyGate } from "../src/agent/gate.js"
import type { AgentResult } from "../src/agent/result.js"
import { AgentSessionStore } from "../src/agent/session-store.js"
import { parseSessionKey } from "../src/session/router.js"
import { readAcpSessionMetadata } from "../src/session/sqlite.js"
import { acpWorkspace, MEMBER_OWNER_ID, type AcpAgentFixture } from "./fixtures/acp-workspace-fixtures.js"
import { LocalAcpConnection } from "./fixtures/local-acp.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/faux-acp-router.mjs", import.meta.url))

/** 合成身份（仅测试用，不是任何真实名单）。 */
const P1 = "a00000001"
const P2 = "b00000002"
const ADMIN = "c00000003"
const OUTSIDER = "d00000004"
const G1 = "1022664912033419453"
const G2 = "1022664912033419454"
const DM1 = `dm_${P1}`
const DM2 = `dm_${P2}`
const DM_ADMIN = `dm_${ADMIN}`
const G1P1 = `group_${G1}_${P1}`
const slot = (scene: string, scope: string, tier = "public", topic = "main"): string => `${scene}|${scope}|${tier}|${topic}`
const CHAT1 = slot("chat", DM1)
const CHAT2 = slot("chat", DM2)

/** 满足绑定条件的角色能力。 */
const BINDABLE: AccessRole["capabilities"] = { agent: true, behaviorPrompt: "" }
const NO_PUSH: AccessRole["push"] = { scope: "reply_only", recipients: [], immediate: false }
const BEHAVIOR = "回答保持简洁，不扩展话题。"

function boundRole(agentId?: string, behaviorPrompt = BEHAVIOR): AccessRole {
  return { name: "复核", ...(agentId ? { agentId } : {}), push: NO_PUSH, capabilities: { ...BINDABLE, behaviorPrompt } }
}

/** 开了 Agent 能力但没有绑定 ACP 的角色（v1 遗留形态：可读、无授权）。 */
function unboundRole(): AccessRole {
  return { name: "成员", push: NO_PUSH, capabilities: { agent: true, behaviorPrompt: "" } }
}

/** 一份完整、自洽的合成策略：缺省 P1、P2 持有绑定 faux 的角色，ADMIN 是未绑定的内置管理员。 */
function rawPolicy(o: { people?: Record<string, string>; blocked?: string[]; roles?: Record<string, AccessRole> } = {}): Record<string, unknown> {
  const base = emptyAccessPolicy()
  return {
    version: 1,
    people: o.people ?? { [P1]: "reviewer", [P2]: "reviewer", [ADMIN]: "admin" },
    blocked: o.blocked ?? [],
    roles: { ...base.roles, reviewer: boundRole("faux"), member: unboundRole(), ...(o.roles ?? {}) },
    adminBindings: {},
  }
}

/** 内存里的策略存取：路由器与装配层共用同一个读取函数（生产装配也是如此）。 */
class PolicyState {
  current: AccessPolicy | null = null
  private saves = 0
  readonly get = (): AccessPolicy | null => this.current
  /**
   * 缺省与 ConfigLoader.writeAccessPolicy 一致：每次保存都换新的 generation，所有人员的授权指纹随之变化。
   * 直接编辑配置文件而未经后台保存的策略可以不带 generation：这时只有本人指派或角色内容变化才改变指纹。
   */
  save(raw: unknown, o: { generation?: boolean } = {}): AccessPolicy {
    const { policy, errors } = validateAccessPolicy(raw)
    if (!policy) throw new Error(`合成策略未通过校验：${errors.join("；")}`)
    this.saves += 1
    this.current = o.generation === false ? policy : { ...policy, generation: `g${this.saves}` }
    return this.current
  }
}

interface World {
  dir: string
  control: string
  registry: AcpRegistry
  workspaceFile: string
  agents: AcpAgentFixture[]
  offlineAgentIds: string[]
  launchFailures: Set<string>
  /** 大于 0 时下一次开连接抛 acp_host_busy（模拟节点流数已满），并递减。 */
  busy: { remaining: number }
  dbFile: string
  /** 每个 Agent 一份记录文件；这些 fake 环境只由注入 plan 提供，不进入工作区。 */
  logs: Record<string, string>
  clock: { now: number }
  idleSec: { value: number }
  policy: PolicyState
  gate: ConcurrencyGate
  routers: AcpAgentRouter[]
  stores: AgentSessionStore[]
  wsClock: number
}

interface Handle {
  router: AcpAgentRouter
  store: AgentSessionStore
}

type Entry = { pid: number } & Record<string, unknown>
type AcpRow = { conv_key: string; person: string; agent_id: string }
/** faux agent 的回显：标签|pid|会话id|prompt 原文。 */
interface Echo {
  agent: string
  pid: number
  sessionId: string
  text: string
}

const worlds: World[] = []

function world(o: { gate?: ConcurrencyGate; registry?: "missing" | "invalid" | string[] } = {}): World {
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-router-"))
  const control = path.join(dir, "control")
  mkdirSync(control)
  const workspaceFile = path.join(dir, "eabot_config", ACP_WORKSPACE_FILE)
  mkdirSync(path.dirname(workspaceFile), { recursive: true })
  const logs: Record<string, string> = {}
  for (const id of ["faux", "faux2", "faux3"]) logs[id] = path.join(dir, `log-${id}.jsonl`)
  const w: World = {
    dir,
    control,
    workspaceFile,
    registry: undefined!,
    agents: [],
    offlineAgentIds: [],
    launchFailures: new Set(),
    busy: { remaining: 0 },
    dbFile: path.join(dir, "sessions.db"),
    logs,
    clock: { now: Date.now() / 1000 },
    idleSec: { value: 1800 },
    policy: new PolicyState(),
    gate: o.gate ?? new ConcurrencyGate(4),
    routers: [],
    stores: [],
    wsClock: 0,
  }
  // 工作区仍是严格校验的 v3（只经 Daemon 运行）；仅连接来源替换为本机 Node fake，绝不恢复生产本机入口。
  w.registry = new AcpRegistry(path.dirname(workspaceFile), (agent) => {
    const { profile, host } = agent
    if (w.busy.remaining > 0) {
      w.busy.remaining -= 1
      throw new AcpError(ACP_HOST_BUSY)
    }
    if (w.launchFailures.has(profile.id)) return null
    if (host.kind !== "daemon" || host.ownerId !== profile.ownerId) return null
    return new LocalAcpConnection({
      command: process.execPath,
      args: [FIXTURE],
      cwd: w.dir,
      sessionCwd: profile.cwd,
      env: {
        FAUX_ACP_LOG: w.logs[profile.id]!, FAUX_ACP_CONTROL: w.control, FAUX_ACP_LABEL: profile.id,
        ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    })
  })
  w.registry.isAdminOwner = ownerId => ownerId === 1
  w.policy.save(rawPolicy())
  const agents = o.registry ?? ["faux", "faux2"]
  if (agents === "invalid") writeWorkspace(w, "{broken")
  else if (agents !== "missing") putWorkspace(w, agents.map((id) => agentEntry(w, id)))
  worlds.push(w)
  return w
}

/** 在同一个运行目录上启动一个路由器：新开一个会话库连接（模拟一次进程启动）。 */
function open(w: World, o: { gate?: ConcurrencyGate } = {}): Handle {
  const store = new AgentSessionStore(path.join(w.dir, "state.json"), () => w.clock.now, w.dbFile)
  w.stores.push(store)
  const router = new AcpAgentRouter({
    registry: w.registry,
    accessPolicy: w.policy.get,
    gate: o.gate ?? w.gate,
    store,
    now: () => w.clock.now,
    idleSec: () => w.idleSec.value,
  })
  w.routers.push(router)
  return { router, store }
}

/** 模拟一次进程退出：关闭全部路由器（Agent 进程随之结束）与会话库，并确认 Agent 进程确实退出。 */
async function shutdown(w: World): Promise<void> {
  for (const router of w.routers.splice(0)) router.close()
  await Promise.all(Object.keys(w.logs).map((id) => until(() => pids(w, id).every((pid) => exited(w, id, pid) || !running(pid)), `${id} 的 Agent 进程全部退出`)))
  for (const store of w.stores.splice(0)) store.close()
}

function agentEntry(_w: World, id: string, o: { name?: string; ownerId?: number } = {}): AcpAgentFixture {
  return { id, name: o.name ?? `合成 Agent ${id}`, ownerId: o.ownerId ?? 1 }
}

/** 整文件替换 v3 工作区。修改时间取递增的固定值，确保热更新读取到最新内容。 */
function putWorkspace(w: World, agents: AcpAgentFixture[]): void {
  w.agents = agents
  writeWorkspace(w, JSON.stringify(acpWorkspace(agents, w.offlineAgentIds), null, 2))
}

/** 只改工作区的下线清单，保留现有主机与助手。 */
function putOffline(w: World, offlineAgentIds: string[]): void {
  w.offlineAgentIds = offlineAgentIds
  writeWorkspace(w, JSON.stringify(acpWorkspace(w.agents, offlineAgentIds), null, 2))
}

function writeWorkspace(w: World, text: string): void {
  w.wsClock += 1
  writeFileSync(w.workspaceFile, text, "utf8")
  const at = new Date(Date.UTC(2026, 0, 1) + w.wsClock * 1000)
  utimesSync(w.workspaceFile, at, at)
}

/** 放行 prompt 里带 [[hold:<key>]] 的在途回合。 */
function release(w: World, key: string): void {
  writeFileSync(path.join(w.control, `release-${key}`), "1", "utf8")
}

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

/** 启动过的 Agent 进程（每个进程记录一条 ready）。 */
const pids = (w: World, agentId: string): number[] =>
  [...new Set(entries(w, agentId).filter((e) => e.__event === "ready").map((e) => e.pid))]
/** 某个进程收到的 JSON-RPC 方法（按顺序）。 */
const methodsOf = (w: World, agentId: string, pid: number): unknown[] =>
  entries(w, agentId).filter((e) => e.pid === pid && typeof e.method === "string").map((e) => e.method)
const promptsBy = (w: World, agentId: string, pid: number): Entry[] =>
  entries(w, agentId).filter((e) => e.pid === pid && e.method === "session/prompt")
const exited = (w: World, agentId: string, pid: number): boolean =>
  entries(w, agentId).some((e) => e.pid === pid && e.__event === "exit")
/** 进程是否还在运行（被外部终止的进程来不及记录 exit 事件）。 */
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
/** 让出事件循环（缺省足以让排队的请求进入并发闸的等待队列）。 */
const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 等到某个 Agent 收到含指定标记的 prompt，返回处理它的进程（并发回合靠标记区分归属）。 */
async function promptWith(w: World, agentId: string, marker: string): Promise<{ pid: number; text: string }> {
  let found: Entry | undefined
  await until(() => {
    found = entries(w, agentId).find((e) => e.method === "session/prompt" && promptText(e).includes(marker))
    return Boolean(found)
  }, `${agentId} 收到带 ${marker} 的 prompt`)
  return promptInfo(found!)
}

function promptText(entry: Entry): string {
  const params = entry.params as { sessionId: string; prompt: Array<{ text?: string }> } | undefined
  return (params?.prompt ?? []).map((block) => block?.text ?? "").join("")
}
const promptInfo = (entry: Entry): { pid: number; text: string } => ({ pid: entry.pid, text: promptText(entry) })

/** 入站编排提供的来源（AgentSource）：场所×人、层级、有效性与取消信号。 */
function source(convKey: string, o: { tier?: "internal" | "public"; allowed?: () => boolean; signal?: AbortSignal } = {}): AgentSource {
  return { convKey, tier: o.tier ?? "public", stillAllowed: o.allowed ?? (() => true), ...(o.signal ? { signal: o.signal } : {}) }
}

interface AskExtra {
  signal?: AbortSignal
  timeoutSec?: number
  allowed?: () => boolean
  /** 不传时按会话槽的 scope 与层级生成来源；传 null 表示不带来源。 */
  source?: AgentSource | null
}

/** 以入站编排的形态发起一次会话请求。 */
function ask(router: AcpAgentRouter, chatKey: string, requesterId: string | undefined, text: string, o: AskExtra = {}): Promise<AgentResult> {
  const parsed = parseSessionKey(chatKey)
  const convKey = parsed?.scope ?? chatKey
  const own = source(convKey, { tier: parsed?.tier === "internal" ? "internal" : "public", allowed: o.allowed, signal: o.signal })
  return router.ask(text, {
    chatKey,
    timeoutSec: o.timeoutSec ?? 20,
    ...(requesterId ? { requesterId } : {}),
    role: "reviewer",
    ...(o.source === null ? {} : { source: o.source ?? own }),
  })
}

/** 成功的 ACP 回复及其回显（进程、会话、实际送达的 prompt）。 */
function echo(result: AgentResult): Echo {
  expect(result.ok, `ACP 请求应当成功：${JSON.stringify(result)}`).toBe(true)
  const match = /^([a-z0-9]+)\|(\d+)\|(s-\d+-\d+)\|([\s\S]*)$/.exec(result.text)
  expect(match, `回复应是 faux agent 的回显：${JSON.stringify(result.text)}`).not.toBeNull()
  expect(result.sessionId).toBe(match![3])
  expect(result).toMatchObject({ error: "", accepted: true, meta: { backend: "acp", agentId: match![1] } })
  return { agent: match![1]!, pid: Number(match![2]), sessionId: match![3]!, text: match![4]! }
}

/** ACP 故障的统一形态：没有文本、未受理（除非另加说明）、后端仍是绑定的 ACP Agent。 */
const acpFailure = (error: string, agentId = "faux", accepted = false) =>
  ({ ok: false, error, text: "", sessionId: "", accepted, meta: { backend: "acp", agentId } })

beforeEach(() => {
  // 路由层的诊断日志走 console.log：收集后丢弃，保持测试输出干净。
  vi.spyOn(console, "log").mockImplementation(() => undefined)
})

afterEach(async () => {
  try {
    for (const w of worlds.splice(0)) {
      // Agent 的工作目录在临时目录里：先等进程退出，再删除目录。
      // 删除失败（Windows 上文件可能被安全软件短暂占用）不影响测试结论：留下一个临时目录无害。
      await shutdown(w).finally(() => {
        try {
          rmSync(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
        } catch {
          /* 见上 */
        }
      })
    }
  } finally {
    vi.restoreAllMocks()
  }
}, 30_000)

describe("AcpAgentRouter：ACP 是唯一后端（无绑定即拒绝）", () => {
  it("未绑定 ACP 的角色一律拒绝：开 Agent 能力的按 acp_agent_unbound，未开的按 access_denied", async () => {
    const w = world()
    const { router } = open(w)
    expect(router.backend).toBe("acp")
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux" })
    w.policy.save(rawPolicy({ people: { [P1]: "member", [P2]: "reviewer", [ADMIN]: "admin" } }))
    expect(router.routeInfo(P1), "开了 Agent 能力但没有绑定").toEqual({ backend: "denied", reason: "acp_agent_unbound" })
    expect(router.routeInfo(ADMIN), "内置管理员默认未开 Agent 能力").toEqual({ backend: "denied", reason: "access_denied" })
    expect(router.routeInfo(OUTSIDER), "未列名").toEqual({ backend: "denied", reason: "access_denied" })

    const CHAT_MEMBER = slot("chat", DM1)
    expect(await ask(router, CHAT_MEMBER, P1, "问题"), "未绑定的角色没有可用的 Agent").toMatchObject({ ok: false, error: "acp_agent_unbound", text: "", accepted: false, meta: { backend: "none" } })
    expect(await ask(router, slot("chat", DM_ADMIN), ADMIN, "问题")).toMatchObject({ ok: false, error: "access_denied", accepted: false, meta: { backend: "none" } })
    expect(router.hasSession(CHAT_MEMBER)).toBe(false)
    expect(router.sessionAge(CHAT_MEMBER)).toBe(Number.POSITIVE_INFINITY)
    // 整个过程没有启动任何 ACP Agent
    expect(pids(w, "faux")).toEqual([])
  })

  it("匿名的一次性调用拒绝：不带身份与来源不再有任何零工具后端", async () => {
    const w = world()
    const { router } = open(w)
    expect(await router.askOnce("路由", { timeoutSec: 5 })).toMatchObject({ ok: false, error: "access_denied", text: "", accepted: false, meta: { backend: "none" } })
    // 只带工号不带来源：同样拒绝，不启动任何进程
    expect(await router.askOnce("路由", { timeoutSec: 5, requesterId: P1 })).toMatchObject({ ok: false, error: "access_denied", accepted: false })
    expect(pids(w, "faux")).toEqual([])
  })

  it("带来源的一次性调用：未绑定角色拒绝；绑定角色交给其 Agent，用完即弃、不保留会话", { timeout: 40_000 }, async () => {
    const w = world()
    const { router } = open(w)
    w.policy.save(rawPolicy({ people: { [P1]: "member", [P2]: "reviewer", [ADMIN]: "admin" } }))

    expect(await router.askOnce("路由", { timeoutSec: 10, requesterId: P1, source: source(DM1) }))
      .toMatchObject({ ok: false, error: "acp_agent_unbound", accepted: false, meta: { backend: "none" } })

    const first = echo(await router.askOnce("路由", { timeoutSec: 10, requesterId: P2, source: source(DM2) }))
    expect(first).toMatchObject({ agent: "faux", text: "路由" }) // 一次性调用没有会话槽，不加角色行为提示
    await until(() => exited(w, "faux", first.pid), "一次性调用的 Agent 进程用完即关")
    const second = echo(await router.askOnce("路由", { timeoutSec: 10, requesterId: P2, source: source(DM2) }))
    expect(second.pid).not.toBe(first.pid)
    expect(acpRows(w)).toEqual([])

    // 来源与工号不一致：拒绝，不启动任何进程
    expect(await router.askOnce("路由", { timeoutSec: 10, requesterId: P2, source: source(DM1) }))
      .toMatchObject({ ok: false, error: "access_denied", text: "", accepted: false })
    expect(pids(w, "faux")).toHaveLength(2)
  })

  it("未授权的请求不启动任何进程：access_denied，不拉起 Agent", async () => {
    const w = world()
    const { router } = open(w)
    const denied = { ok: false, error: "access_denied", text: "", sessionId: "", accepted: false, meta: { backend: "none" } }

    expect(await ask(router, CHAT1, OUTSIDER, "问题"), "未列名").toMatchObject(denied)
    w.policy.save(rawPolicy({ blocked: [P1] }))
    expect(await ask(router, CHAT1, P1, "问题"), "黑名单优先于角色指派").toMatchObject(denied)
    w.policy.save(rawPolicy({ people: { [P1]: "guest", [P2]: "reviewer", [ADMIN]: "admin" } }))
    expect(await ask(router, CHAT1, P1, "问题"), "角色未开 Agent 能力").toMatchObject(denied)
    w.policy.current = null
    expect(await ask(router, CHAT1, P2, "问题"), "策略缺失").toMatchObject(denied)
    w.policy.save(rawPolicy())
    const entry = { chatKey: CHAT1, timeoutSec: 10, requesterId: P1, source: source(DM1) }
    // 这几种拒绝发生在路由确定之后：结果仍标明该角色绑定的 ACP Agent
    expect(await router.ask("问题", { ...entry, allowed: false }), "入口名单未通过").toMatchObject(acpFailure("access_denied"))
    expect(await router.ask("问题", { ...entry, aclDecision: "deny" }), "ACL 判定不是 allow").toMatchObject(acpFailure("access_denied"))
    expect(await router.ask("问题", { ...entry, source: source(DM1, { allowed: () => false }) }), "来源不再获准").toMatchObject(acpFailure("access_denied"))

    expect(pids(w, "faux")).toEqual([])
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(w.gate.running).toBe(0)
  })

  it("登记缺失、无效或没有登记所绑定的 Agent：routeInfo 用原码报告，请求按 ACP 故障返回", async () => {
    const w = world()
    const { router } = open(w)

    rmSync(w.workspaceFile)
    expect(await ask(router, CHAT1, P1, "问题"), "工作区文件不存在").toMatchObject(acpFailure("acp_agent_not_registered"))
    // 当前路由仍是该角色的 ACP Agent：编排层据此按 ACP 故障处理，而不是回落到知识库
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux", error: "acp_agent_not_registered" })

    writeWorkspace(w, "{broken")
    expect(await ask(router, CHAT1, P1, "问题"), "工作区文件无法解析").toMatchObject(acpFailure("acp_registry_invalid"))
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux", error: "acp_registry_invalid" })
    putWorkspace(w, [agentEntry(w, "faux2")])
    expect(await ask(router, CHAT1, P1, "问题"), "工作区里没有绑定的 Agent").toMatchObject(acpFailure("acp_agent_not_registered"))

    expect(pids(w, "faux")).toEqual([])
    expect(pids(w, "faux2")).toEqual([])
    expect(acpRows(w)).toEqual([])
  })

  it("成员个人助手不能经共享角色运行；管理员判定异常时 fail-closed，恢复后管理员助手可用", { timeout: 40_000 }, async () => {
    const w = world()
    putWorkspace(w, [agentEntry(w, "faux", { ownerId: MEMBER_OWNER_ID }), agentEntry(w, "faux2")])
    w.policy.save(rawPolicy({
      people: { [P1]: "reviewer", [P2]: "writer", [ADMIN]: "admin" },
      roles: { writer: boundRole("faux2", "") },
    }))
    const { router } = open(w)

    expect(w.registry.catalog().status).toBe("ready")
    expect(w.registry.publicSnapshot().agents).toEqual([{ id: "faux2", name: "合成 Agent faux2" }])
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux", error: "acp_agent_personal" })
    expect(await ask(router, CHAT1, P1, "成员个人助手不应送达")).toMatchObject(acpFailure("acp_agent_personal"))
    expect(pids(w, "faux")).toEqual([])

    w.registry.isAdminOwner = () => { throw new Error("synthetic account lookup failure") }
    expect(router.routeInfo(P2)).toEqual({ backend: "acp", agentId: "faux2", error: "acp_agent_personal" })
    expect(await ask(router, CHAT2, P2, "归属不可判定不应送达")).toMatchObject(acpFailure("acp_agent_personal", "faux2"))
    expect(pids(w, "faux2")).toEqual([])

    w.registry.isAdminOwner = ownerId => ownerId === 1
    expect(echo(await ask(router, CHAT2, P2, "管理员助手恢复")).agent).toBe("faux2")
  })

  it("legacy acp-agents.json 不再作为登记来源：只有旧文件时仍按未登记拒绝", async () => {
    const w = world({ registry: "missing" })
    const { router } = open(w)
    writeFileSync(path.join(path.dirname(w.workspaceFile), ACP_REGISTRY_FILE), JSON.stringify({
      version: 1,
      agents: [{ id: "faux", name: "旧本机助手", command: process.execPath, args: [FIXTURE], cwd: w.dir }],
    }), "utf8")

    expect(w.registry.catalog()).toMatchObject({ status: "missing" })
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux", error: "acp_agent_not_registered" })
    expect(await ask(router, CHAT1, P1, "旧登记不应生效")).toMatchObject(acpFailure("acp_agent_not_registered"))
    expect(pids(w, "faux")).toEqual([])
  })

  it("角色不满足绑定条件（绕过校验写入的策略）：acp_role_not_supported，不启动 Agent", async () => {
    const w = world()
    const { router } = open(w)
    const policy = w.policy.save(rawPolicy())
    // 手工编辑绕过了保存校验：给游客角色绑定了 ACP（保存口径下游客必须零能力）
    w.policy.current = {
      ...policy,
      people: { ...policy.people, [P1]: "guest" },
      roles: { ...policy.roles, guest: { name: "游客", agentId: "faux", push: NO_PUSH, capabilities: { agent: true, behaviorPrompt: "" } } },
    }

    expect(await ask(router, CHAT1, P1, "问题")).toMatchObject(acpFailure("acp_role_not_supported"))
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux", error: "acp_role_not_supported" })
    expect(pids(w, "faux")).toEqual([])
  })

  it("Agent 启动失败、出错或崩溃：按 ACP 故障返回，失败的回合不留下会话", { timeout: 40_000 }, async () => {
    const w = world({ registry: ["faux"] })
    const { router } = open(w)

    w.launchFailures.add("faux")
    expect(await ask(router, CHAT1, P1, "问题"), "注入启动计划拒绝拉起").toMatchObject(acpFailure("acp_spawn_failed"))
    expect(router.hasSession(CHAT1)).toBe(false)

    w.launchFailures.delete("faux")
    expect(await ask(router, CHAT1, P1, "出错了 [[rpc_error]]"), "Agent 返回错误").toMatchObject(acpFailure("acp_agent_error", "faux", true))
    expect(await ask(router, CHAT1, P1, "崩溃 [[crash]]"), "Agent 进程崩溃").toMatchObject(acpFailure("acp_transport_offline", "faux", true))
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])

    // Agent 恢复后照常使用
    const ok = echo(await ask(router, CHAT1, P1, "恢复后"))
    expect(ok.agent).toBe("faux")
  })

  it("关闭路由器：在途回合按 closed 结束，之后任何请求（含匿名一次性调用）都拒绝", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const kept = echo(await ask(router, CHAT1, P1, "问题"))
    const pending = ask(router, CHAT2, P2, "慢问题 [[hold:close]]", { timeoutSec: 8 })
    const turn = await promptWith(w, "faux", "hold:close")

    router.close()
    expect(await pending).toMatchObject(acpFailure("closed", "faux", true))
    await until(() => exited(w, "faux", kept.pid) && exited(w, "faux", turn.pid), "关闭后 Agent 进程全部退出")
    expect(methodsOf(w, "faux", turn.pid)).toContain("session/cancel")
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])

    // 关闭是幂等的，之后不再启动任何进程
    router.close()
    expect(await ask(router, CHAT1, P1, "问题")).toMatchObject({ ok: false, error: "closed", text: "", accepted: false, meta: { backend: "none" } })
    expect(await router.askOnce("路由", { timeoutSec: 5, requesterId: P1, source: source(DM1) })).toMatchObject({ ok: false, error: "closed", accepted: false })
    expect(await router.askOnce("路由", { timeoutSec: 5 })).toMatchObject({ ok: false, error: "closed", accepted: false })
    expect(pids(w, "faux")).toHaveLength(2)
  })

  it("只把 end_turn / max_tokens 当作完成：未完成或空输出的回合不保留会话", { timeout: 60_000 }, async () => {
    const w = world()
    const { router } = open(w)

    expect(await ask(router, CHAT1, P1, "自己取消 [[stop:cancelled]]")).toMatchObject(acpFailure("aborted", "faux", true))
    expect(await ask(router, CHAT1, P1, "异常结束 [[stop:weird_reason]]")).toMatchObject(acpFailure("acp_prompt_incomplete", "faux", true))
    expect(await ask(router, CHAT1, P1, "没有输出 [[empty]]")).toMatchObject(acpFailure("empty_output", "faux", true))
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])

    const limited = await ask(router, CHAT1, P1, "到上限 [[stop:max_tokens]]")
    expect(limited).toMatchObject({ ok: true, accepted: true, meta: { backend: "acp", agentId: "faux", stopReason: "max_tokens" } })
    const kept = echo(limited)
    expect((echo(await ask(router, CHAT1, P1, "续用"))).sessionId).toBe(kept.sessionId)

    // 已有会话上的空输出同样不保留：无法区分会话是否还有效
    expect(await ask(router, CHAT1, P1, "空输出 [[empty]]")).toMatchObject(acpFailure("empty_output", "faux", true))
    expect(router.hasSession(CHAT1)).toBe(false)
    await until(() => exited(w, "faux", kept.pid), "空输出后 Agent 进程被关闭")
  })
})

describe("AcpAgentRouter：来源槽隔离与同槽复用", () => {
  it("同一来源槽复用同一进程与同一会话；Agent 只按工作区启动", async () => {
    const w = world()
    const { router } = open(w)
    // 只存在于宿主进程环境里的探针变量：路由层不得把它带给 Agent。
    process.env.SMBOT_ROUTER_HOST_PROBE = "host-only-value"
    try {
      const first = echo(await ask(router, CHAT1, P1, "第一问"))
      const second = echo(await ask(router, CHAT1, P1, "第二问"))

      expect(second.pid).toBe(first.pid)
      expect(second.sessionId).toBe(first.sessionId)
      expect(pids(w, "faux")).toEqual([first.pid])
      expect(methodsOf(w, "faux", first.pid)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
      expect(second.text).toBe(`【角色行为要求】\n${BEHAVIOR}\n\n第二问`)
      expect(router.hasSession(CHAT1)).toBe(true)
      expect(router.sessionAge(CHAT1)).toBe(0)
      // 健康状态来自存活的 Agent 进程
      expect(router.health()).toBe(true)
      expect(acpRows(w)).toEqual([{ conv_key: CHAT1, person: P1, agent_id: "faux" }])

      // 启动参数与环境变量就是工作区里的那一项，路由层没有附加任何内容。
      // 操作系统自身会向子进程注入 PATH、TEMP 等变量，它们不经过路由层：
      // 所以只断言登记的键到达、宿主独有的键没有出现。
      const ready = entries(w, "faux").find((e) => e.__event === "ready")
      expect(ready).toMatchObject({ argv: [], envKeys: expect.arrayContaining(["FAUX_ACP_CONTROL", "FAUX_ACP_LABEL", "FAUX_ACP_LOG"]) })
      expect(ready?.envKeys).not.toContain("SMBOT_ROUTER_HOST_PROBE")
      expect(realpathSync(ready?.script as string)).toBe(realpathSync(FIXTURE))
      expect(realpathSync(ready?.cwd as string)).toBe(realpathSync(w.dir))
    } finally {
      delete process.env.SMBOT_ROUTER_HOST_PROBE
    }
  })

  it("角色没有行为提示时，送达 Agent 的就是问题原文", async () => {
    const w = world()
    const { router } = open(w)
    w.policy.save(rawPolicy({ roles: { reviewer: boundRole("faux", "") } }))
    const reply = echo(await ask(router, CHAT1, P1, "只有问题"))
    expect(reply.text).toBe("只有问题")
  })

  it("群、用户、场景、话题各占独立来源槽：互不共用进程与会话，同槽再次使用仍然复用", { timeout: 60_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const cases: Array<[string, string]> = [
      [CHAT1, P1], // 私聊
      [CHAT2, P2], // 另一个人
      [slot("chat", G1P1), P1], // 同一个人在群里的会话
      [slot("chat", `group_${G2}_${P1}`), P1], // 同一个人在另一个群
      [slot("log", G1P1, "internal", "t2"), P1], // 场景、层级、话题都不同
      [slot("chitchat", DM1), P1], // 同一来源的另一个场景
      [slot("chat", DM1, "public", "t1"), P1], // 同一来源的另一个话题
    ]
    const seen = new Map<string, Echo>()
    for (const [key, who] of cases) {
      const reply = echo(await ask(router, key, who, `问题 ${key}`))
      expect(reply.text, key).toBe(`【角色行为要求】\n${BEHAVIOR}\n\n问题 ${key}`)
      seen.set(key, reply)
    }
    const replies = [...seen.values()]
    expect(new Set(replies.map((r) => r.pid)).size).toBe(cases.length)
    expect(new Set(replies.map((r) => r.sessionId)).size).toBe(cases.length)

    for (const [key, who] of cases) {
      const again = echo(await ask(router, key, who, "再问"))
      expect(again.pid, key).toBe(seen.get(key)!.pid)
      expect(again.sessionId, key).toBe(seen.get(key)!.sessionId)
    }
    expect(pids(w, "faux")).toHaveLength(cases.length)
    expect(acpRows(w).map((row) => row.conv_key).sort()).toEqual(cases.map(([key]) => key).sort())
  })

  it("来源与工号、会话槽不一致：acp_source_required，不排队、不启动 Agent", async () => {
    const w = world()
    const { router } = open(w)
    // [说明, 会话槽, 工号, 来源]
    const cases: Array<[string, string, string | undefined, AgentSource | null | undefined]> = [
      ["工号与来源不一致", CHAT1, P2, source(DM1)],
      ["缺少工号", CHAT1, undefined, source(DM1)],
      ["槽位属于别人的私聊", CHAT2, P1, source(DM1)],
      ["槽位是同群另一个人的", slot("chat", `group_${G1}_${P2}`), P1, source(G1P1)],
      ["槽位是另一个群的", slot("chat", `group_${G2}_${P1}`), P1, source(G1P1)],
      ["层级与来源不一致", slot("chat", G1P1, "internal"), P1, source(G1P1)],
      ["不能交给 Agent 的场景", slot("teamwork", DM1), P1, source(DM1)],
      ["系统场景", slot("sched", DM1), P1, source(DM1)],
      ["话题槽非法", slot("chat", DM1, "public", "x1"), P1, source(DM1)],
      ["话题编号从 1 开始", slot("chat", DM1, "public", "t0"), P1, source(DM1)],
      ["裸会话键", DM1, P1, source(DM1)],
      ["段数不足", `chat|${DM1}|public`, P1, source(DM1)],
      ["段数过多", `${CHAT1}|x`, P1, source(DM1)],
      ["旧键来源", CHAT1, P1, source(`p:${P1}`)],
      ["群级旧键来源", slot("chat", `group_${G1}`), P1, source(`g:${G1}`)],
      ["来源不是规范写法", CHAT1, P1, source(`DM_${P1}`)],
      ["缺少来源", CHAT1, P1, null],
    ]

    for (const [why, chatKey, requesterId, src] of cases) {
      const res = await ask(router, chatKey, requesterId, "问题", { source: src })
      expect(res, why).toMatchObject(acpFailure("acp_source_required"))
    }
    // 工号无效时按未授权处理
    expect(await ask(router, CHAT1, "not-an-id", "问题", { source: source(DM1) }), "工号无效").toMatchObject({ ok: false, error: "access_denied", accepted: false })

    expect(pids(w, "faux")).toEqual([])
    expect(w.gate.running).toBe(0)
    expect(acpRows(w)).toEqual([])
    expect(router.hasSession(CHAT1)).toBe(false)
  })

  it("同一来源槽上同时到达的两次请求依次执行，共用同一个进程与会话", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const [first, second] = await Promise.all([ask(router, CHAT1, P1, "先到"), ask(router, CHAT1, P1, "后到")])

    const a = echo(first)
    const b = echo(second)
    expect(a.pid).toBe(b.pid)
    expect(a.sessionId).toBe(b.sessionId)
    expect(pids(w, "faux")).toEqual([a.pid])
    expect(methodsOf(w, "faux", a.pid)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
    // 按到达顺序依次送达，每轮只带自己的问题（前面是角色行为提示）
    const sent = entries(w, "faux").filter((e) => e.method === "session/prompt").map((e) => promptText(e).slice(-2))
    expect(sent).toEqual(["先到", "后到"])
    expect(acpRows(w)).toHaveLength(1)
  })

  it("同槽复用不依赖建立会话那一轮的来源：上一轮结束后其 signal 才被取消，会话照常续用", async () => {
    const w = world()
    const { router } = open(w)
    // 来源的 signal 只属于发起它的那一次调用。调用结束后这个 signal 仍可能被作废——
    // 例如入站编排处理追加消息时会废弃上一轮的 signal——而上一轮此时早已正常结束。
    const firstRun = new AbortController()
    const first = echo(await ask(router, CHAT1, P1, "第一问", { signal: firstRun.signal }))
    firstRun.abort()

    expect(router.hasSession(CHAT1), "上一轮的 signal 被作废不影响已有会话").toBe(true)
    const second = echo(await ask(router, CHAT1, P1, "追加的问题"))
    expect(second.sessionId).toBe(first.sessionId)
    expect(pids(w, "faux")).toHaveLength(1)

    // 上一轮的来源事后不再获准，同样只约束它自己那一轮
    const state = { ok: true }
    const third = echo(await ask(router, CHAT1, P1, "第三问", { allowed: () => state.ok }))
    state.ok = false
    expect(router.hasSession(CHAT1)).toBe(true)
    expect((echo(await ask(router, CHAT1, P1, "第四问"))).sessionId).toBe(third.sessionId)
    expect(pids(w, "faux")).toHaveLength(1)
  })
})

describe("AcpAgentRouter：排队与执行中的撤权、换绑、工作区更新", () => {
  /**
   * 并发闸只有一个槽：先让一个人的回合占住它，之后的请求只能排队。
   * 返回占槽的那次调用（它要等测试放行才结束）。不能从 async 函数直接返回这个 Promise：
   * async 函数会把它展开，调用方就会等到占槽的回合自己结束。
   */
  async function occupy(w: World, router: AcpAgentRouter): Promise<{ holder: Promise<AgentResult> }> {
    const holder = ask(router, CHAT1, P1, "占用并发槽 [[hold:slot]]", { timeoutSec: 30 })
    await promptWith(w, "faux", "hold:slot")
    return { holder }
  }

  it("排队中撤权：被撤权者的排队请求立即以 acp_authorization_changed 退出队列，不启动 Agent；其他人的回合不受影响", { timeout: 30_000 }, async () => {
    const w = world({ gate: new ConcurrencyGate(1) })
    const { router } = open(w)
    // 不带版本号的策略（直接编辑配置文件的口径）：只有本人的指派或角色内容变化才改变授权指纹
    w.policy.save(rawPolicy(), { generation: false })
    const { holder } = await occupy(w, router)

    const queued = ask(router, CHAT2, P2, "排队中的问题", { timeoutSec: 5 })
    await tick()
    w.policy.save(rawPolicy({ people: { [P1]: "reviewer", [ADMIN]: "admin" } }), { generation: false })
    // 没有放行占槽的回合：排队的请求只能靠撤权检测结束（等待上限是它自己的 5 秒）
    expect(await queued).toMatchObject(acpFailure("acp_authorization_changed"))
    expect(pids(w, "faux")).toHaveLength(1)
    expect(methodsOf(w, "faux", pids(w, "faux")[0]!)).not.toContain("session/cancel")

    release(w, "slot")
    expect((await holder).ok).toBe(true)
    expect(router.hasSession(CHAT1)).toBe(true)
    // 被撤权的人之后再来：拒绝，且不启动 Agent
    expect(await ask(router, CHAT2, P2, "撤权后的问题")).toMatchObject({ ok: false, error: "access_denied", text: "", accepted: false, meta: { backend: "none" } })
    expect(pids(w, "faux")).toHaveLength(1)
  })

  it("带版本号的策略一经保存（后台保存的口径）：即使本人的指派没有变化，排队的请求与在途回合一律作废", { timeout: 30_000 }, async () => {
    const w = world({ gate: new ConcurrencyGate(1) })
    const { router } = open(w)
    const { holder } = await occupy(w, router)

    const queued = ask(router, CHAT2, P2, "排队中的问题", { timeoutSec: 5 })
    await tick()
    // 后台保存会给策略换一个新的 generation：所有人（包括指派没有变化的 P1）的授权指纹都随之变化，
    // 所以不只被移出的 P2，连 P1 占着并发槽的回合也一并作废。
    w.policy.save(rawPolicy({ people: { [P1]: "reviewer", [ADMIN]: "admin" } }))
    expect(await queued).toMatchObject(acpFailure("acp_authorization_changed"))
    expect(await holder).toMatchObject(acpFailure("acp_authorization_changed", "faux", true))
    expect(pids(w, "faux")).toHaveLength(1)
    expect(router.hasSession(CHAT1)).toBe(false)
  })

  it("排队中换绑：按旧绑定排队的请求作废；之后的请求走新 Agent", { timeout: 40_000 }, async () => {
    const w = world({ gate: new ConcurrencyGate(1) })
    const { router } = open(w)
    const roles = { reviewer: boundRole("faux"), writer: boundRole("faux2", ""), editor: boundRole("faux3", "") }
    putWorkspace(w, ["faux", "faux2", "faux3"].map((id) => agentEntry(w, id)))
    w.policy.save(rawPolicy({ roles, people: { [P1]: "reviewer", [P2]: "writer", [ADMIN]: "admin" } }), { generation: false })
    const { holder } = await occupy(w, router)

    const queued = ask(router, CHAT2, P2, "排队中的问题", { timeoutSec: 5 })
    await tick()
    w.policy.save(rawPolicy({ roles, people: { [P1]: "reviewer", [P2]: "editor", [ADMIN]: "admin" } }), { generation: false })
    // 作废的请求按它排队时的绑定报告（当时绑定的是 faux2）
    expect(await queued).toMatchObject(acpFailure("acp_authorization_changed", "faux2"))

    release(w, "slot")
    expect((await holder).ok).toBe(true)
    const next = echo(await ask(router, CHAT2, P2, "换绑后的问题"))
    expect(next.agent).toBe("faux3")
    expect(pids(w, "faux")).toHaveLength(1)
    expect(pids(w, "faux2")).toEqual([])
    expect(pids(w, "faux3")).toEqual([next.pid])
  })

  it("执行中撤权（移出名单 / 加入黑名单）：结果不交付，会话与元数据一并丢弃，Agent 收到取消", { timeout: 60_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const revocations: Array<[string, () => void]> = [
      ["移出名单", () => { w.policy.save(rawPolicy({ people: { [P2]: "reviewer", [ADMIN]: "admin" } })) }],
      ["加入黑名单", () => { w.policy.save(rawPolicy({ blocked: [P1] })) }],
    ]
    const used: number[] = []
    for (const [why, revoke] of revocations) {
      w.policy.save(rawPolicy()) // 恢复授权：每次保存都是新的授权版本
      const warm = echo(await ask(router, CHAT1, P1, "先建立会话"))
      used.push(warm.pid)
      const pending = ask(router, CHAT1, P1, "慢问题 [[hold:revoke]]", { timeoutSec: 8 })
      await until(() => promptsBy(w, "faux", warm.pid).length === 2, `${why}：在途 prompt 已送达`)

      revoke()
      const res = await pending // 不放行：在途请求只能靠撤权检测结束
      expect(res, why).toMatchObject(acpFailure("acp_authorization_changed", "faux", true))
      expect(router.hasSession(CHAT1), why).toBe(false)
      expect(acpRows(w), why).toEqual([])
      await until(() => exited(w, "faux", warm.pid), `${why}：Agent 进程退出`)
      expect(methodsOf(w, "faux", warm.pid), why).toEqual(["initialize", "session/new", "session/prompt", "session/prompt", "session/cancel"])
    }

    // 恢复授权后重新提问：是新进程、新会话
    w.policy.save(rawPolicy())
    const after = echo(await ask(router, CHAT1, P1, "恢复授权后"))
    expect(used).not.toContain(after.pid)
  })

  it("执行中撤权（空闲时）：后台巡检随即回收该人员的 Agent 进程", async () => {
    const w = world()
    const { router } = open(w)
    const warm = echo(await ask(router, CHAT1, P1, "问题"))
    w.policy.save(rawPolicy({ blocked: [P1] }))
    w.clock.now += 2 // 巡检按注入的时钟每秒整理一次空闲会话
    // 不调用任何会话查询：仅靠路由器的周期巡检
    await until(() => exited(w, "faux", warm.pid), "撤权后空闲的 Agent 进程被回收")
    expect(acpRows(w)).toEqual([])
  })

  it("执行中换绑：在途回合作废、旧会话丢弃；之后的请求交给新 Agent", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const warm = echo(await ask(router, CHAT1, P1, "先建立会话"))
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:rebind]]", { timeoutSec: 8 })
    await until(() => promptsBy(w, "faux", warm.pid).length === 2, "在途 prompt 已送达")

    w.policy.save(rawPolicy({ roles: { reviewer: boundRole("faux2") } }))
    expect(await pending).toMatchObject(acpFailure("acp_authorization_changed", "faux", true))
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux2" })

    const next = echo(await ask(router, CHAT1, P1, "换绑后的问题"))
    expect(next.agent).toBe("faux2")
    expect(pids(w, "faux")).toEqual([warm.pid])
    expect(acpRows(w)).toEqual([{ conv_key: CHAT1, person: P1, agent_id: "faux2" }])
  })

  it("执行中工作区内容更新：在途回合作废；之后不复用更新前的会话", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const warm = echo(await ask(router, CHAT1, P1, "先建立会话"))
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:registry]]", { timeoutSec: 8 })
    await until(() => promptsBy(w, "faux", warm.pid).length === 2, "在途 prompt 已送达")

    putWorkspace(w, [agentEntry(w, "faux", { name: "合成 Agent faux（热更新）" }), agentEntry(w, "faux2")])
    expect(await pending).toMatchObject(acpFailure("acp_authorization_changed", "faux", true))
    expect(router.hasSession(CHAT1)).toBe(false)

    const next = echo(await ask(router, CHAT1, P1, "工作区更新后"))
    expect(next.agent).toBe("faux")
    expect(next.pid).not.toBe(warm.pid)
    expect(pids(w, "faux")).toHaveLength(2)
  })

  it("执行中来源取消或超时：按 aborted / timeout 结束，不交付文本，会话不复用", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const ctrl = new AbortController()
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:cancel]]", { timeoutSec: 8, signal: ctrl.signal })
    const turn = await promptWith(w, "faux", "hold:cancel")
    ctrl.abort()
    expect(await pending).toMatchObject(acpFailure("aborted", "faux", true))
    await until(() => exited(w, "faux", turn.pid), "取消后 Agent 进程退出")
    expect(methodsOf(w, "faux", turn.pid)).toEqual(["initialize", "session/new", "session/prompt", "session/cancel"])
    expect(router.hasSession(CHAT1)).toBe(false)

    // 执行超时：时限覆盖握手与等待，所以留出进程启动的余量，再确认 prompt 确实送达后才超时
    const slow = ask(router, CHAT1, P1, "很慢的问题 [[hold:timeout]]", { timeoutSec: 4 })
    const second = await promptWith(w, "faux", "hold:timeout")
    expect(await slow).toMatchObject(acpFailure("timeout", "faux", true))
    await until(() => exited(w, "faux", second.pid), "超时后 Agent 进程退出")
    expect(methodsOf(w, "faux", second.pid)).toEqual(["initialize", "session/new", "session/prompt", "session/cancel"])

    // 入口处已取消的请求同样按取消报告，什么也不启动
    const early = new AbortController()
    early.abort()
    expect(await ask(router, CHAT1, P1, "问题", { signal: early.signal })).toMatchObject(acpFailure("aborted"))
    expect(await router.askOnce("路由", { timeoutSec: 5, requesterId: P1, source: source(DM1, { signal: early.signal }) }))
      .toMatchObject(acpFailure("aborted"))

    // 授权与登记都没有变化：下一次使用照常建立新会话
    const next = echo(await ask(router, CHAT1, P1, "再问"))
    expect(next.pid).not.toBe(turn.pid)
    expect(next.pid).not.toBe(second.pid)
    expect(acpRows(w)).toEqual([{ conv_key: CHAT1, person: P1, agent_id: "faux" }])
  })

  it("排队超时：等不到并发槽的请求按 queue_timeout 结束，不启动 Agent；让出后各槽位照常执行", { timeout: 30_000 }, async () => {
    const w = world({ gate: new ConcurrencyGate(1) })
    const { router } = open(w)
    const { holder } = await occupy(w, router)
    const holderPid = pids(w, "faux")[0]!

    // 另一个来源槽的请求在等全局并发槽
    expect(await ask(router, CHAT2, P2, "排队中的问题", { timeoutSec: 1 })).toMatchObject(acpFailure("queue_timeout"))
    // 同一来源槽上的请求排在本槽正在执行的回合后面，等不到同样结束
    expect(await ask(router, CHAT1, P1, "同槽排队", { timeoutSec: 1 })).toMatchObject(acpFailure("queue_timeout"))
    expect(pids(w, "faux")).toEqual([holderPid])

    release(w, "slot")
    expect((await holder).ok).toBe(true)
    // 让出之后：原槽位续用已有会话，另一个来源槽新建会话
    const again = echo(await ask(router, CHAT1, P1, "同槽继续"))
    expect(again.pid).toBe(holderPid)
    const next = echo(await ask(router, CHAT2, P2, "让出并发槽后"))
    expect(next.pid).not.toBe(holderPid)
    expect(pids(w, "faux")).toHaveLength(2)
  })
})

describe("AcpAgentRouter：换回原绑定不复用旧会话", () => {
  it("换绑到另一个 Agent 后换回：不复用换绑前的进程与会话；路由复核一旦失效不再恢复", { timeout: 60_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const before = echo(await ask(router, CHAT1, P1, "换绑前"))
    const route = router.captureRoute(P1)
    expect(route()).toBe(true)

    w.policy.save(rawPolicy({ roles: { reviewer: boundRole("faux2") } }))
    expect(route()).toBe(false)
    expect(router.hasSession(CHAT1)).toBe(false)
    const other = echo(await ask(router, CHAT1, P1, "换绑后"))
    expect(other.agent).toBe("faux2")
    await until(() => exited(w, "faux", before.pid), "换绑前的 Agent 进程被关闭")
    expect(methodsOf(w, "faux", before.pid)).toEqual(["initialize", "session/new", "session/prompt"])

    w.policy.save(rawPolicy()) // 换回原 Agent
    const back = echo(await ask(router, CHAT1, P1, "换回后"))
    expect(back.agent).toBe("faux")
    expect(back.pid).not.toBe(before.pid)
    expect(back.sessionId).not.toBe(before.sessionId)
    expect(acpRows(w)).toEqual([{ conv_key: CHAT1, person: P1, agent_id: "faux" }])
    // 换绑前的路由复核已失效：即使换回原绑定，也由新的一轮重新取路由
    expect(route()).toBe(false)
    expect(router.captureRoute(P1)()).toBe(true)
  })

  it("解除绑定期间拒绝使用；重新绑定后不复用解除绑定前的 Agent 会话", { timeout: 40_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const before = echo(await ask(router, CHAT1, P1, "解除绑定前"))

    w.policy.save(rawPolicy({ roles: { reviewer: boundRole() } }))
    expect(router.routeInfo(P1)).toEqual({ backend: "denied", reason: "acp_agent_unbound" })
    expect(await ask(router, CHAT1, P1, "不绑定期间")).toMatchObject({ ok: false, error: "acp_agent_unbound", text: "", accepted: false, meta: { backend: "none" } })
    expect(router.hasSession(CHAT1)).toBe(false)
    w.clock.now += 2 // 巡检按注入的时钟每秒整理一次空闲会话
    await until(() => exited(w, "faux", before.pid), "解绑后旧 Agent 进程被回收")

    w.policy.save(rawPolicy()) // 重新绑定
    const back = echo(await ask(router, CHAT1, P1, "重新绑定后"))
    expect(back.pid).not.toBe(before.pid)
    expect(back.sessionId).not.toBe(before.sessionId)
    expect(pids(w, "faux")).toHaveLength(2)
  })

  it("工作区改掉又改回原样：每次替换都是新的一代，不复用替换前的会话", { timeout: 40_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const original = agentEntry(w, "faux")
    const first = echo(await ask(router, CHAT1, P1, "替换前"))

    putWorkspace(w, [{ ...original, name: "合成 Agent（改名）" }]) // 只改名称，启动方式不变
    const second = echo(await ask(router, CHAT1, P1, "替换后"))
    expect(second.pid).not.toBe(first.pid)

    putWorkspace(w, [original]) // 改回原样
    const third = echo(await ask(router, CHAT1, P1, "改回后"))
    expect([first.pid, second.pid]).not.toContain(third.pid)
    expect(new Set([first.sessionId, second.sessionId, third.sessionId]).size).toBe(3)
    expect(pids(w, "faux")).toHaveLength(3)
  })

  it("路由复核：工作区或授权变化后失效且不恢复；未绑定人员的拒绝路由不受工作区与授权代次影响", async () => {
    const w = world()
    const { router } = open(w)
    const acpRoute = router.captureRoute(P1)
    const deniedRoute = router.captureRoute(ADMIN)

    // 工作区：同内容重写不换代；实际内容变化、缺失、无法解析、恢复都让已有复核失效。
    putWorkspace(w, [agentEntry(w, "faux"), agentEntry(w, "faux2")])
    expect(acpRoute()).toBe(true)
    putWorkspace(w, [agentEntry(w, "faux", { name: "合成 Agent faux（路由热更新）" }), agentEntry(w, "faux2")])
    expect(acpRoute()).toBe(false)
    const afterReplace = router.captureRoute(P1)
    rmSync(w.workspaceFile)
    expect(afterReplace()).toBe(false)
    writeWorkspace(w, "{broken")
    const whileBroken = router.captureRoute(P1)
    expect(whileBroken()).toBe(true) // 登记不可用期间路由没有再变：仍指向该 Agent，只是没有可用的登记项
    putWorkspace(w, [agentEntry(w, "faux"), agentEntry(w, "faux2")])
    expect(whileBroken()).toBe(false)
    expect(router.captureRoute(P1)()).toBe(true)
    expect(deniedRoute()).toBe(true) // 未绑定人员的拒绝路由与工作区无关

    // 授权：拉黑、解除绑定都让复核失效，且不因之后的保存而恢复
    w.policy.save(rawPolicy({ blocked: [P1] }))
    const blocked = router.captureRoute(P1)
    expect(blocked()).toBe(true)
    w.policy.save(rawPolicy({ roles: { reviewer: boundRole() } }))
    expect(blocked()).toBe(false)
    expect(router.captureRoute(P1)()).toBe(true)

    // 每次策略保存都换一代授权：已绑定人员的复核失效，由新的一轮重新取路由；
    // 拒绝路由（denied）不含授权指纹，代次变化不影响它。
    w.policy.save(rawPolicy())
    expect(acpRoute()).toBe(false)
    expect(router.captureRoute(P1)()).toBe(true)
    expect(deniedRoute()).toBe(true)
    expect(router.captureRoute(ADMIN)()).toBe(true)

    // 路由器关闭后，所有路由复核失效
    router.close()
    expect(router.captureRoute(ADMIN)()).toBe(false)
  })
})

describe("AcpAgentRouter：显式重置", () => {
  it("重置会话槽：结束 Agent 进程、清掉元数据；下一次使用重新建立", async () => {
    const w = world()
    const { router } = open(w)
    const first = echo(await ask(router, CHAT1, P1, "问题"))
    expect(router.hasSession(CHAT1)).toBe(true)

    router.dropSession(CHAT1)
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])
    await until(() => exited(w, "faux", first.pid), "重置后 Agent 进程退出")
    expect(methodsOf(w, "faux", first.pid)).toEqual(["initialize", "session/new", "session/prompt"])

    const next = echo(await ask(router, CHAT1, P1, "重置后"))
    expect(next.pid).not.toBe(first.pid)
    expect(next.sessionId).not.toBe(first.sessionId)
  })

  it("重置在途回合：按 aborted 结束且不交付，Agent 收到取消", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:reset]]", { timeoutSec: 8 })
    const turn = await promptWith(w, "faux", "hold:reset")

    router.dropSession(CHAT1)
    expect(await pending).toMatchObject(acpFailure("aborted", "faux", true))
    await until(() => exited(w, "faux", turn.pid), "重置后 Agent 进程退出")
    expect(methodsOf(w, "faux", turn.pid)).toEqual(["initialize", "session/new", "session/prompt", "session/cancel"])
    expect(acpRows(w)).toEqual([])
  })

  it("按来源重置：该来源的全部场景与话题槽一并重置，其他来源不受影响", { timeout: 60_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const mine: Array<[string, string]> = [[CHAT1, P1], [slot("log", DM1), P1], [slot("chat", DM1, "public", "t1"), P1]]
    const theirs: Array<[string, string]> = [[CHAT2, P2], [slot("chat", G1P1), P1]]
    const before = new Map<string, Echo>()
    for (const [key, who] of [...mine, ...theirs]) before.set(key, echo(await ask(router, key, who, "问题")))
    expect(acpRows(w)).toHaveLength(mine.length + theirs.length)

    router.dropConversation(DM1)

    for (const [key] of mine) {
      expect(router.hasSession(key), key).toBe(false)
      await until(() => exited(w, "faux", before.get(key)!.pid), `${key} 的 Agent 进程退出`)
    }
    for (const [key] of theirs) {
      expect(router.hasSession(key), key).toBe(true)
      expect(exited(w, "faux", before.get(key)!.pid), key).toBe(false)
    }
    expect(acpRows(w).map((row) => row.conv_key).sort()).toEqual(theirs.map(([key]) => key).sort())

    // 该来源下一次使用：各槽位都是新会话；其他来源照常续用
    for (const [key, who] of mine) {
      const next = echo(await ask(router, key, who, "重置后"))
      expect(next.pid, key).not.toBe(before.get(key)!.pid)
    }
    for (const [key, who] of theirs) {
      const again = echo(await ask(router, key, who, "继续"))
      expect(again.sessionId, key).toBe(before.get(key)!.sessionId)
    }
  })

  it("按来源重置在途回合：只中止该来源的回合，其他来源的回合不受影响", { timeout: 40_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const mine = ask(router, CHAT1, P1, "我的慢问题 [[hold:mine]]", { timeoutSec: 8 })
    const theirs = ask(router, CHAT2, P2, "别人的慢问题 [[hold:theirs]]", { timeoutSec: 8 })
    const [myTurn, theirTurn] = await Promise.all([promptWith(w, "faux", "hold:mine"), promptWith(w, "faux", "hold:theirs")])
    expect(myTurn.pid).not.toBe(theirTurn.pid)

    router.dropConversation(DM1)
    expect(await mine).toMatchObject(acpFailure("aborted", "faux", true))
    expect(exited(w, "faux", theirTurn.pid)).toBe(false)

    release(w, "theirs")
    expect((await theirs).ok).toBe(true)
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(router.hasSession(CHAT2)).toBe(true)
    expect(methodsOf(w, "faux", myTurn.pid)).toContain("session/cancel")
    expect(methodsOf(w, "faux", theirTurn.pid)).not.toContain("session/cancel")
  })

  it("非规范的来源键不重置任何会话", async () => {
    const w = world()
    const { router } = open(w)
    const keys = [CHAT1, slot("log", DM1)]
    for (const key of keys) await ask(router, key, P1, "问题")
    // "public" / "internal" 是层级名；若按子串匹配会误删所有人的会话
    const bad = ["", "p:x", `g:${G1}`, `group_${G1}`, DM1.toUpperCase(), ` ${DM1}`, "public", "internal", "a|b", ...keys]
    for (const key of bad) expect(() => router.dropConversation(key), JSON.stringify(key)).not.toThrow()

    for (const key of keys) expect(router.hasSession(key), key).toBe(true)
    expect(acpRows(w)).toHaveLength(keys.length)
    expect(pids(w, "faux").every((pid) => !exited(w, "faux", pid))).toBe(true)
  })
})

describe("AcpAgentRouter：冷启动与回收", () => {
  /** 上一进程留下的列表元数据：行还在会话库里，但没有任何进程或内存会话与之对应。 */
  function leftover(store: AgentSessionStore, rows: Array<[string, string]>): void {
    for (const [key, person] of rows) {
      store.setAcpSession({ key, person, agentId: "faux", grantFingerprint: "previous-grant", configFingerprint: "previous-config" })
    }
  }

  it("冷启动：上一进程留下的会话元数据只用于列表，不用于恢复会话", { timeout: 30_000 }, async () => {
    const w = world()
    const previous = open(w)
    leftover(previous.store, [[CHAT1, P1]])
    await shutdown(w) // 这些行不属于任何内存会话：路由器正常关闭时不会动它们

    const current = open(w) // 同一会话库上的新进程：人员、角色、Agent 都没有变化
    expect(acpRows(w)).toEqual([{ conv_key: CHAT1, person: P1, agent_id: "faux" }]) // 列表元数据仍在
    expect(current.router.hasSession(CHAT1)).toBe(false) // 但不代表有可续用的会话
    expect(current.router.sessionAge(CHAT1)).toBe(Number.POSITIVE_INFINITY)

    const fresh = echo(await ask(current.router, CHAT1, P1, "新进程的问题"))
    expect(fresh.sessionId).not.toBe("s-previous-process")
    expect(methodsOf(w, "faux", fresh.pid)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(acpRows(w)).toHaveLength(1)
  })

  it("冷启动后显式重置：同样清掉该槽位、该来源遗留的会话元数据", { timeout: 30_000 }, async () => {
    const w = world()
    const previous = open(w)
    leftover(previous.store, [[CHAT1, P1], [slot("log", DM1), P1], [CHAT2, P2]])
    await shutdown(w)

    const { router } = open(w)
    expect(acpRows(w)).toHaveLength(3)
    router.dropSession(CHAT1)
    expect(acpRows(w).map((row) => row.conv_key).sort()).toEqual([slot("log", DM1), CHAT2].sort())

    router.dropConversation(DM1)
    expect(acpRows(w).map((row) => row.conv_key)).toEqual([CHAT2])
    // 非规范的来源键不清理任何元数据
    router.dropConversation("public")
    router.dropConversation(`g:${G1}`)
    expect(acpRows(w).map((row) => row.conv_key)).toEqual([CHAT2])

    // 重置后照常建立新会话
    const next = echo(await ask(router, CHAT1, P1, "重置后"))
    expect(next.text).toMatch(/重置后$/)
    expect(acpRows(w)).toHaveLength(2)
  })

  it("空闲超过阈值后回收 Agent 进程并清掉元数据；未到阈值的会话保留", { timeout: 40_000 }, async () => {
    const w = world()
    w.idleSec.value = 100
    const { router } = open(w)
    const first = echo(await ask(router, CHAT1, P1, "问题"))
    const second = echo(await ask(router, CHAT2, P2, "问题"))

    const start = w.clock.now
    // 巡检每 100ms 一次、按注入的时钟判断空闲：只前进 50 秒（未到阈值），等几轮巡检过后会话仍在
    w.clock.now = start + 50
    await tick(400)
    expect(router.hasSession(CHAT1)).toBe(true)
    expect(router.hasSession(CHAT2)).toBe(true)
    expect(acpRows(w)).toHaveLength(2)
    expect(pids(w, "faux").some((pid) => exited(w, "faux", pid))).toBe(false)

    w.clock.now = start + 101
    await until(() => !router.hasSession(CHAT1) && !router.hasSession(CHAT2), "空闲超时的会话被回收")
    await until(() => exited(w, "faux", first.pid) && exited(w, "faux", second.pid), "回收后 Agent 进程退出")
    expect(acpRows(w)).toEqual([])
  })

  it("Agent 进程退出后会话随之失效：下一次使用重新建立进程与会话", { timeout: 30_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const first = echo(await ask(router, CHAT1, P1, "问题"))
    process.kill(first.pid)

    await until(() => !router.hasSession(CHAT1), "进程退出后会话失效")
    expect(acpRows(w)).toEqual([])
    const next = echo(await ask(router, CHAT1, P1, "进程退出后"))
    expect(next.pid).not.toBe(first.pid)
    expect(next.sessionId).not.toBe(first.sessionId)
  })
})

describe("AcpAgentRouter：机主登记助手的逐助手下线", () => {
  it("下线的登记助手每次路由都拒绝：acp_agent_offline，不启动进程；其他登记助手不受影响", { timeout: 40_000 }, async () => {
    const w = world()
    w.policy.save(rawPolicy({ people: { [P1]: "reviewer", [P2]: "writer", [ADMIN]: "admin" }, roles: { writer: boundRole("faux2") } }))
    const { router } = open(w)
    const fp = (id: string): string => w.registry.catalog().agents.get(id)!.fingerprint
    const warm2 = echo(await ask(router, CHAT2, P2, "faux2 会话"))
    const fp2 = fp("faux2")

    putOffline(w, ["faux"])
    // 公开快照仍含全部登记助手：下线只影响路由，不影响 ID 与名称的可见性。
    expect(w.registry.publicSnapshot().agents.map(({ id }) => id)).toEqual(["faux", "faux2"])
    expect(router.routeInfo(P1)).toEqual({ backend: "acp", agentId: "faux", error: "acp_agent_offline" })
    expect(await ask(router, CHAT1, P1, "不该送达的问题")).toMatchObject(acpFailure("acp_agent_offline"))
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(pids(w, "faux")).toEqual([])
    expect(acpRows(w).map((row) => row.agent_id)).toEqual(["faux2"])

    // 未下线的登记助手照常续用，指纹不变。
    expect(fp("faux2")).toBe(fp2)
    expect((echo(await ask(router, CHAT2, P2, "续用"))).sessionId).toBe(warm2.sessionId)
  })

  it("会话中的登记助手下线：在途回合按 acp_agent_offline 中止，进程退出；重新上线是新一代", { timeout: 60_000 }, async () => {
    const w = world()
    const { router } = open(w)
    const warm = echo(await ask(router, CHAT1, P1, "先建立会话"))
    const pending = ask(router, CHAT1, P1, "慢问题 [[hold:ws-offline]]", { timeoutSec: 8 })
    await until(() => promptsBy(w, "faux", warm.pid).length === 2, "在途 prompt 已送达")

    putOffline(w, ["faux"])
    expect(await pending).toMatchObject(acpFailure("acp_agent_offline", "faux", true))
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(acpRows(w)).toEqual([])
    await until(() => exited(w, "faux", warm.pid), "下线后 Agent 进程退出")
    expect(methodsOf(w, "faux", warm.pid)).toContain("session/cancel")

    // 重新上线不复用下线前的会话：新进程、新会话。
    putOffline(w, [])
    const back = echo(await ask(router, CHAT1, P1, "重新上线"))
    expect(back.pid).not.toBe(warm.pid)
    expect(back.sessionId).not.toBe(warm.sessionId)
  })
})

describe("AcpAgentRouter：节点流数已满（acp_host_busy）", () => {
  it("回收同一台电脑上最旧的空闲会话后重试；仍失败时返回 acp_host_busy", { timeout: 60_000 }, async () => {
    const w = world()
    // 两个助手绑定同一台电脑：新会话与该电脑上的空闲会话竞争同一个节点流上限。
    writeWorkspace(w, JSON.stringify({
      version: 3,
      hosts: [{ id: "shared-pc", ownerId: 1, name: "共享电脑", kind: "daemon", os: "windows" }],
      profiles: [
        { id: "faux", ownerId: 1, name: "合成 Agent faux", preset: "zcode", hostId: "shared-pc", cwd: "C:\\srv\\faux" },
        { id: "faux2", ownerId: 1, name: "合成 Agent faux2", preset: "zcode", hostId: "shared-pc", cwd: "C:\\srv\\faux2" },
      ],
    }, null, 2))
    w.policy.save(rawPolicy({ people: { [P1]: "writer", [P2]: "reviewer" }, roles: { writer: boundRole("faux"), reviewer: boundRole("faux2") } }))
    const { router } = open(w)

    const first = echo(await ask(router, CHAT1, P1, "第一台"))
    w.clock.now += 10
    const second = echo(await ask(router, CHAT2, P2, "第二台"))
    expect([first.agent, second.agent]).toEqual(["faux", "faux2"])
    expect(router.hasSession(CHAT1)).toBe(true)
    expect(router.hasSession(CHAT2)).toBe(true)

    // 新会话遇到 acp_host_busy：回收最旧的空闲会话（CHAT1）后重试成功。
    const THIRD = slot("chat", DM1, "public", "t2")
    w.busy.remaining = 1
    const third = echo(await ask(router, THIRD, P1, "第三台"))
    expect(w.busy.remaining).toBe(0)
    expect(router.hasSession(CHAT1)).toBe(false)
    expect(router.hasSession(CHAT2)).toBe(true)
    expect(router.hasSession(THIRD)).toBe(true)
    expect(third.text).toContain("第三台")

    // 连续两次都满：回收一个后仍失败，返回专用错误码。
    const FOURTH = slot("chat", DM2, "public", "t2")
    w.busy.remaining = 2
    expect(await ask(router, FOURTH, P2, "第四台")).toMatchObject(acpFailure(ACP_HOST_BUSY, "faux2"))
    expect(w.busy.remaining).toBe(0)
    expect(router.hasSession(CHAT2)).toBe(false)
    expect(router.hasSession(THIRD)).toBe(true)
  })
})
