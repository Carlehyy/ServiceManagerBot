/**
 * 角色绑定 v3 工作区（Windows Daemon 电脑）ACP Agent 后的严格消息链路（编排层端到端）。
 *
 * 全部使用临时运行目录与合成数据，不连接网关、模型服务、现网服务或 3111/4080：
 * - 真实 ConfigLoader + assembleBot（不注入 Agent）：ACP 是唯一后端，仅 registry 的 plan 注入 Node fake；
 * - ACP Agent 是本地假进程：多数用例用本文件写进临时目录的小脚本（进程号、会话 id、挂起与放行都可观测），
 *   分类超时与分类失败另用公用 fixtures/fake-acp.mjs 的 hang_prompt / agent_error 场景；
 * - 出站全部落在 OutboxTransport（内存）；策略、工作区文件、会话库与记录文件只写临时目录。
 *
 * 覆盖：
 * - 一轮里意图分类与问答都发给绑定的 ACP；分类每次用独立的临时会话，答疑会话跨轮复用；群聊同样走 ACP；
 * - 未绑定/未启用 Agent 的角色只回固定提示（无 FAQ、不拉起模型）；黑名单优先于绑定；
 * - 缺登记、超时、失败都回明确回执，绝不转成模型提示；
 * - 回合进行中（或出队之前）策略、绑定或登记变化：旧回合与旧消息不再回发，新请求按新绑定回复；
 *   分片发送途中换登记，后续分片不再发；
 * - 回合进行中追加消息：并入同一回合，重新分类并回答，仍走绑定的 ACP；
 * - 重置后新建会话（包括重置时旧回合仍在进行）；ACP 回合的轨迹记录后端与 Agent 标识，不落远端会话 id；
 * - 同一角色多会话话题：同角色不同人互不串；同用户话题切回（含切 main）保留上下文；
 *   /新话题 轮换满清掉被覆盖旧槽；session_topic_max 运行时与配置一致；/会话列表 只见本人话题。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { ACP_WORKSPACE_FILE } from "../src/agent/acp/workspace.js"
import { emptyAccessPolicy, type AccessRole } from "../src/acl/access-policy.js"
import { assembleBot, type Bot } from "../src/bot/assemble.js"
import type { ParsedInbound } from "../src/chat/messaging.js"
import { OutboxTransport, type Transport } from "../src/chat/sender.js"
import { ConfigLoader } from "../src/config/loader.js"
import type { TrajectoryLine } from "../src/features/trajectory.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import type { ActionFrame } from "../src/gateway/protocol.js"
import { runtimeDataPath } from "../src/paths.js"
import { acpWorkspace } from "./fixtures/acp-workspace-fixtures.js"
import { LocalAcpConnection } from "./fixtures/local-acp.js"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const SHARED_FAKE = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))

/** 合成身份（仅测试用，不属于任何真实名单）。 */
const BOUND = "a00100001" // 绑定 ACP 的自定义角色
const PEER = "a00100005" // 与 BOUND 同角色（同绑 alpha）的另一人：验证同角色不同人隔离
const PLAIN = "b00100002" // 未绑定的自定义角色（有 Agent 能力但未绑定 → 固定提示）
const ADMIN = "c00100003" // 内置管理员（默认未启用 Agent 能力 → 固定提示）
const BEHAVIOR = "回答保持简洁，不扩展话题。"
const QUESTION = "工单提交后状态为什么一直停在待处理"
const DEBOUNCE_MS = 10
const TEXT_ACTION = "im_send_text_message_to_single"
const EMOJI_ACTION = "im_add_emoji_reply"
const QUOTE_ACTION = "im_send_combine_forward_message_reply"
/** 合成群号（仅测试用）。 */
const GID = "1234567890123"
/** 绑定角色的答疑槽位（场景|场所|层级|话题）。 */
const BOUND_SLOT = `chat|dm_${BOUND}|public|main`

/**
 * Bot 专项假 ACP agent（仅测试用），由 world() 写进临时目录。stdio + 换行分隔 JSON-RPC，实现 ACP v1 的最小子集。
 * 不联网、不读取真实数据；除 BOT_ACP_LOG 指定的记录文件外不写任何文件。
 * - 可观测：每条记录都带进程号；会话 id 形如 s-<进程号>-<序号>；问答回复「标签|正文」；
 * - 可控：意图分类（router 模板）回复 [[label:标签]]，缺省 qa。问答 prompt 里第一次出现 [[hold:键]] 时，
 *   等到控制目录出现 release-键（或连接关闭）才应答，同一个键只挂起一次；[[rpc_error]] 返回 JSON-RPC 错误；
 *   工作区 env 给了 BOT_ACP_LONG 时正文为指定字数。
 * stdin 读到 EOF 即退出；父进程失联时最多存活 60 秒。
 */
const AGENT_SCRIPT = String.raw`import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"

const LOG = process.env.BOT_ACP_LOG || ""
const CONTROL = process.env.BOT_ACP_CONTROL || ""
const LABEL = process.env.BOT_ACP_LABEL || "agent"
const LONG = Number(process.env.BOT_ACP_LONG || 0)
const record = (entry) => {
  if (LOG) try { appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\n") } catch { /* 丢失不影响行为 */ }
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
process.stdout.on("error", () => {})
process.stdin.on("error", () => {})
let finished = false
function finish(code) {
  if (finished) return
  finished = true
  record({ __event: "exit", code })
  process.exit(code)
}
setTimeout(() => finish(0), 60000)
const option = (text, name) => new RegExp("\\[\\[" + name + "(?::([^\\]]*))?\\]\\]").exec(text)?.[1] ?? ""

let sessions = 0
async function onPrompt(message) {
  const sessionId = message.params.sessionId
  const text = message.params.prompt.map((block) => block.text || "").join("")
  let reply = "qa"
  if (text.includes("意图分类器")) {
    if (option(text, "label")) reply = option(text, "label")
  } else {
    const hold = option(text, "hold")
    if (hold) {
      // 同一个键只挂起一次：之后的 prompt（例如带着对话历史的下一轮）不会再被它挂住。
      const once = path.join(CONTROL, "held-" + hold)
      if (!existsSync(once)) {
        try { writeFileSync(once, "1") } catch { /* 忽略 */ }
        const release = path.join(CONTROL, "release-" + hold)
        const deadline = Date.now() + 30000
        while (!existsSync(release) && Date.now() < deadline) await sleep(10)
      }
    }
    if (text.includes("[[rpc_error]]")) {
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "bot test agent failure" } })
    }
    reply = LABEL + "|" + (LONG ? "长".repeat(LONG) : "done")
  }
  send({
    jsonrpc: "2.0", method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
  })
  send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on("line", (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  record(message)
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (message.method === "session/new") {
    sessions += 1
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-" + process.pid + "-" + sessions } })
  } else if (message.method === "session/prompt") void onPrompt(message)
})
lines.on("close", () => finish(0))
record({ __event: "ready", label: LABEL })
`

// ── 合成策略与工作区 ──────────────────────────────────────────────────────

/** 满足 ACP 绑定条件的角色能力。 */
const BINDABLE: AccessRole["capabilities"] = { agent: true, behaviorPrompt: BEHAVIOR }
const NO_PUSH: AccessRole["push"] = { scope: "reply_only", recipients: [], immediate: false }

function role(name: string, agentId?: string): AccessRole {
  return { name, ...(agentId ? { agentId } : {}), push: NO_PUSH, capabilities: { ...BINDABLE } }
}

/** 一份完整、自洽的合成策略：内置 guest/admin，外加 reviewer（缺省绑定 alpha）与未绑定的 plain。 */
function policy(
  people: Record<string, string> = {},
  o: { blocked?: string[]; reviewer?: AccessRole; generation?: string } = {},
): Record<string, unknown> {
  const base = emptyAccessPolicy()
  return {
    version: 1,
    people: { [BOUND]: "reviewer", ...people },
    blocked: o.blocked ?? [],
    roles: { guest: base.roles.guest!, admin: base.roles.admin!, reviewer: o.reviewer ?? role("复核", "alpha"), plain: role("问答") },
    adminBindings: {},
    ...(o.generation ? { generation: o.generation } : {}),
  }
}

/** kind=bot：本文件的小脚本（long=问答正文的字数）；kind=shared：公用 fixtures/fake-acp.mjs 的指定场景。 */
type AgentSpec = { id: string; name?: string } & ({ kind: "bot"; long?: number } | { kind: "shared"; scenario: string })
type Registry = "missing" | "invalid" | AgentSpec[]

interface LaunchObservation {
  agentId: string
  hostKind: string
  hostName: string
  ownerId: number
  sessionCwd: string
}

interface World {
  dir: string
  script: string
  configPath: string
  workspacePath: string
  agents: AgentSpec[]
  launches: LaunchObservation[]
  /** 挂起控制目录（假 Agent 在这里等待 release-<键>）。 */
  control: string
  /** 每个 Agent 一份记录文件；fake 环境只由注入 plan 提供。 */
  logs: Record<string, string>
  clock: number
  loader: ConfigLoader
}

interface Handle { bot: Bot; outbox: OutboxTransport }

const worlds: World[] = []
const handles: Handle[] = []

/** 写文件并把修改时间拨到递增的固定值：同一测试内连续改写（内容与大小相同时也一样）都会被重新读取。 */
function writeStamped(w: World, file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text, "utf8")
  w.clock += 1
  const at = new Date(Date.UTC(2026, 0, 1) + w.clock * 1000)
  utimesSync(file, at, at)
}

/** 整文件替换合法 v3 工作区（每台是已配对的 Windows 电脑）；实际内容变化才触发对应助手换代。 */
function putWorkspace(w: World, agents: AgentSpec[], offlineAgentIds: string[] = []): void {
  w.agents = agents
  writeStamped(w, w.workspacePath, JSON.stringify(acpWorkspace(
    agents.map((agent) => ({ id: agent.id, name: agent.name })), offlineAgentIds,
  ), null, 2))
}

/** 只替换 config.json 里的 access_policy，其余键保持不变。 */
function setPolicy(w: World, next: Record<string, unknown>): void {
  const config = JSON.parse(readFileSync(w.configPath, "utf8")) as Record<string, unknown>
  writeStamped(w, w.configPath, JSON.stringify({ ...config, access_policy: next }))
}

/** 临时运行目录：小脚本、v3 工作区、config.json（含策略）各就各位；缺省只有管理员助手 alpha。 */
function world(o: { policy: Record<string, unknown>; registry?: Registry; config?: Record<string, unknown> }): World {
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-orchestrator-"))
  const w: World = {
    dir,
    script: path.join(dir, "bot-acp.mjs"),
    configPath: path.join(dir, "eabot_config", "config.json"),
    workspacePath: path.join(dir, "eabot_config", ACP_WORKSPACE_FILE),
    agents: [],
    launches: [],
    control: path.join(dir, "control"),
    logs: { alpha: path.join(dir, "logs", "alpha.jsonl"), beta: path.join(dir, "logs", "beta.jsonl") },
    clock: 0,
    loader: undefined as unknown as ConfigLoader,
  }
  mkdirSync(w.control)
  mkdirSync(path.dirname(w.logs.alpha!))
  writeFileSync(w.script, AGENT_SCRIPT, "utf8")
  writeStamped(w, w.configPath, JSON.stringify({
    bot_display_name: "服务经理Bot",
    bot_mention_names: ["服务经理Bot"],
    self_sender: "p_smbot",
    enable_intent_router: true,
    send_chunk_chars: 1200,
    ...(o.config ?? {}),
    access_policy: o.policy,
  }))
  if (o.registry === "invalid") writeStamped(w, w.workspacePath, "{broken")
  else if (o.registry !== "missing") putWorkspace(w, o.registry ?? [{ id: "alpha", kind: "bot" }])

  // 真实装配仍创建 AcpAgentRouter；仅连接来源被替换成 Node fake，不恢复生产本机启动。
  const registry = new AcpRegistry(path.dirname(w.workspacePath), (agent) => {
    const { profile, host } = agent
    const spec = w.agents.find((item) => item.id === profile.id)
    if (!spec || host.kind !== "daemon" || host.ownerId !== profile.ownerId) return null
    w.launches.push({ agentId: profile.id, hostKind: host.kind, hostName: host.name, ownerId: host.ownerId, sessionCwd: profile.cwd })
    const systemEnv: Record<string, string> = process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}
    const common = { command: process.execPath, cwd: w.dir, sessionCwd: profile.cwd }
    return spec.kind === "shared"
      ? new LocalAcpConnection({
        ...common,
        args: [SHARED_FAKE, spec.scenario],
        env: { ...systemEnv, FAKE_ACP_LOG: w.logs[spec.id]! },
      })
      : new LocalAcpConnection({
        ...common,
        args: [w.script],
        env: {
          ...systemEnv,
          BOT_ACP_LOG: w.logs[spec.id]!, BOT_ACP_CONTROL: w.control, BOT_ACP_LABEL: spec.id,
          ...(spec.long ? { BOT_ACP_LONG: String(spec.long) } : {}),
        },
      })
  })
  registry.isAdminOwner = ownerId => ownerId === 1
  w.loader = new ConfigLoader(dir, "eabot_config", registry)
  w.loader.load()
  worlds.push(w)
  return w
}

/** 真实装配（严格轨，不注入 Agent）。afterSend 在每一帧交给 OutboxTransport 之后回调。 */
function open(w: World, o: {
  chunkGapMs?: number
  afterSend?: (frame: ActionFrame) => void
  downloadFile?: (url: string, code: string, name: string) => Promise<string>
} = {}): Handle {
  const outbox = new OutboxTransport(null)
  const transport: Transport = o.afterSend
    ? {
      name: "outbox",
      send: async (frame) => {
        const ok = await outbox.send(frame)
        o.afterSend?.(frame)
        return ok
      },
    }
    : outbox
  const bot = assembleBot({
    baseDir: w.dir, loader: w.loader, transport, callbackPort: 4181,
    env: {},
    codehub: new FakeCodeHub(), dataMode: "isolated", templateRoot: REPO_ROOT,
    chunkGapMs: o.chunkGapMs ?? 0, batchDebounceMs: DEBOUNCE_MS, downloadFile: o.downloadFile,
  })
  const handle = { bot, outbox }
  handles.push(handle)
  return handle
}

// ── 观测工具 ──────────────────────────────────────────────────────────────

interface LogEntry {
  pid?: number
  __event?: string
  method?: string
  params?: { sessionId?: string; cwd?: string; prompt?: Array<{ text?: string }> }
}
interface Prompt { pid?: number; sessionId: string; text: string }

/** 某个 Agent 的全部记录；这个 Agent 还没有启动过时为空。 */
function entries(file: string): LogEntry[] {
  let text = ""
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return []
  }
  const out: LogEntry[] = []
  for (const line of text.split("\n")) {
    if (!line) continue
    try {
      out.push(JSON.parse(line) as LogEntry)
    } catch {
      /* 读到尚未写完的半行：下一次轮询再读 */
    }
  }
  return out
}

function promptsOf(file: string): Prompt[] {
  return entries(file)
    .filter((e) => e.method === "session/prompt")
    .map((e) => ({
      pid: e.pid,
      sessionId: String(e.params?.sessionId ?? ""),
      text: (e.params?.prompt ?? []).map((b) => b.text ?? "").join(""),
    }))
}
/** 意图路由模板的首句：据此区分「意图分类 prompt」与「答疑/闲聊 prompt」。 */
const ROUTER_MARK = "意图分类器"
const routerPrompts = (file: string): Prompt[] => promptsOf(file).filter((p) => p.text.includes(ROUTER_MARK))
const agentPrompts = (file: string): Prompt[] => promptsOf(file).filter((p) => !p.text.includes(ROUTER_MARK))
const newSessions = (file: string): number => entries(file).filter((e) => e.method === "session/new").length
const exited = (file: string, pid: number): boolean => entries(file).some((e) => e.__event === "exit" && e.pid === pid)

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await sleep(10)
  }
}

let seq = 0
const dm = (sender: string, text: string): ParsedInbound => ({
  sender, groupId: "", text, msgId: `m${++seq}`, quoted_content: "", senderName: "合成用户",
})
/** 群消息：带合成的可信 @ 证据（仅测试内部事件，不代表真机协议已具备 @ 元数据）。 */
const gm = (sender: string, text: string): ParsedInbound => ({
  sender, groupId: GID, text, msgId: `m${++seq}`, quoted_content: "", senderName: "合成用户",
  mention: { verified: true, source: "test-synthetic" },
})

/**
 * 投递一条应当被处理的消息，等这一回合结束（出队、处理、回信全部完成）。
 * 回合可能在一个事件循环内就走完，不能靠轮询「处理中」状态判断，以轨迹落行为准。
 */
async function deliver(bot: Bot, message: ParsedInbound): Promise<void> {
  bot.orchestrator.receive(message)
  await until(() => trajectoryOf(bot, message.msgId).length > 0, "这一回合结束")
  await bot.orchestrator.idle()
}

/** 投递一条不应当进入处理的消息（静默丢弃）：只等合并窗口过去。 */
async function dropSilently(bot: Bot, message: ParsedInbound): Promise<void> {
  bot.orchestrator.receive(message)
  await sleep(DEBOUNCE_MS * 8)
  await bot.orchestrator.idle()
}

const texts = (outbox: OutboxTransport): string[] => outbox.frames.filter((f) => f.action === TEXT_ACTION).map((f) => String(f.params.text ?? ""))
/** 群回复：引用原消息。 */
const quotes = (outbox: OutboxTransport): OutboxTransport["frames"] => outbox.frames.filter((f) => f.action === QUOTE_ACTION)
/** 多片回复的片序：第 i 片以「(i/n)」开头；不是这个形状时返回 null。 */
function chunkNo(text: string): [number, number] | null {
  const hit = /^\((\d+)\/(\d+)\)\n/.exec(text)
  return hit ? [Number(hit[1]), Number(hit[2])] : null
}
const emojis = (outbox: OutboxTransport): number => outbox.frames.filter((f) => f.action === EMOJI_ACTION).length

/** 某条入站消息对应的轨迹行（一回合一行）。 */
function trajectoryOf(bot: Bot, msgId: string): TrajectoryLine[] {
  const file = bot.records.trajectory
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim())
    .map((l) => JSON.parse(l) as TrajectoryLine)
    .filter((line) => line.inbound?.msgId === msgId)
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const { bot } of handles.splice(0)) bot.close()
  // 等全部假 Agent 进程自行退出后再删临时目录（文件被占用时 Windows 删不掉）。
  for (const w of worlds.splice(0)) {
    const allExited = (): boolean => Object.values(w.logs).every((file) => {
      const all = entries(file)
      return all.filter((e) => e.__event === "exit").length >= all.filter((e) => e.__event === "ready").length
    })
    await until(allExited, "假 Agent 进程全部退出", 10_000).catch(() => undefined)
    // 进程写下退出记录后还要片刻才真正结束（期间工作目录仍被占用），删除失败时自动重试。
    await rm(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

// ── 用例 ──────────────────────────────────────────────────────────────────

describe("ACP 编排链路：绑定角色的一轮对话", () => {
  it("分类与问答都发给绑定的 ACP：分类每次用独立临时会话，答疑会话跨轮复用；轨迹只记后端与 Agent", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    const first = dm(BOUND, QUESTION)
    await deliver(bot, first)

    // 回复就是 ACP 的应答，Pi 没有被调用。
    expect(texts(outbox)).toHaveLength(1)
    expect(texts(outbox)[0]).toContain(`📌 问题：${QUESTION}`)
    expect(texts(outbox)[0]).toContain("✅ 回答：alpha|")
    expect(emojis(outbox)).toBe(1)


    // 一轮 = 一次意图分类 + 一次问答，两次都落在 alpha 上。
    const routed = routerPrompts(log)
    const answered = agentPrompts(log)
    expect(routed).toHaveLength(1)
    expect(answered).toHaveLength(1)
    expect(routed[0]!.text).toContain(QUESTION)
    expect(answered[0]!.text).toContain(QUESTION)
    // 问答 prompt 带角色行为要求，分类 prompt 不带。
    expect(answered[0]!.text).toContain(`【角色行为要求】\n${BEHAVIOR}`)
    expect(routed[0]!.text).not.toContain("【角色行为要求】")

    // 分类用的是独立的临时会话：另一个进程、另一个会话，用完即关；答疑会话保留。
    expect(routed[0]!.pid).not.toBe(answered[0]!.pid)
    expect(routed[0]!.sessionId).not.toBe(answered[0]!.sessionId)
    await until(() => exited(log, routed[0]!.pid!), "分类用的临时进程退出")
    expect(exited(log, answered[0]!.pid!)).toBe(false)
    expect(newSessions(log)).toBe(2)
    // 会话列表里只有答疑槽位，临时分类会话不留记录。
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((s) => [s.key, s.kind])).toEqual([[BOUND_SLOT, "acp"]])

    // 轨迹：ACP 回合记录后端与 Agent 标识，整行（含步骤）不带远端会话 id。
    const [line] = trajectoryOf(bot, first.msgId)
    expect(line?.agentBackend).toBe("acp")
    expect(line?.agentId).toBe("alpha")
    expect(line?.outcome).toBe("replied")
    expect(line?.outbound?.sent).toBe(true)
    expect(line).not.toHaveProperty("agentSessionId")
    expect(line?.steps?.length ?? 0).toBeGreaterThan(0)
    expect(line?.steps?.every((step) => step.sessionId === undefined)).toBe(true)
    for (const prompt of [routed[0]!, answered[0]!]) expect(JSON.stringify(line)).not.toContain(prompt.sessionId)

    // 第二轮：分类又开一个新的临时会话（不复用答疑会话，也不复用上一轮的临时会话），问答续用原会话。
    outbox.frames.length = 0
    const second = dm(BOUND, "那转派之后要过多久才更新")
    await deliver(bot, second)
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    expect(routerPrompts(log)).toHaveLength(2)
    expect(agentPrompts(log)).toHaveLength(2)
    const routedAgain = routerPrompts(log)[1]!
    const answeredAgain = agentPrompts(log)[1]!
    expect(routedAgain.text).toContain("那转派之后要过多久才更新")
    expect(answeredAgain.text).toContain("那转派之后要过多久才更新")
    expect(new Set([routedAgain.pid, answeredAgain.pid, routed[0]!.pid]).size).toBe(3)
    expect(routedAgain.sessionId).not.toBe(answeredAgain.sessionId)
    expect(answeredAgain.pid).toBe(answered[0]!.pid)
    expect(answeredAgain.sessionId).toBe(answered[0]!.sessionId)
    expect(newSessions(log)).toBe(3)
    // 三次启动都来自已配对的 Windows 电脑，会话目录只经 session/new 传给 fake 的 ACP 协议层。
    expect(w.launches).toHaveLength(3)
    expect(w.launches.every((launch) => launch.hostKind === "daemon" && launch.ownerId === 1 && launch.sessionCwd === String.raw`C:\srv\alpha`)).toBe(true)
    expect(entries(log).filter((entry) => entry.method === "session/new").every((entry) => entry.params?.cwd === String.raw`C:\srv\alpha`)).toBe(true)
    await until(() => exited(log, routedAgain.pid!), "第二轮的临时进程退出")
    const db = new DatabaseSync(runtimeDataPath(w.dir, "sessions_db", "isolated"), { readOnly: true })
    try {
      expect(db.prepare("SELECT conv_key, agent_id, session_id FROM acp_sessions").all()).toEqual([
        { conv_key: BOUND_SLOT, agent_id: "alpha", session_id: "" },
      ])
      expect(db.prepare("SELECT session_id FROM session_map").all()).toEqual([])
    } finally {
      db.close()
    }

  })

  it("切换 ACP 话题后新建会话：分类与答疑都不带入旧私聊历史，但保留当轮显式引用", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot } = open(w)
    const log = w.logs.alpha!
    const previous = "先前话题独有标记"
    await deliver(bot, dm(BOUND, previous))
    await deliver(bot, dm(BOUND, "/新话题"))
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
    await deliver(bot, { ...dm(BOUND, "另一个话题的普通问题"), quoted_content: "本轮明确引用的内容" })

    const answered = agentPrompts(log)
    const routed = routerPrompts(log)
    expect(answered).toHaveLength(2)
    expect(routed).toHaveLength(2)
    expect(answered[1]!.sessionId).not.toBe(answered[0]!.sessionId)
    for (const { text } of [answered[1]!, routed[1]!]) {
      expect(text).not.toContain(previous)
      expect(text).toContain("本轮明确引用的内容")
    }
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((row) => row.key)).toEqual(expect.arrayContaining([
      BOUND_SLOT, `chat|dm_${BOUND}|public|t1`,
    ]))

  })

  it("意图标签取自 ACP 的分类结果：判为闲聊就按闲聊回答", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!
    const message = dm(BOUND, "今天过得怎么样 [[label:chitchat]]")
    await deliver(bot, message)

    expect(routerPrompts(log)).toHaveLength(1)
    // 问答阶段发的是闲聊提示词，而不是答疑提示词。
    const [answered] = agentPrompts(log)
    expect(answered?.text).toContain("请使用 chitchat skill")
    expect(answered?.text).not.toContain("group-answer skill")
    expect(texts(outbox)).toEqual([expect.stringMatching(/^🤖【服务经理Bot】alpha\|done$/)])
    expect(trajectoryOf(bot, message.msgId)[0]?.intent).toBe("chitchat")

  })

  it("群聊里被可信 @ 的绑定成员同样走 ACP：回复引用原消息，会话落在该成员的群槽位；未 @ 的群消息不触发", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { group_whitelist: [GID] } })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    // 没有可信 @ 的群消息：不进入处理，也不会启动 ACP。
    const unmentioned = { ...gm(BOUND, QUESTION), mention: undefined }
    bot.orchestrator.receive(unmentioned)
    await sleep(DEBOUNCE_MS * 8)
    expect(outbox.frames).toEqual([])
    expect(existsSync(log)).toBe(false)

    const message = gm(BOUND, `@服务经理Bot ${QUESTION}`)
    await deliver(bot, message)

    // 群回复走引用原消息，不发纯文本。
    expect(texts(outbox)).toEqual([])
    expect(quotes(outbox).map((f) => String(f.params.replyContent ?? ""))).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    expect(quotes(outbox)[0]?.params).toMatchObject({ receiverId: GID, msgId: message.msgId })
    expect([routerPrompts(log).length, agentPrompts(log).length]).toEqual([1, 1])
    expect(agentPrompts(log)[0]?.text).toContain("群里有这么一个问题")
    expect(agentPrompts(log)[0]?.text).toContain(QUESTION)
    expect(bot.deps.router.listSessions(`group_${GID}_${BOUND}`).map((s) => [s.key, s.kind]))
      .toEqual([[`chat|group_${GID}_${BOUND}|public|main`, "acp"]])
    const [line] = trajectoryOf(bot, message.msgId)
    expect(line?.agentBackend).toBe("acp")
    expect(line?.agentId).toBe("alpha")
    expect(line).not.toHaveProperty("agentSessionId")
    expect(JSON.stringify(line)).not.toContain(agentPrompts(log)[0]!.sessionId)

  })
})

describe("ACP 编排链路：未绑定角色与黑名单", () => {
  it.each([
    { name: "已启用 Agent 但未绑定的自定义角色", person: PLAIN, reply: "尚未绑定 ACP 助手" },
    { name: "未启用 Agent 的内置管理员", person: ADMIN, reply: "未开通智能问答" },
  ])("没有绑定 ACP 的角色（$name）只回固定提示，不启动任何 ACP Agent", async ({ person, reply }) => {
    const w = world({ policy: policy({ [PLAIN]: "plain", [ADMIN]: "admin" }) })
    const { bot, outbox } = open(w)

    const message = dm(person, QUESTION)
    await deliver(bot, message)

    // 无 Agent 回合不发表情，除固定提示外零外发。
    expect(outbox.frames.map((f) => f.action)).toEqual([TEXT_ACTION])
    expect(texts(outbox)[0]).toContain(reply)
    for (const file of Object.values(w.logs)) expect(existsSync(file)).toBe(false)

    // 轨迹如实记为 role_gated 固定提示回合，不带任何后端/Agent 标识。
    const [line] = trajectoryOf(bot, message.msgId)
    expect(line?.intent).toBe("role_gated")
    expect(line?.agentBackend).toBeUndefined()
    expect(line?.outbound?.sent).toBe(true)
  })

  it("黑名单优先于 ACP 绑定：被拉黑的绑定人员私聊静默，不启动 ACP、不留记录", async () => {
    const w = world({ policy: policy({}, { blocked: [BOUND] }) })
    const { bot, outbox } = open(w)
    await dropSilently(bot, dm(BOUND, QUESTION))

    expect(outbox.frames).toHaveLength(0)
    expect(existsSync(w.logs.alpha!)).toBe(false)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    expect(existsSync(bot.records.trajectory)).toBe(false)
    expect(existsSync(bot.records.chat)).toBe(false)
  })
})

describe("ACP 编排链路：日志上下文换绑", () => {
  it("换绑到 ACP 前遗留的旧后端日志槽不被续用，也不沿用旧命令", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy({}, { reviewer: role("复核") }) })
    const downloadFile = vi.fn(async () => path.join(w.dir, "synthetic.png"))
    const { bot, outbox } = open(w, { downloadFile })
    const logKey = `log|dm_${BOUND}|public|main`
    // 旧后端（Pi 时代）遗留的日志会话槽：ACP 路由不认这个槽位。
    bot.deps.store.set(`pi:${logKey}`, "synthetic-pi-log-session", "log")
    const previous = "换绑前的待处理日志命令"
    await deliver(bot, dm(BOUND, `/log ${previous}`))
    expect(texts(outbox)).toEqual([expect.stringContaining("请发送日志压缩包")])

    setPolicy(w, policy())
    expect(bot.deps.agent.agent.hasSession(logKey)).toBe(false)
    outbox.frames.length = 0
    const question = "换绑后上传的附件说明"
    const message = dm(BOUND, `/:um_begin{synthetic|Img|1|test.png|0|1;1;test}/:um_end ${question}`)
    await deliver(bot, message)

    expect(downloadFile).toHaveBeenCalledWith("synthetic", "test", "test.png")
    expect(trajectoryOf(bot, message.msgId)[0]?.intent).toBe("qa")
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    const prompts = promptsOf(w.logs.alpha!)
    expect(prompts).toHaveLength(2)
    for (const { text } of prompts) {
      expect(text).toContain(question)
      expect(text).not.toContain(previous)
    }
    expect(bot.deps.store.get(`pi:${logKey}`)).toBe("synthetic-pi-log-session")
  })
})

describe("ACP 编排链路：缺登记、超时与失败的回执", () => {
  const RECEIPT = "当前角色绑定的 ACP Agent "
  const cases: Array<{
    name: string
    registry?: Registry
    agentId?: string
    offline?: boolean
    config?: Record<string, unknown>
    question?: string
    reply: string
    /** 期望 alpha 收到的 prompt 数：[意图分类, 问答]。 */
    prompts: [number, number]
  }> = [
    { name: "工作区文件不存在", registry: "missing", reply: "绑定或登记已失效，请联系管理员。", prompts: [0, 0] },
    { name: "工作区文件损坏", registry: "invalid", reply: "绑定或登记已失效，请联系管理员。", prompts: [0, 0] },
    { name: "绑定了未登记的 Agent", agentId: "ghost", reply: "绑定或登记已失效，请联系管理员。", prompts: [0, 0] },
    { name: "已下线的 Agent", offline: true, reply: "已下线，请联系管理员重新上线。", prompts: [0, 0] },
    {
      name: "意图分类超时", registry: [{ id: "alpha", kind: "shared", scenario: "hang_prompt" }], config: { router_timeout_sec: 2 },
      reply: "处理超时，请稍后重试。", prompts: [1, 0],
    },
    {
      name: "问答超时", config: { answer_timeout_sec: 2 }, question: `${QUESTION} [[hold:never-released]]`,
      reply: "处理超时，请稍后重试。", prompts: [1, 1],
    },
    {
      name: "意图分类失败", registry: [{ id: "alpha", kind: "shared", scenario: "agent_error" }],
      reply: "未能完成本轮请求，请稍后重试。", prompts: [1, 0],
    },
    {
      name: "问答失败", question: `${QUESTION} [[rpc_error]]`,
      reply: "未能完成本轮请求，请稍后重试。", prompts: [1, 1],
    },
  ]

  it.each(cases)("$name：回明确回执，不改走 Pi", { timeout: 30_000 }, async (c) => {
    const w = world({
      policy: policy({}, { reviewer: role("复核", c.agentId ?? "alpha") }),
      ...(c.registry !== undefined ? { registry: c.registry } : {}),
      ...(c.config ? { config: c.config } : {}),
    })
    if (c.offline) putWorkspace(w, w.agents, [c.agentId ?? "alpha"])
    const { bot, outbox } = open(w)
    const message = dm(BOUND, c.question ?? QUESTION)
    await deliver(bot, message)

    // 除表情回执外只有一条回复，内容是固定回执，不带底层错误细节。
    expect(outbox.frames.map((f) => f.action)).toEqual([EMOJI_ACTION, TEXT_ACTION])
    expect(texts(outbox)[0]).toContain(`✅ 回答：${RECEIPT}${c.reply}`)
    expect(texts(outbox)[0]).not.toMatch(/acp_[a-z_]+|agent internal failure/)

    expect([routerPrompts(w.logs.alpha!).length, agentPrompts(w.logs.alpha!).length]).toEqual(c.prompts)
    if (c.prompts[0] === 0) expect(existsSync(w.logs.alpha!)).toBe(false)
    // 失败回合不落问答记录；轨迹如实记为失败，回执已送达。
    expect(existsSync(bot.records.questions)).toBe(false)
    const [line] = trajectoryOf(bot, message.msgId)
    expect(line?.outcome).toBe("failed")
    expect(line?.outbound?.sent).toBe(true)
  })
})

describe("ACP 编排链路：策略、绑定或登记发生变化", () => {
  /**
   * 第一轮正常完成（答疑会话建立在 alpha 上）；第二轮的问答 prompt 在途时执行 mutate。
   * 返回机器人与第一轮的答疑会话。
   */
  async function changeDuringTurn(w: World, mutate: (w: World) => void): Promise<{ handle: Handle; established: Prompt }> {
    const handle = open(w)
    const { bot, outbox } = handle
    const log = w.logs.alpha!
    await deliver(bot, dm(BOUND, "第一个问题"))
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    const established = agentPrompts(log).at(-1)!

    outbox.frames.length = 0
    const held = dm(BOUND, "第二个问题 [[hold:change]]")
    bot.orchestrator.receive(held)
    await until(() => agentPrompts(log).some((p) => p.text.includes("[[hold:change]]")), "alpha 收到挂起中的问答 prompt")
    mutate(w)
    await bot.orchestrator.idle()

    // 旧回合到此结束：没有回复，也没有改走 Pi 重发。
    expect(texts(outbox)).toEqual([])

    const [line] = trajectoryOf(bot, held.msgId)
    expect(line).toBeDefined()
    expect(line?.outbound?.sent).not.toBe(true)
    // 旧的 ACP 会话随之作废。
    await until(() => exited(log, established.pid!), "旧绑定的答疑进程退出")
    return { handle, established }
  }

  it("改绑到另一个 Agent：旧回合不回发，新请求由新绑定的 Agent 回答", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), registry: [{ id: "alpha", kind: "bot" }, { id: "beta", kind: "bot" }] })
    const { handle } = await changeDuringTurn(w, (w) => setPolicy(w, policy({}, { reviewer: role("复核", "beta") })))
    const { bot, outbox } = handle

    const message = dm(BOUND, "第三个问题")
    await deliver(bot, message)
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：beta|")])
    expect([routerPrompts(w.logs.beta!).length, agentPrompts(w.logs.beta!).length]).toEqual([1, 1])
    expect(agentPrompts(w.logs.beta!)[0]?.text).toContain("第三个问题")
    // alpha 没有再收到第三个问题。
    expect(agentPrompts(w.logs.alpha!)).toHaveLength(2)

  })

  it("策略重新保存（绑定不变）：旧回合不回发，新请求按新授权新建会话", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { handle, established } = await changeDuringTurn(w, (w) => setPolicy(w, policy({}, { generation: "g2" })))
    const { bot, outbox } = handle

    const message = dm(BOUND, "第三个问题")
    await deliver(bot, message)
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    const current = agentPrompts(w.logs.alpha!).at(-1)!
    expect(current.text).toContain("第三个问题")
    expect(current.pid).not.toBe(established.pid)
    expect(current.sessionId).not.toBe(established.sessionId)

  })

  it("解除绑定：旧回合不回发，新请求只回固定提示（无 Agent、无 FAQ）", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { handle } = await changeDuringTurn(w, (w) => setPolicy(w, policy({}, { reviewer: role("复核") })))
    const { bot, outbox } = handle

    // 上一轮（绑定期）的表情回执仍留在 frames：清空后只看解绑后的新回合。
    outbox.frames.length = 0
    const message = dm(BOUND, "第三个问题")
    await deliver(bot, message)
    expect(outbox.frames.map((f) => f.action)).toEqual([TEXT_ACTION])
    expect(texts(outbox)[0]).toContain("尚未绑定 ACP 助手")
    expect(agentPrompts(w.logs.alpha!)).toHaveLength(2)
  })

  it("工作区文件被替换（绑定不变）：旧回合不回发，新请求按新登记新建会话", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { handle, established } = await changeDuringTurn(
      w, (w) => putWorkspace(w, [{ id: "alpha", kind: "bot", name: "合成 Agent alpha（登记已更新）" }]),
    )
    const { bot, outbox } = handle

    const message = dm(BOUND, "第三个问题")
    await deliver(bot, message)
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    const current = agentPrompts(w.logs.alpha!).at(-1)!
    expect(current.text).toContain("第三个问题")
    expect(current.pid).not.toBe(established.pid)
    expect(current.sessionId).not.toBe(established.sessionId)

  })

  it("出队之前就换绑：还在合并窗口里的旧消息直接丢弃，不按新绑定处理；之后的新消息才走新绑定", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), registry: [{ id: "alpha", kind: "bot" }, { id: "beta", kind: "bot" }] })
    const { bot, outbox } = open(w)

    // 旧消息入队后、出队前（合并窗口内）完成换绑。
    bot.orchestrator.receive(dm(BOUND, "换绑之前发出的旧问题"))
    setPolicy(w, policy({}, { reviewer: role("复核", "beta") }))
    await sleep(DEBOUNCE_MS * 8)
    await bot.orchestrator.idle()

    // 旧消息没有按新绑定重新接纳：不建回合、不回表情、不发给任何 Agent。
    expect(outbox.frames).toEqual([])
    expect(promptsOf(w.logs.alpha!)).toEqual([])
    expect(promptsOf(w.logs.beta!)).toEqual([])
    expect(existsSync(bot.records.trajectory)).toBe(false)
    expect(existsSync(bot.records.chat)).toBe(false)


    await deliver(bot, dm(BOUND, "换绑之后发出的新问题"))
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：beta|")])
    expect(agentPrompts(w.logs.beta!)[0]?.text).toContain("换绑之后发出的新问题")
    expect(promptsOf(w.logs.alpha!)).toEqual([])
    expect(bot.deps.store.listApprovedSessions().map((s) => s.convKey)).toEqual([`dm_${BOUND}`])
  })
})

describe("ACP 编排链路：回合进行中追加消息", () => {
  it("追加的消息并入同一回合：被打断的回答不再单独回发，合并后的问题重新分类并回答，仍走绑定的 ACP", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    const first = dm(BOUND, "先问一个问题 [[hold:followup]]")
    bot.orchestrator.receive(first)
    await until(() => agentPrompts(log).some((p) => p.text.includes("[[hold:followup]]")), "alpha 收到挂起中的问答 prompt")
    const interrupted = agentPrompts(log).at(-1)!

    // 第一轮还在等 Agent 时追加一条消息。
    const added = dm(BOUND, "再补充一个问题")
    await deliver(bot, added)

    // 只回复一次，针对合并后的问题。
    expect(texts(outbox)).toHaveLength(1)
    expect(texts(outbox)[0]).toContain("先问一个问题 [[hold:followup]]")
    expect(texts(outbox)[0]).toContain("再补充一个问题")
    expect(texts(outbox)[0]).toContain("✅ 回答：alpha|")
    expect(emojis(outbox)).toBe(2)
    // 合并后的问题重新做了一次意图分类（仍是独立的临时会话），再交给答疑会话。
    expect(routerPrompts(log)).toHaveLength(2)
    expect(routerPrompts(log)[1]?.text).toContain("再补充一个问题")
    const answered = agentPrompts(log)
    expect(answered).toHaveLength(2)
    expect(answered[1]?.text).toContain("再补充一个问题")
    // 被追加打断的那次问答调用已经作废：它的进程随连接关闭而退出，没有被续用。
    await until(() => exited(log, interrupted.pid!), "被打断的问答进程退出")
    expect(answered[1]?.pid).not.toBe(interrupted.pid)
    // 轨迹：追加的那条消息记为已并入，回复只记在被追加的回合上。
    expect(trajectoryOf(bot, added.msgId)[0]?.outcome).toBe("queued")
    expect(trajectoryOf(bot, added.msgId)[0]?.outbound).toBeUndefined()
    expect(trajectoryOf(bot, first.msgId)[0]?.outbound?.sent).toBe(true)

  })
})

describe("ACP 编排链路：分片与重置", () => {
  it("分片发送途中登记被替换：后续分片不再发送；之后的新请求按新登记新建会话回复", { timeout: 30_000 }, async () => {
    const w = world({
      policy: policy(), registry: [{ id: "alpha", kind: "bot", long: 300 }], config: { send_chunk_chars: 100 },
    })
    let armed = false
    const { bot, outbox } = open(w, {
      afterSend: (frame) => {
        // 长回复的第一个分片落地后，立刻整文件替换工作区。
        if (armed && frame.action === TEXT_ACTION && String(frame.params.text ?? "").startsWith("(1/")) {
          armed = false
          putWorkspace(w, [{ id: "alpha", kind: "bot", long: 300, name: "合成 Agent alpha（登记已更新）" }])
        }
      },
    })
    const log = w.logs.alpha!

    // 对照：登记不变时，长回复的全部分片都会送达。
    await deliver(bot, dm(BOUND, "需要长回答的第一个问题"))
    const whole = texts(outbox)
    expect(whole.length).toBeGreaterThan(1)
    expect(chunkNo(whole[0]!)).toEqual([1, whole.length])
    expect(chunkNo(whole.at(-1)!)).toEqual([whole.length, whole.length])
    const before = agentPrompts(log).at(-1)!

    // 换登记：同样的长回复只发出第一个分片。
    outbox.frames.length = 0
    armed = true
    const cut = dm(BOUND, "需要长回答的第二个问题")
    await deliver(bot, cut)
    expect(texts(outbox)).toHaveLength(1)
    expect(chunkNo(texts(outbox)[0]!)).toEqual([1, whole.length])
    expect(trajectoryOf(bot, cut.msgId)[0]?.outbound?.sent).toBe(false)
    // 被截断的这一轮仍落在原会话上：截断发生在回信阶段，Agent 调用本身已经完成。
    expect(agentPrompts(log).at(-1)?.sessionId).toBe(before.sessionId)

    // 之后的新请求照常得到完整回复，用的是新登记上的新会话。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "登记更新之后的问题"))
    const again = texts(outbox)
    expect(again.length).toBeGreaterThan(1)
    expect(chunkNo(again[0]!)).toEqual([1, again.length])
    expect(chunkNo(again.at(-1)!)).toEqual([again.length, again.length])
    const current = agentPrompts(log).at(-1)!
    expect(current.text).toContain("登记更新之后的问题")
    expect(current.pid).not.toBe(before.pid)
    expect(current.sessionId).not.toBe(before.sessionId)
    expect(emojis(outbox)).toBe(1)

  })

  it("「新任务」重置之后新建会话：旧 ACP 会话作废，下一条消息落在新的进程与会话上", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!
    await deliver(bot, dm(BOUND, "重置之前的问题"))
    const before = agentPrompts(log).at(-1)!

    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "新任务"))
    expect(texts(outbox)).toEqual([expect.stringContaining("已开启新任务，本会话上下文已重置。")])
    expect(promptsOf(log)).toHaveLength(2) // 重置命令本身不产生任何 prompt
    await until(() => exited(log, before.pid!), "重置前的答疑进程退出")
    expect(bot.deps.router.listSessions(`dm_${BOUND}`)).toEqual([])

    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "重置之后的问题"))
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    const after = agentPrompts(log).at(-1)!
    expect(after.text).toContain("重置之后的问题")
    expect(after.pid).not.toBe(before.pid)
    expect(after.sessionId).not.toBe(before.sessionId)
    expect(newSessions(log)).toBe(4) // 重置前：分类 + 问答；重置后：分类 + 问答
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((s) => [s.key, s.kind])).toEqual([[BOUND_SLOT, "acp"]])

  })

  it("回合还在进行时收到「新任务」：旧回合不再回发，旧 ACP 会话作废，下一条消息落在新的进程与会话上", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    const held = dm(BOUND, "重置时还在处理的问题 [[hold:reset]]")
    bot.orchestrator.receive(held)
    await until(() => agentPrompts(log).some((p) => p.text.includes("[[hold:reset]]")), "alpha 收到挂起中的问答 prompt")
    const stale = agentPrompts(log).at(-1)!

    await deliver(bot, dm(BOUND, "新任务"))
    // 只发出重置回执；被重置的旧回合没有回复，也没有改走 Pi。
    expect(texts(outbox)).toEqual([expect.stringContaining("已开启新任务，本会话上下文已重置。")])
    const [line] = trajectoryOf(bot, held.msgId)
    expect(line).toBeDefined()
    expect(line?.outbound?.sent).not.toBe(true)

    await until(() => exited(log, stale.pid!), "被重置的答疑进程退出")

    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "重置之后的问题"))
    expect(texts(outbox)).toEqual([expect.stringContaining("✅ 回答：alpha|")])
    const fresh = agentPrompts(log).at(-1)!
    expect(fresh.text).toContain("重置之后的问题")
    expect(fresh.pid).not.toBe(stale.pid)
    expect(fresh.sessionId).not.toBe(stale.sessionId)
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((s) => [s.key, s.kind])).toEqual([[BOUND_SLOT, "acp"]])

  })
})

describe("ACP 编排链路：同一角色的多会话话题", () => {
  /** 找到包含指定问题文本的答疑 prompt（找不到时给出明确失败）。 */
  function qaOf(file: string, marker: string): Prompt {
    const hit = agentPrompts(file).find((p) => p.text.includes(marker))
    expect(hit, `未找到含「${marker}」的答疑 prompt`).toBeDefined()
    return hit!
  }

  it("日志追问只接管所属话题，切回后能续聊；只有日志的槽也参与轮换和回收", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { session_topic_max: 2 } })
    const { bot } = open(w)
    const log = w.logs.alpha!
    const send = (text: string) => deliver(bot, dm(BOUND, text))
    await send("主话题日志 [[label:log_analysis]]")
    const main = qaOf(log, "主话题日志")
    await send("/新话题 一")
    await send("分支的普通问题")
    expect(qaOf(log, "分支的普通问题").sessionId).not.toBe(main.sessionId)
    expect(routerPrompts(log)).toHaveLength(2)
    await send("分支日志 [[label:log_analysis]]")
    const branch = qaOf(log, "分支日志")
    expect(branch.sessionId).not.toBe(main.sessionId)
    await send("/会话 切 main")
    await send("主话题追问")
    expect(qaOf(log, "主话题追问").sessionId).toBe(main.sessionId)
    await send("/会话 切 t1")
    await send("分支追问")
    expect(qaOf(log, "分支追问").sessionId).toBe(branch.sessionId)
    await send("/新话题 二")
    await send("第二个分支日志 [[label:log_analysis]]")
    const second = qaOf(log, "第二个分支日志")
    await send("/新话题 三")
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map(s => s.key).sort()).toEqual([
      `log|dm_${BOUND}|public|main`, `log|dm_${BOUND}|public|t2`,
    ])
    await send("替换后再次询问")
    expect([main.sessionId, branch.sessionId, second.sessionId]).not.toContain(qaOf(log, "替换后再次询问").sessionId)
    expect(routerPrompts(log).at(-1)?.text).toContain("替换后再次询问")
  })

  it("群聊闲聊独立于答疑，随发起人的话题切换并回到原槽", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { group_whitelist: [GID] } })
    const { bot } = open(w)
    const log = w.logs.alpha!
    const send = (text: string) => deliver(bot, gm(BOUND, `@服务经理Bot ${text}`))
    await send("你好，主话题闲聊")
    await send("/新话题")
    await send("你好，分支闲聊")
    await send("普通答疑内容")
    await send("/会话 切 main")
    await send("你好，接着聊")
    const main = qaOf(log, "主话题闲聊")
    const branch = qaOf(log, "分支闲聊")
    expect(new Set([main.sessionId, branch.sessionId, qaOf(log, "普通答疑内容").sessionId]).size).toBe(3)
    expect(qaOf(log, "接着聊").sessionId).toBe(main.sessionId)
  })

  it("关闭 LLM 意图路由时仍本地处理话题命令，切换后可立即发相同问题", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { enable_intent_router: false } })
    const { bot } = open(w)
    const log = w.logs.alpha!
    await deliver(bot, dm(BOUND, "记得刚才的编号吗"))
    await deliver(bot, dm(BOUND, "/新话题"))
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
    await deliver(bot, dm(BOUND, "记得刚才的编号吗"))
    await deliver(bot, dm(BOUND, "/会话 切 main"))
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("main")
    expect(routerPrompts(log)).toHaveLength(0)
    const answers = agentPrompts(log)
    expect(answers).toHaveLength(2)
    expect(answers[0]!.sessionId).not.toBe(answers[1]!.sessionId)
    for (const { text } of answers) expect(text).toContain("记得刚才的编号吗")
  })

  it("连续发问题、切话题和新问题：分批顺序处理，等待旧回答时不会把新问题追加到旧槽", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { enable_intent_router: false } })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!
    const receive = (text: string) => bot.orchestrator.receive(dm(BOUND, text))
    receive("等待中的旧问题 [[hold:boundary]]")
    receive("/新话题")
    receive("分支开头的问题")
    try {
      await until(() => existsSync(path.join(w.control, "held-boundary")), "旧问题单独到达 Agent")
      await sleep(DEBOUNCE_MS * 5)
      expect(agentPrompts(log)[0]?.text).not.toContain("分支开头的问题")
      expect(agentPrompts(log)[0]?.text).not.toContain("/新话题")
    } finally {
      writeFileSync(path.join(w.control, "release-boundary"), "1")
    }
    await bot.orchestrator.idle()
    expect(texts(outbox)).toEqual([
      expect.stringContaining("等待中的旧问题"), expect.stringContaining("已开新话题 t1"), expect.stringContaining("分支开头的问题"),
    ])
    const [main, branch] = agentPrompts(log)
    expect(branch!.sessionId).not.toBe(main!.sessionId)
    expect(branch!.text).not.toContain("等待中的旧问题")
    receive("/会话 切 main")
    await deliver(bot, dm(BOUND, "主话题再次提问"))
    expect(qaOf(log, "主话题再次提问").sessionId).toBe(main!.sessionId)
  })

  it("新话题重新使用空槽时，附件不接续该槽上次暂存的日志命令", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { session_topic_max: 2 } })
    const { bot } = open(w, { downloadFile: async () => path.join(w.dir, "synthetic.png") })
    const send = (text: string) => deliver(bot, dm(BOUND, text))
    await send("/新话题")
    await send("/log 旧槽待上传指令")
    await send("/新话题")
    await send("/新话题")
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
    await send("/:um_begin{synthetic|Img|1|test.png|0|1;1;test}/:um_end 新槽附件说明")
    const prompts = promptsOf(w.logs.alpha!)
    expect(prompts).toHaveLength(2)
    for (const { text } of prompts) {
      expect(text).toContain("新槽附件说明")
      expect(text).not.toContain("旧槽待上传指令")
    }
  })

  it("冷启动无活会话：/会话列表 给空态提示，不启动 Agent", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)

    await deliver(bot, dm(BOUND, "/会话列表"))
    expect(texts(outbox)[0]).toContain("还没有历史记录")
    expect(bot.deps.router.listSessions(`dm_${BOUND}`)).toEqual([])
    expect(existsSync(w.logs.alpha!)).toBe(false)
  })

  it("同角色不同人各用各的会话：槽位、进程与远端会话互不串；/会话列表 只见本人话题", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy({ [PEER]: "reviewer" }) })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    await deliver(bot, dm(BOUND, "甲的私聊问题"))
    await deliver(bot, dm(PEER, "乙的私聊问题"))

    // 同一角色、同一 Agent：两个人的答疑会话仍是不同进程、不同远端会话。
    const a0 = qaOf(log, "甲的私聊问题")
    const b0 = qaOf(log, "乙的私聊问题")
    expect(a0.pid).not.toBe(b0.pid)
    expect(a0.sessionId).not.toBe(b0.sessionId)

    // 各自列表只有本人的槽位。
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((s) => s.key)).toEqual([BOUND_SLOT])
    expect(bot.deps.router.listSessions(`dm_${PEER}`).map((s) => s.key)).toEqual([`chat|dm_${PEER}|public|main`])

    // /会话列表 不暴露对方工号，也不泄露远端会话 id（s-<pid>-<n>）。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/会话列表"))
    const list = texts(outbox)[0] ?? ""
    expect(list).toContain(`chat @ dm_${BOUND}（public）`)
    expect(list).not.toContain(PEER)
    expect(list).not.toMatch(/s-\d+-\d+/)
  })

  it("同一用户多话题：切回 tN 保留上下文、切 main 回主会话；私聊闲聊与答疑共用当前话题槽", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    await deliver(bot, dm(BOUND, "主会话的问题"))
    const main0 = qaOf(log, "主会话的问题")
    const openFirst = dm(BOUND, "/新话题")
    await deliver(bot, openFirst)
    await deliver(bot, openFirst) // 网关重投原消息只切一次。
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
    await deliver(bot, dm(BOUND, "话题一的问题"))
    const t1a = qaOf(log, "话题一的问题")
    await deliver(bot, dm(BOUND, "/新话题")) // 同文新消息可继续开话题。
    await deliver(bot, dm(BOUND, "话题二的问题"))
    const t2a = qaOf(log, "话题二的问题")
    // 三个话题三个独立会话。
    expect(new Set([main0.sessionId, t1a.sessionId, t2a.sessionId]).size).toBe(3)

    // 切回 t1：默认聊天路径落在 t1 槽，续用原进程原远端会话（上下文保留）。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/会话切 t1"))
    expect(texts(outbox)[0]).toContain("已切回话题 t1")
    await deliver(bot, dm(BOUND, "话题一的后续"))
    const t1b = qaOf(log, "话题一的后续")
    expect(t1b.pid).toBe(t1a.pid)
    expect(t1b.sessionId).toBe(t1a.sessionId)
    // 私聊闲聊与答疑共用当前话题槽：闲聊也续用 t1 的会话。
    await deliver(bot, dm(BOUND, "话题一里闲聊一句 [[label:chitchat]]"))
    const t1c = qaOf(log, "话题一里闲聊一句")
    expect(t1c.text).toContain("请使用 chitchat skill")
    expect(t1c.pid).toBe(t1a.pid)
    expect(t1c.sessionId).toBe(t1a.sessionId)

    // 切回 main：回到主会话的原会话。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/会话切 main"))
    expect(texts(outbox)[0]).toContain("已切回话题 main")
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("main")
    await deliver(bot, dm(BOUND, "主会话的后续"))
    const main1 = qaOf(log, "主会话的后续")
    expect(main1.pid).toBe(main0.pid)
    expect(main1.sessionId).toBe(main0.sessionId)

    // /会话列表 能看见本用户的三个话题，当前标记 main；不泄露远端会话 id。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/会话列表"))
    const list = texts(outbox)[0] ?? ""
    expect(list).toContain("当前话题 main ←当前")
    expect(list).toContain("当前话题 t1")
    expect(list).toContain("当前话题 t2")
    expect(list).not.toMatch(/s-\d+-\d+/)
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((s) => s.key).sort()).toEqual([
      BOUND_SLOT, `chat|dm_${BOUND}|public|t1`, `chat|dm_${BOUND}|public|t2`,
    ].sort())
  })

  it("话题轮换满后清掉被覆盖的旧槽：新话题不带旧上下文；session_topic_max 与配置一致", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { session_topic_max: 2 } })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!
    expect(bot.deps.router.topicMax).toBe(2)

    await deliver(bot, dm(BOUND, "主会话问题"))
    await deliver(bot, dm(BOUND, "/新话题 一")) // → t1（首次，不回卷）
    await deliver(bot, dm(BOUND, "旧话题一的内容"))
    const old1 = qaOf(log, "旧话题一的内容")
    await deliver(bot, dm(BOUND, "/新话题 二")) // → t2
    await deliver(bot, dm(BOUND, "话题二的问题"))

    // 第三次 /新话题：轮换满回卷 t1，回复明示旧会话已清空。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/新话题 三"))
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
    expect(texts(outbox)[0]).toContain("已开新话题 t1")
    expect(texts(outbox)[0]).toContain("旧会话已清空")
    // 被覆盖的旧 t1 会话进程退出（槽位被回收，不再可续用）。
    await until(() => exited(log, old1.pid!), "被覆盖的旧 t1 答疑进程退出")

    // 同一槽号的新话题：新进程新远端会话，绝不续用旧 t1 的会话（不串话）。
    await deliver(bot, dm(BOUND, "新话题一的内容"))
    const new1 = qaOf(log, "新话题一的内容")
    expect(new1.pid).not.toBe(old1.pid)
    expect(new1.sessionId).not.toBe(old1.sessionId)

    // 列表恰好三行（main/t1/t2），被清掉的旧会话不留残留行。
    expect(bot.deps.router.listSessions(`dm_${BOUND}`).map((s) => s.key).sort()).toEqual([
      BOUND_SLOT, `chat|dm_${BOUND}|public|t1`, `chat|dm_${BOUND}|public|t2`,
    ].sort())

    // 超上限槽号无效，提示与配置的 max 一致。
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/会话切 t3"))
    expect(texts(outbox)[0]).toContain("有效值 main 或 t1~t2")
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t1")
  })

  it("/会话 切 main 后 /新话题 优先空闲槽：不复用已占用的 t1，原会话保留可再切回", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy() })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    await deliver(bot, dm(BOUND, "/新话题 一")) // → t1（空闲）
    await deliver(bot, dm(BOUND, "话题一的问题"))
    const t1a = qaOf(log, "话题一的问题")

    // 切回 main 后再开新话题：t1 已被占用，优先选空闲的 t2，不覆盖、不清理任何会话。
    await deliver(bot, dm(BOUND, "/会话切 main"))
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/新话题 二"))
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t2")
    const reply = texts(outbox)[0] ?? ""
    expect(reply).toContain("已开新话题 t2")
    expect(reply).not.toContain("已清空")
    await deliver(bot, dm(BOUND, "话题二的问题"))
    const t2a = qaOf(log, "话题二的问题")
    expect(t2a.sessionId).not.toBe(t1a.sessionId)

    // t1 的既有会话原样保留（/会话切 不清理）：切回 t1 仍续用原进程原远端会话。
    await deliver(bot, dm(BOUND, "/会话切 t1"))
    await deliver(bot, dm(BOUND, "话题一的回访"))
    const t1b = qaOf(log, "话题一的回访")
    expect(t1b.pid).toBe(t1a.pid)
    expect(t1b.sessionId).toBe(t1a.sessionId)
    expect(exited(log, t1a.pid!)).toBe(false)
  })

  it("无空闲槽时覆盖后继槽并清理（含 t2 及后续槽）：被覆盖会话退出，未覆盖槽不受影响", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy(), config: { session_topic_max: 2 } })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    await deliver(bot, dm(BOUND, "/新话题 一")) // → t1（空闲）
    await deliver(bot, dm(BOUND, "话题一的问题"))
    const t1a = qaOf(log, "话题一的问题")
    await deliver(bot, dm(BOUND, "/新话题 二")) // → t2（空闲）
    await deliver(bot, dm(BOUND, "话题二的问题"))
    const t2a = qaOf(log, "话题二的问题")

    // 切回 t1（t1、t2 均占用，无空闲）：再开新话题覆盖后继的 t2 并清理其旧会话。
    await deliver(bot, dm(BOUND, "/会话切 t1"))
    outbox.frames.length = 0
    await deliver(bot, dm(BOUND, "/新话题 三"))
    expect(bot.deps.router.currentTopic(`dm_${BOUND}`, "chat")).toBe("t2")
    const reply = texts(outbox)[0] ?? ""
    expect(reply).toContain("已开新话题 t2")
    expect(reply).toContain("旧会话已清空")
    await until(() => exited(log, t2a.pid!), "被覆盖的 t2 会话退出")
    expect(exited(log, t1a.pid!)).toBe(false)

    // 新话题落在 t2 的新会话上（不串旧 t2 上下文）；t1 切回仍续用原会话。
    await deliver(bot, dm(BOUND, "t2 槽上的新问题"))
    const t2b = qaOf(log, "t2 槽上的新问题")
    expect(t2b.pid).not.toBe(t2a.pid)
    expect(t2b.sessionId).not.toBe(t2a.sessionId)
    await deliver(bot, dm(BOUND, "/会话 切 t1"))
    await deliver(bot, dm(BOUND, "t1 槽的回访"))
    const t1b = qaOf(log, "t1 槽的回访")
    expect(t1b.pid).toBe(t1a.pid)
    expect(t1b.sessionId).toBe(t1a.sessionId)
  })

  it("群内成员互相隔离：他人的 /会话重置 只清他自己的会话，不串到别的成员", { timeout: 30_000 }, async () => {
    const w = world({ policy: policy({ [PEER]: "reviewer" }), config: { group_whitelist: [GID] } })
    const { bot, outbox } = open(w)
    const log = w.logs.alpha!

    await deliver(bot, gm(BOUND, "@服务经理Bot 甲在群里的问题"))
    await deliver(bot, gm(PEER, "@服务经理Bot 乙在群里的问题"))
    const a0 = qaOf(log, "甲在群里的问题")
    const b0 = qaOf(log, "乙在群里的问题")
    expect(a0.sessionId).not.toBe(b0.sessionId)

    // 乙重置：只影响乙的来源槽，甲的会话不动。
    outbox.frames.length = 0
    await deliver(bot, gm(PEER, "@服务经理Bot /会话重置"))
    expect(quotes(outbox).map((f) => String(f.params.replyContent ?? ""))).toEqual([expect.stringContaining("已开启新任务")])
    await until(() => exited(log, b0.pid!), "乙的答疑进程退出")

    await deliver(bot, gm(BOUND, "@服务经理Bot 甲的后续问题"))
    const a1 = qaOf(log, "甲的后续问题")
    expect(a1.pid).toBe(a0.pid)
    expect(a1.sessionId).toBe(a0.sessionId)
    await deliver(bot, gm(PEER, "@服务经理Bot 乙的后续问题"))
    const b1 = qaOf(log, "乙的后续问题")
    expect(b1.pid).not.toBe(b0.pid)
    expect(b1.sessionId).not.toBe(b0.sessionId)

    // 甲的会话列表只含甲在群里的槽位，不见乙的。
    expect(bot.deps.router.listSessions(`group_${GID}_${BOUND}`).map((s) => s.key))
      .toEqual([`chat|group_${GID}_${BOUND}|public|main`])
  })
})
