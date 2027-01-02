import { z } from "zod"
import { chartGuidance } from "../chart-guidance.js"
import { registerDeliveries, savedDelivery } from "./employee-deliveries.js"
import { posix, win32 } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { registerRoster } from "./employee-roster.js"
import { registerEmployeeQuickInputs } from "./employee-quick-inputs.js"
import { EMPLOYEE_MESSAGE_LIMIT as MAX_TEXT } from "./employee-quick-input-contract.js"
import { normalizeDirectoryPath } from "../agent/acp/directories.js"
import { posixDirectory } from "../agent/acp/daemon-protocol.js"
import { randomUUID } from "node:crypto"
import { employeeMode, resolveModelId, sessionPolicy } from "../agent/acp/presets.js"
import { EmployeeModelDirectory, hasDirectory, type ModelCatalog } from "./employee-model-directory.js"
import { EmployeeTurns } from "./employee-turns.js"
import { ACP_HOST_BUSY, ACP_HOST_BUSY_MESSAGE, type AcpNodeView } from "../agent/acp/daemon-service.js"
import { ACP_MODEL_ID } from "../agent/acp/launch.js"
import { registerEmployeeFiles } from "./employee-files.js"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { AcpConnection, AcpElicitationRequest } from "../agent/acp/stdio.js"
import { registerOpenBot, StopUnconfirmed, type EmployeeAgent } from "./openbot.js"
import { codexCommand, codexFailure, emptyCodexAnswer, formNotes, hasCodexAnswer, OTHER_ANSWER } from "../agent/acp/codex-input.js"
import { AcpError, ACP_ERROR } from "../agent/acp/stdio.js"
import type { AdminDeps } from "./routes.js"
import { DESKTOP_HANDOFF_MS, DigitalEmployeeStore, type EmployeeAsk, type EmployeeConversation, type EmployeeEvent, type EmployeeMessage } from "./digital-employee-store.js"
import { ACTIVITY_RANGE_MAX_DAYS, parseActivityRange } from "./employee-activity-range.js"
import { recordAdminAudit } from "./audit.js"
import { log } from "../logger.js"

const MAX_TITLE = 120
const POLL_MAX = 200
const RUN_TIMEOUT_MS = 10 * 60_000
const CATALOG_FRESH_MS = 60_000
const CATALOG_DISPLAY_MS = 10 * 60_000
/**
 * 冷会话接续上下文：新开 agent 会话时，把本会话此前的对话记录随本次消息一并带给助手。
 * 只带回有正文的完整消息（失败、中断的回复正文是提示语，不能当作助手说过的话）。
 */
const REPLAY_SCAN = 40
const REPLAY_MAX_MESSAGES = 20
const REPLAY_MAX_CHARS = 16_000
const REPLAY_MESSAGE_CHARS = 4_000
/** 会话上下文租约的空闲保留时长与上限：与消息侧的会话空闲时长同一量级，丢掉的租约由上面的接续兜底。 */
const DEFAULT_LEASE_IDLE_MS = 30 * 60_000
const DEFAULT_MAX_LEASES = 16
const NO_CONVERSATION = "会话不存在或无权访问"
const NO_AGENT = "助手不存在或无权访问"
const HOST_OFFLINE = "助手所在电脑当前未连接"
/** 数值答案的严格十进制写法：不带首尾空白、正号、指数或十六进制前缀；小数写法的小数点两侧都必须有数字。 */
const DECIMAL_TEXT = /^-?\d+(?:\.\d+)?$/
const INTEGER_TEXT = /^-?\d+$/
const MESSAGE_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "system"])
const MESSAGE_STATUSES: ReadonlySet<string> = new Set(["complete", "running", "failed", "interrupted"])
const CONVERSATION_STATUSES: ReadonlySet<string> = new Set(["idle", "running", "waiting_input", "interrupted"])

/**
 * 平台自己拒绝继续这一轮：开跑前后发现助手已停用、被取消共享或配置发生变化。
 * 文案是平台写的、不含内部细节，可以直接作为失败原因给用户看。
 */
class RunRefusedError extends Error {}

export type ActiveRun = {
  managed?: boolean
  durableHandoff?: boolean
  stopping?: boolean
  hostId?: string
  botId?: string
  notice?: string
  insertNow?: boolean
  controller: AbortController
  replyId: string
  connection: AcpConnection | null
  sessionId: string | null
  asks: Map<string, { requestId: number | string; sessionId: string; answer?: (value: string) => Promise<void> }>
  done: Promise<void> | null
}
type ConversationLease = { connection: AcpConnection; sessionId: string; fingerprint: string; lastUsed: number }

/** 主机在线状态：与 Daemon 服务的节点视图同形（按主机 id 取），升级进度只对本人开放。 */
type HostStatus = Pick<AcpNodeView, "state"> & Partial<Pick<AcpNodeView, "update" | "upgrade">>
export type HostPresence = Readonly<Record<string, HostStatus>>

function activeUpdate(host?: HostStatus) {
  if (!host || host.state === "revoked") return
  if (host.upgrade?.state === "applying" && (host.state === "offline" || host.update?.state === "applying")) return { state: "reconnecting", version: host.upgrade.version }
  const current = host.update
  if (!current) return
  const {state,version,received,total} = current
  if (state === "transferring") return { state, version, received, total }
  if (state === "offering" || state === "applying") return { state, version }
}

export interface DigitalEmployeeRuntimeOptions {
  /**
   * 电脑在线状态来源。没有接线（独立测试）时为 undefined：名册不带在线状态、发送前不做拦截，
   * 连不连得上仍由真实连接的结果决定。
   */
  presence?: (hosts: readonly EmployeeAgent["host"][]) => HostPresence
  /** 会话上下文租约的空闲保留时长（毫秒），默认 30 分钟。 */
  leaseIdleMs?: number
  /** 同时保留的租约上限（全平台），默认 16。 */
  maxLeases?: number
}

export interface Delegate {
  name: string
  kind: string
  shared: boolean
  execute(text: string, signal: AbortSignal, check: () => void): Promise<string>
}

export interface DigitalEmployeeRuntime {
  visibleAgentIds?: (owner: number) => string[]
  portraitMessages?: (owner: number) => ReturnType<DigitalEmployeeStore["portraitMessages"]>
  delegates?: (userId: number, username: string) => Delegate[]
  directory?: EmployeeModelDirectory
  turns?: EmployeeTurns
  store: DigitalEmployeeStore
  runs: Map<string, ActiveRun>
  leases: Map<string, ConversationLease>
  readonly leaseIdleMs: number
  readonly maxLeases: number
  readonly presence: ((hosts: readonly EmployeeAgent["host"][]) => HostPresence) | undefined
  close(): Promise<void>
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

export function createDigitalEmployeeRuntime(store: DigitalEmployeeStore, options: DigitalEmployeeRuntimeOptions = {}): DigitalEmployeeRuntime {
  const runs = new Map<string, ActiveRun>()
  const leases = new Map<string, ConversationLease>()
  const leaseIdleMs = positiveNumber(options.leaseIdleMs, DEFAULT_LEASE_IDLE_MS)
  // 配置的空闲时长很短时（隔离预览用它验收「断档续聊」）巡检跟着加密，否则过期租约要等到下一分钟才回收。
  const reclaimTimer = setInterval(() => {
    const now = Date.now()
    for (const [id, lease] of leases) {
      if (runs.has(id)) continue
      if (!lease.connection.alive || now - lease.lastUsed > leaseIdleMs) {
        lease.connection.close()
        leases.delete(id)
      }
    }
  }, Math.min(60_000, Math.max(1_000, Math.floor(leaseIdleMs / 2))))
  reclaimTimer.unref()
  return {
    store, runs, leases,
    leaseIdleMs,
    maxLeases: Math.floor(positiveNumber(options.maxLeases, DEFAULT_MAX_LEASES)),
    presence: options.presence,
    async close() {
      clearInterval(reclaimTimer)
      this.turns?.close()
      await this.directory?.close()
      for (const run of runs.values()) { run.insertNow = false; run.controller.abort(); run.connection?.close() }
      await Promise.allSettled([...runs.values()].flatMap(run => run.done ? [run.done] : []))
      for (const lease of leases.values()) lease.connection.close()
      runs.clear()
      leases.clear()
    },
  }
}

/** 该成员能否与这个助手对话：助手已启用，且是自己的或所有者显式共享的。登记表不可用时表为空，自然为否。 */
function usableBy(agent: EmployeeAgent | undefined, userId: number): agent is EmployeeAgent {
  return agent !== undefined && !agent.offline && (agent.ownerId === userId || agent.profile?.shared === true)
}

/** 该成员能否看到这个助手（含已停用的）：自己的或共享的。名册、会话列表与新建会话共用这一条。 */
function visibleTo(agent: EmployeeAgent | undefined, userId: number): agent is EmployeeAgent {
  return agent !== undefined && (agent.ownerId === userId || agent.profile?.shared === true)
}

/** 助手还有自己的会话、但不能再对话时的说明：自己的助手指向助手管理，共享的助手区分停用与取消共享。 */
function unavailableText(agent: EmployeeAgent, userId: number): string {
  if (agent.ownerId === userId) return "助手已停用，可在助手管理中重新启用后继续对话"
  // 共享助手先看还共不共享：取消共享会让它从名册里消失，这时再说「已停用」会让人去等所有者重新启用。
  return agent.profile?.shared === true ? "助手已被所有者停用，这个会话只能查看" : "助手已被所有者取消共享，这个会话只能查看"
}

/**
 * 冷会话接续上下文：把锚点之前的对话记录折成一段前缀，随本次消息一起发给助手。
 * 由新到旧取有正文的完整消息，单条超长截断，合计不超预算；没有可用记录时返回 null（会话首条消息）。
 */
export function continuationPrefix(messages: readonly EmployeeMessage[], budget = REPLAY_MAX_CHARS): { prompt: string; turns: number } | null {
  if (budget <= 0) return null
  const picked: Array<{ role: "user" | "assistant"; text: string }> = []
  let chars = 0
  for (const message of messages) {
    if (picked.length >= REPLAY_MAX_MESSAGES) break
    if ((message.role !== "user" && message.role !== "assistant") || message.status !== "complete") continue
    const text = message.content.trim()
    if (!text) continue
    const points = Array.from(text)
    const max = Math.min(REPLAY_MESSAGE_CHARS, budget)
    const clipped = points.length > max ? points.slice(0, max).join("") + "…" : text
    // 最新的一条总是带上（哪怕它自己就到预算）；之后的条目放不下就停，更早的不再回看。
    if (picked.length && chars + clipped.length > budget) break
    if (clipped.length > budget) {
      picked.push({ role: message.role, text: clipped.slice(0, budget - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" })
      break
    }
    picked.push({ role: message.role, text: clipped })
    chars += clipped.length
  }
  if (!picked.length) return null
  const turns = picked.filter(item => item.role === "user").length
  const lines = picked.reverse().map(item => `${item.role === "user" ? "用户" : "助手"}：${item.text}`)
  return {
    turns,
    prompt: [
      "以下是你在本次会话中更早的对话记录，仅用于接续上下文。不要复述或总结这段记录，直接回应「记录结束」之后用户的最新消息。",
      "【此前对话记录】",
      ...lines,
      "【记录结束】",
      // 记录与最新消息之间空一行：调用方直接把本次消息接在后面。
      "",
      "",
    ].join("\n"),
  }
}

// Decide from this turn only. Never interpret history, file prompts or
// client-supplied flags as permission to change a session's mode.
function planningRequest(text: string) {
  const match = /^\/plan(?:\s+|$)/i.exec(text)
  if (!match && !/^(?:plan only\b|(?:请(?:你)?\s*)?(?:只|仅)(?:需|要)?(?:做|给出|制定|输出|提供|写|出|生成)?(?:方案|计划|规划)(?=[\s，。！？：、,.:!?]|$))/i.test(text)) return
  const goal = match ? text.slice(match[0].length).trim() : text
  return "本轮仅制定方案，不实施、不修改文件。直接回复方案正文。\n" + (goal || "请询问需要规划的目标。")
}

// 只引导适合长答的普通提问。提示不写入消息、队列或回放记录，用户要求的格式优先。
function readingGuidance(text: string) {
  if (/^(?:\/|\{|\[)|```|(?:只|仅)(?:需|要)?(?:回|写|提供|给|输出|返回)|原样|逐字|一句话|纯文本|不要.*排版|格式|模板|代码|表格|markdown|json|xml|yaml|csv|sql/iu.test(text)) return ""
  if (!/分析|对比|比较|复盘|步骤|清单|详细|长文|报告|逐项|分点|方案|step[- ]by[- ]step|checklist|analysis/iu.test(text)) return ""
  return "排版建议（如用户另有要求，以用户为准）：较长的说明先给结论，按主题分段，必要时使用小标题并加粗少量重点。多项步骤用 Markdown 编号列表，每项另起一行，列表前后留空行。简短回答直接说结果。\n"
}

function withFiles(agent: EmployeeAgent, conversation: EmployeeConversation, text: string, promptText: string) {
  promptText = readingGuidance(text) + promptText + chartGuidance(text)
  if (
    agent.ownerId === conversation.ownerId &&
    /文件|附件|下载|发给我|发我|导出|周计划|周报|文档|表格|演示稿|幻灯片|图片|word|excel|ppt|pdf|生成.{0,8}(表格|文档|图片)|\.(pdf|txt|xlsx?|docx?|pptx?|csv|md|png|zip)\b/i.test(text)
  ) {
    return (
      "交付文件前请确认原件可读。在回复末尾每个文件单独一行写 [下载文件](路径)。工作目录内用相对路径，其他目录用目标电脑的绝对路径，无需复制。路径中的空格、括号和百分号请用 URL 编码。不要编造文件。\n" +
      promptText
    )
  }
  return promptText
}

function newRun(replyId: string, managed: boolean, agent: EmployeeAgent, controller = new AbortController()): ActiveRun {
  return { managed, hostId: agent.openbot ? undefined : agent.host.id, controller, replyId, connection: null, sessionId: null, asks: new Map(), done: null }
}

export function registerDigitalEmployeeRoutes(app: FastifyInstance, deps: AdminDeps, runtime: DigitalEmployeeRuntime): void {
  const registry = deps.loader.acpRegistry
  const store = runtime.store
  const leases = runtime.leases

  /** 启动前尽量释放流，归还时再次检查。只替换最久未用的空闲连接，不能中断其他会话。 */
  function makeLeaseRoom(): boolean {
    if (leases.size < runtime.maxLeases) return true
    let oldest: [string, ConversationLease] | undefined
    for (const entry of leases) {
      if (activeRuns.has(entry[0])) continue
      if (!oldest || entry[1].lastUsed < oldest[1].lastUsed) oldest = entry
    }
    if (!oldest) return false
    leases.delete(oldest[0])
    oldest[1].connection.close()
    return true
  }
  const openbot = registerOpenBot(app, deps, store)
  const visibleAgentIds = (owner: number) => [...openbot.catalog(owner).agents.values()]
    .filter(agent => visibleTo(agent, owner)).map(agent => agent.id)
  runtime.visibleAgentIds = visibleAgentIds
  runtime.portraitMessages = owner => store.portraitMessages(owner, visibleAgentIds(owner))
  registerEmployeeQuickInputs(app, store, operator)
  registerRoster(app, store, operator, (owner,id) => {
    const agent = openbot.find(owner,id)
    return visibleTo(agent,owner) ? agent : undefined
  })
  // Preserve existing owners' directories before a profile is edited. Shared users
  // always follow the owner's registered path and never receive it in a response.
  for (const agent of registry.catalog().agents.values()) {
    if (agent.profile?.cwd) store.freezeDirectory(agent.ownerId,agent.id,agent.profile.cwd,agent.host.id)
  }

  function operator(req: FastifyRequest, reply: FastifyReply) {
    // 对话必须绑定真实 Cookie 账号；即使请求同时带全局 Bearer，也不借用其管理员身份代跑他人助手。
    if (!req.authUser) {
      reply.code(403).send({ ok: false, error: "需要使用个人账号登录后才能访问数字员工聊天", code: "session_required" })
      return null
    }
    if (req.authUser.mustChangePassword) {
      reply.code(403).send({ ok: false, error: "请先修改初始密码，再使用数字员工聊天", code: "password_change_required" })
      return null
    }
    return { userId: req.authUser.id }
  }

  /**
   * 会话访问范围：会话必须是本人的，助手必须仍在登记表里。助手已删除或登记表不可读时按「不存在」处理，
   * 不区分是哪一种。usable 表示现在还能不能跟这个助手对话：不能时（已停用、已被取消共享）历史仍可读、
   * 可重命名、可删除，只有发送与回答被拒绝。
   */
  function conversationScope(req: FastifyRequest, reply: FastifyReply, id: string) {
    const who = operator(req, reply)
    if (!who) return null
    const conversation = store.get(id, who.userId)
    const agent = conversation ? openbot.find(who.userId, conversation.agentId) : undefined
    if (!conversation || !agent) {
      reply.code(404).send({ ok: false, error: NO_CONVERSATION }); return null
    }
    return { who, conversation, agent, usable: usableBy(agent, who.userId) }
  }

  /** 这台助手所在电脑是否明确连不上；没有在线状态来源（独立测试）或状态未知时不拦，交给真实连接的结果。 */
  function hostOffline(agent: EmployeeAgent): boolean {
    const state = runtime.presence?.([agent.host])?.[agent.host.id]?.state
    return state === "offline" || state === "revoked"
  }

  /** 中止会话的活动运行并丢弃它的租约，等本轮收尾写库完成。 */
  async function stopRun(conversationId: string): Promise<boolean> {
    const active = activeRuns.get(conversationId)
    if (active) {
      runtime.turns?.cancelHandoff(active.replyId)
      active.insertNow = false
    }
    active?.controller.abort()
    active?.connection?.close()
    const lease = leases.get(conversationId)
    lease?.connection.close()
    leases.delete(conversationId)
    if (!active?.stopping) await active?.done
    return !!active?.stopping
  }

  function owned(req: FastifyRequest, reply: FastifyReply, id: string) {
    const who = operator(req, reply)
    if (!who) return null
    const agent = registry.catalog().agents.get(id)
    if (!agent || agent.ownerId !== who.userId || agent.offline) {
      reply.code(404).send({ error: NO_AGENT })
      return null
    }
    return agent
  }
  const syncFiles = registerDeliveries(app,store,deps.acpDaemon,(cid,uid) => {
    const c = store.get(cid,uid)
    const agent = c && registry.catalog().agents.get(c.agentId)
    if (!c || !agent || agent.offline || agent.ownerId !== uid || agent.host.ownerId !== uid ||
        !store.sameHost(cid,agent.host.id) || (deps.auth && !deps.auth.isAccountEnabled(uid))) return
    return {c,agent}
  },operator)
  const preview = registerEmployeeFiles(app, deps.acpDaemon, (req,reply,id) => {
    const agent = owned(req,reply,id)
    const cid = (req.query as { conversationId?: unknown }).conversationId
    if (!agent || cid === undefined) return agent
    const c = typeof cid === "string" && store.get(cid, agent.ownerId)
    if (!c || c.agentId !== id || !store.sameHost(c.id,agent.host.id)) {
      reply.code(404).send({ error: NO_CONVERSATION })
      return null
    }
    return { ...agent, profile: { ...agent.profile, cwd: c.cwd ?? agent.profile.cwd } }
  }, deps.env ?? process.env, (token, agent, cid) => {
    const user = deps.auth?.userBySession(token)
    const current = registry.catalog().agents.get(agent.id)
    return !!user && !user.mustChangePassword && user.id === agent.ownerId && !!current && !current.offline &&
      current.ownerId === user.id && current.host.ownerId === user.id && current.host.id === agent.host.id &&
      (cid ? store.get(cid,user.id)?.cwd === agent.profile.cwd && store.sameHost(cid,current.host.id)
        : current.profile.cwd === agent.profile.cwd)
  }, (cid,id) => savedDelivery(store.db,cid,id),
    agent => activeUpdate(runtime.presence?.([agent.host])?.[agent.host.id])?.state)
  const modelLists = new Map<string, ModelCatalog & { ownerId: number; fingerprint: string; fetchedAt: number }>()
  let lastSettingsRequest = 0
  type CatalogAgent = NonNullable<ReturnType<typeof owned>>
  const pendingModels = new Map<string, { result: Promise<ModelCatalog | undefined>; replies: Set<FastifyReply> }>()
  const activeProbes = new Map<string, { released: Promise<boolean>; claimed: boolean }>()
  const probeHost = (agent: CatalogAgent) => JSON.stringify([agent.ownerId, agent.host.id])
  const macTaskActive = (agent: CatalogAgent) => agent.host.os === "macos" &&
    [...activeRuns.values()].some(run => run.hostId === agent.host.id)
  const modelKey = (id: string, model?: string) => JSON.stringify([id, model])
  function currentAgent(agent: CatalogAgent) {
    const current = registry.catalog().agents.get(agent.id)
    if (current && !current.offline && current.ownerId === agent.ownerId && current.host.id === agent.host.id &&
        current.fingerprint === agent.fingerprint) return current
  }
  // close() 仅请求退出，onClose 才表示流已释放。只跟踪同机首条探测，不串行化正常并发。
  function trackProbe(agent: CatalogAgent, connection: AcpConnection, signal: AbortSignal) {
    const host = probeHost(agent)
    if (activeProbes.has(host)) return
    let succeeded = false
    const released = new Promise<boolean>(resolve => {
      const finish = () => {
        if (activeProbes.get(host)?.released !== released) return
        detach()
        signal.removeEventListener("abort", finish)
        activeProbes.delete(host)
        resolve(succeeded && !signal.aborted)
      }
      const detach = connection.onClose(finish)
      signal.addEventListener("abort", finish, { once: true })
    })
    activeProbes.set(host, { released, claimed: false })
    return () => { succeeded = true }
  }
  async function readModels(agent: CatalogAgent, model: string | undefined, signal: AbortSignal, fresh = false) {
    let unavailable = false
    let probe: AcpConnection | null = null
    let markReady: (() => void) | undefined
    try {
      const cached = model || fresh ? undefined : [...leases.values()].find(l => l.fingerprint === agent.fingerprint && l.connection.alive)
      if (!cached) {
        const profile = { ...agent.profile }
        profile.model = model
        probe = registry.open({ ...agent, profile }, { probe: true })
        if (!probe) throw Error()
        markReady = trackProbe(agent, probe, signal)
        await probe.initialize(signal)
        try {
          await probe.newSession(signal, sessionPolicy(agent.profile.preset)?.probe === "ephemeral")
        } catch (error) {
          // A removed model must not prevent switching back to an available one.
          if (!(error instanceof AcpError && error.code === ACP_ERROR.MODEL_UNAVAILABLE && probe.models.length)) throw error
          unavailable = true
        }
      }
      const connection = (cached?.connection ?? probe)!
      // 临时探测结束即关闭连接，给异步命令通知留一个短窗口，不阻塞实际对话。
      if (probe && !connection.skillNames && connection.waitForSkills)
        await connection.waitForSkills(350)
      if (!unavailable) connection.checkSelection?.()
      const ids = [...new Set(connection.models.filter(id => ACP_MODEL_ID.test(id)))]
      // Keep the user's identifier stable across the two ZCode catalog dialects.
      const resolved = model && resolveModelId(agent.profile.preset, ids, model)
      if (model && resolved && resolved !== model) ids[ids.indexOf(resolved)] = model
      const source = connection.modelProviders
      const providers = Object.fromEntries(ids.flatMap(id => {
        const key = id === model && resolved ? resolved : id
        return source && Object.hasOwn(source, key) ? [[id, source[key]!]] : []
      }))
      const initial = connection.initialModel
      const defaultModel = initial && resolveModelId(agent.profile.preset, ids, initial)
      const thought = unavailable ? undefined : model ? (ids.includes(model) ? connection.thought : undefined)
        : cached ? connection.initialThought : connection.thought
      markReady?.()
      return { ids, providers, defaultModel, thought, compact: connection.compact || undefined, skills: agent.profile.preset === "deepseek" ? connection.skillNames ?? [] : [] }
    } finally { probe?.close() }
  }

  // Both HTTP listeners share a single scheduler and one set of per-host limits.
  const directory = runtime.directory ??= new EmployeeModelDirectory(store.db, {
    agents: () => registry.catalog().agents,
    online: agent => {
      if (deps.auth && !deps.auth.isAccountEnabled(agent.ownerId)) return
      if (runtime.presence?.([agent.host])?.[agent.host.id]?.state !== "online") return
      const daemon = deps.acpDaemon
      if (!daemon?.hub) return 0
      const node = daemon.nodes.byHost(agent.host.id)
      return node ? daemon.hub.modelRevision(node.nodeId, agent.profile.preset) : undefined
    },
    busy: agent => activeProbes.has(probeHost(agent)) || [...runtime.runs.values()].some(run => run.hostId === agent.host.id)
      || !!activeUpdate(runtime.presence?.([agent.host])?.[agent.host.id]),
    probe: (agent, model, signal) => readModels(agent, model, signal, true),
  })

  // 模型目录可缓存，但同一台电脑升级或回退后必须按当前连接决定是否开放会话控制。
  function visibleModels(agent: NonNullable<ReturnType<typeof owned>>, { ids, defaultModel, skills, thought, compact }: ModelCatalog) {
    if (runtime.turns?.controls(agent) === false) return { ids, defaultModel, skills, requiresControlUpdate: true }
    return { ids, defaultModel, skills, thought, compact }
  }

  app.get<{ Params: { id: string } }>("/api/admin/digital-employee/agents/:id/model-list", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    reply.header("Cache-Control", "private, no-store")
    const agent = registry.catalog().agents.get(req.params.id)
    if (!visibleTo(agent, who.userId))
      return reply.code(404).send({ error: NO_AGENT })

    const own = agent.ownerId === who.userId
    if (!own && agent.offline) return { models: [], reason: "disabled" }
    const available = !agent.offline && !hostOffline(agent)
    const previous = hasDirectory(agent) ? directory.read(agent) : undefined
    const publicList = (data: NonNullable<typeof previous>, recorded: boolean) => {
      const models = data.choices.map(({ id, provider }) => ({ id, provider }))
      const ids = models.map(model => model.id)
      const configured = agent.profile.model ?? data.defaultModel
      const defaultModel = configured ? resolveModelId(agent.profile.preset, ids, configured) : undefined
      return { models, defaultModel, fetchedAt: data.fetchedAt, recorded }
    }
    // Consumers of shared assistants can view a recorded list only. They never start a probe on the owner's computer.
    if (!own || !available) return previous
      ? publicList(previous, true)
      : { models: [], reason: !own ? "shared" : agent.offline ? "disabled" : "offline" }

    if (hasDirectory(agent)) {
      if (previous) return publicList(previous, false)
      try {
        const data = await directory.sync(agent)
        if (!currentAgent(agent)) return reply.code(404).send({ error: NO_AGENT })
        return publicList(data, false)
      } catch (error) {
        return reply.code(409).send({ error: publicRunError(error) })
      }
    }
    const data = await modelCatalog(agent, agent.profile.model, reply)
    if (data) return {
      models: data.ids.map(id => ({ id, provider: data.providers && Object.hasOwn(data.providers, id) ? data.providers[id] : undefined })),
      defaultModel: agent.profile.model ?? data.defaultModel,
      fetchedAt: data.fetchedAt,
      recorded: false,
    }
  })

  app.get<{ Params: { id: string }; Querystring: { model?: string; recover?: string; revision?: string; directory?: string; refresh?: string; detail?: string } }>("/api/admin/digital-employee/agents/:id/models", async (req, reply) => {
    const agent = owned(req, reply, req.params.id)
    if (!agent) return
    const model = req.query.model ?? agent.profile.model
    if (model !== undefined && (typeof model !== "string" || !ACP_MODEL_ID.test(model)))
      return reply.code(400).send({ error: "请选择当前助手提供的模型" })
    if (req.query.revision !== undefined && req.query.revision !== agent.fingerprint)
      return reply.code(409).send({ error: "助手配置已变化，请重新读取模型" })
    const recover = req.query.recover === "1" && agent.profile.preset !== "codeagent"
    if (recover && hostOffline(agent)) return reply.code(409).send({ error: HOST_OFFLINE })
    if (req.query.directory === "1" && hasDirectory(agent)) {
      reply.header("Cache-Control", "no-store")
      if (hostOffline(agent)) return reply.code(409).send({ error: HOST_OFFLINE })
      const previous = directory.read(agent)
      const detail = req.query.detail === "1" && model && previous?.choices.some(c => c.id === model && !c.verifiedAt)
      try {
        const data = !previous || req.query.refresh === "1" || detail
          ? await directory.sync(agent, detail ? model : undefined) : previous
        if (!currentAgent(agent)) return reply.code(404).send({ error: NO_AGENT })
        const ids = data.choices.map(c => c.id)
        const selected = model ?? data.defaultModel
        const resolved = selected && resolveModelId(agent.profile.preset, ids, selected)
        const alias = selected && resolved && resolved !== selected
        if (alias) ids[ids.indexOf(resolved)] = selected
        const enabled = runtime.turns?.controls(agent) !== false
        const choices = data.choices.map(({ id, provider, verifiedAt, thought }, i) => ({
          id: ids[i]!, provider, verifiedAt, thought: enabled ? thought : undefined,
        }))
        return { ids, choices, fetchedAt: data.fetchedAt, defaultModel: data.defaultModel, skills: data.skills,
          thought: choices.find(c => c.id === selected)?.thought,
          compact: enabled && data.compact, requiresControlUpdate: !enabled || undefined }
      } catch (error) {
        if (!currentAgent(agent)) return reply.code(404).send({ error: NO_AGENT })
        if (recover && error instanceof AcpError && error.code === ACP_HOST_BUSY)
          return reply.code(202).send({ pending: true, revision: agent.fingerprint, previousIds: previous?.choices.map(c => c.id) })
        return reply.code(409).send({ error: publicRunError(error) })
      }
    }
    const catalog = await modelCatalog(agent, model, reply, recover)
    if (catalog) return visibleModels(agent, catalog)
  })

  async function modelCatalog(agent: CatalogAgent, model: string | undefined, reply: FastifyReply, recover = false) {
    const cacheKey = modelKey(agent.id, model)
    const cached = modelLists.get(cacheKey)
    const previous = cached?.ownerId === agent.ownerId && cached.fingerprint === agent.fingerprint ? cached : undefined
    if (previous && previous.fetchedAt + CATALOG_FRESH_MS > Date.now()) return previous

    // Only a live picker asks again. Do not hold a daemon stream or enqueue a
    // background probe after the viewer leaves. Expired IDs are display-only.
    function defer() {
      if (!currentAgent(agent)) { reply.code(404).send({ error: NO_AGENT }); return }
      if (hostOffline(agent)) { reply.code(409).send({ error: HOST_OFFLINE }); return }
      const visible = previous && previous.fetchedAt + CATALOG_DISPLAY_MS > Date.now()
      reply.header("Cache-Control", "no-store").code(202).send({
        pending: true, revision: agent.fingerprint, previousIds: visible ? previous.ids : undefined,
      })
    }

    const key = JSON.stringify([agent.ownerId, cacheKey, agent.fingerprint])
    let pending = pendingModels.get(key)
    if (!pending) {
      // 只等请求开始前已在同一电脑上的探测，避免相互等待。正式任务不走这条路径。
      const previousProbe = activeProbes.get(probeHost(agent))
      if (recover && (macTaskActive(agent) || (agent.host.os === "macos" && previousProbe))) {
        defer()
        return
      }
      const replies = new Set<FastifyReply>()
      const signal = AbortSignal.timeout(25_000)
      const result = readModels(agent, model, signal).catch(async error => {
        if (!previousProbe || previousProbe.claimed || !(error instanceof AcpError && error.code === ACP_HOST_BUSY)) throw error
        // 每次释放最多唤醒一个请求。等待和补试共用本次请求原有的截止时间。
        previousProbe.claimed = true
        if (!await previousProbe.released) throw error
        // Mac 在探测退出后还要复查负载。补试即使最终被拒，也会在复查期间短暂占用名额。
        for (;;) {
          if (signal.aborted || ![...replies].some(r => !r.raw.destroyed)) throw error
          if (!macTaskActive(agent)) break
          await delay(200, undefined, { signal }).catch(() => { throw error })
        }
        const current = currentAgent(agent)
        if (current) return readModels(current, model, signal)
      }).finally(() => pendingModels.delete(key))
      pending = { result, replies }
      pendingModels.set(key, pending)
    }
    pending.replies.add(reply)
    try {
      const catalog = await pending.result
      if (!catalog || !currentAgent(agent)) {
        reply.code(404).send({ error: NO_AGENT })
        return
      }
      const now = Date.now()
      for (const [id, entry] of modelLists)
        if (entry.fetchedAt + CATALOG_DISPLAY_MS <= now) modelLists.delete(id)
      const entry = { ownerId: agent.ownerId, fingerprint: agent.fingerprint, ...catalog, fetchedAt: now }
      if (catalog.ids.length) modelLists.set(cacheKey, entry)
      else modelLists.delete(cacheKey)
      return entry
    } catch (error) {
      if (recover && error instanceof AcpError && error.code === ACP_HOST_BUSY) defer()
      else reply.code(409).send({ error: publicRunError(error) })
    }
    finally { pending.replies.delete(reply) }
  }

  app.get("/api/admin/digital-employee/agents", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const visible = [...openbot.catalog(who.userId).agents.values()].filter(agent => visibleTo(agent, who.userId))
    if (visible.some(agent => !agent.openbot && agent.ownerId === who.userId && !agent.offline)) preview.warm()
    const presence = visible.length ? runtime.presence?.(visible.map(agent => agent.host)) : undefined
    return {
      agents: visible.map(agent => ({
        ...store.roster(who.userId, agent.id),
        ...(!agent.openbot && runtime.turns?.requirements(agent, agent.ownerId === who.userId)),
        ...(agent.ownerId === who.userId
          ? { cwd: agent.profile?.cwd, hostId: agent.host.id }
          : { avatar: store.roster(agent.ownerId, agent.id).avatar }),
        id: agent.id, name: agent.name, description: agent.profile?.preset ?? "OpenBot",
        ...(agent.ownerId === who.userId && agent.profile?.model ? { defaultModel: agent.profile.model, defaultThought: agent.profile.thought } : {}),
        shared: agent.ownerId !== who.userId, enabled: !agent.offline,
        // 对共享使用者只给在线状态；电脑标识仅供所有者定位自己的设备。
        online: presence?.[agent.host.id]?.state === "online",
        ...(!agent.openbot && !agent.offline && agent.ownerId === who.userId && agent.host.ownerId === who.userId
          ? { daemonUpdate: activeUpdate(presence?.[agent.host.id]) } : {}),
      })),
    }
  })

  app.get<{ Querystring: { from?: unknown; to?: unknown } }>("/api/admin/digital-employee/activity", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    reply.header("Cache-Control", "no-store")
    const { from, to } = req.query
    const range = parseActivityRange(from, to)
    if ((from !== undefined || to !== undefined) && !range) return reply.code(400).send({
      error: `请选择有效的开始和结束日期，最多 ${ACTIVITY_RANGE_MAX_DAYS} 天`,
    })
    const visible = [...openbot.catalog(who.userId).agents.values()].filter(agent => visibleTo(agent, who.userId))
    const activity = store.activity(who.userId, visible.map(agent => agent.id), range)
    if (!activity) return reply.code(400).send({ error: "统计日期不能晚于今天" })
    // The list uses already reported models. Rendering it must never start a probe.
    const modelCounts = visible.flatMap(agent => {
      if (agent.openbot || (agent.ownerId !== who.userId && agent.offline)) return []
      if (hasDirectory(agent)) {
        const snapshot = directory.read(agent)
        return snapshot ? [{ agentId: agent.id, total: snapshot.choices.length }] : []
      }
      if (agent.ownerId !== who.userId || agent.offline || hostOffline(agent)) return []
      const cached = modelLists.get(modelKey(agent.id, agent.profile.model))
      return cached?.ownerId === agent.ownerId && cached.fingerprint === agent.fingerprint &&
        cached.fetchedAt + CATALOG_FRESH_MS > Date.now() ? [{ agentId: agent.id, total: cached.ids.length }] : []
    })
    return { ...activity, modelCounts }
  })

  app.get("/api/admin/digital-employee/conversations", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const query = req.query as { agentId?: unknown }
    const agentId = typeof query.agentId === "string" ? query.agentId : undefined
    const { agents } = openbot.catalog(who.userId)
    // 已停用的助手仍有只读历史；被取消共享或已删除的助手从列表里消失，会话数据保留，重新共享后回来。
    const conversations = store.list(who.userId).filter(item => !agentId || item.agentId === agentId)
      .filter(item => visibleTo(agents.get(item.agentId), who.userId))
    return { conversations }
  })

  app.post("/api/admin/digital-employee/search", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const { query, conversationId, offset = 0 } = (req.body ?? {}) as Record<string, unknown>
    if (typeof query !== "string" || !query.trim() || query.length > 100 || query.includes("\0") ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
        (conversationId !== undefined && (typeof conversationId !== "string" || !conversationId || conversationId.length > 128)))
      return reply.code(400).send({ error: "请输入 1 至 100 个字符的关键词" })
    const agents = [...openbot.catalog(who.userId).agents.values()].filter(a => visibleTo(a, who.userId))
    reply.header("Cache-Control", "private, no-store")
    return store.search(who.userId, agents.map(a => a.id), query.trim(), conversationId, offset)
  })

  app.post<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/branch", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const { agent, conversation } = scope
    if (!scope.usable || (conversation.cwd && (agent.ownerId !== scope.who.userId || !store.sameHost(conversation.id, agent.host.id))))
      return reply.code(409).send({ error: "当前助手不可用或已更换电脑" })
    const anchor = (req.body as { messageId?: unknown } | null)?.messageId
    const branch = typeof anchor === "string" && anchor.length <= 128 && store.branch(conversation, anchor)
    if (!branch) return reply.code(400).send({ error: "请选择本会话中已完成的消息" })
    return { conversation: branch }
  })

  app.post("/api/admin/digital-employee/conversations", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const body = (req.body ?? {}) as { agentId?: unknown; title?: unknown; cwd?: unknown }
    const agentId = typeof body.agentId === "string" ? body.agentId : ""
    const agent = openbot.find(who.userId, agentId)
    if (!visibleTo(agent, who.userId)) return reply.code(404).send({ ok: false, error: NO_AGENT })
    if (agent.offline) {
      return reply.code(409).send({ ok: false, code: "assistant_disabled", error: agent.ownerId === who.userId ? "助手已停用，可在助手管理中重新启用" : "助手已被所有者停用" })
    }
    if (hostOffline(agent)) return reply.code(409).send({ ok: false, code: "assistant_host_offline", error: HOST_OFFLINE })
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, MAX_TITLE) : "新会话"
    // 没有指定标题时，如果这个助手下已经有一个还没发过消息的会话，直接回到它，不再新建一个空的「新会话」。
    const personal = agent.ownerId === who.userId && !agent.openbot
    let cwd = personal ? agent.profile.cwd : undefined
    if (body.cwd !== undefined) {
      const path = personal && typeof body.cwd === "string" && agent.host.ownerId === who.userId &&
        (agent.host.os === "windows" ? normalizeDirectoryPath(body.cwd) : posixDirectory(body.cwd))
      if (!path) return reply.code(400).send({ error: "请选择本人助手的有效绝对目录" })
      if (path !== agent.profile.cwd) {
        // Check each segment under the volume root before trusting a typed path.
        const fs = agent.host.os === "windows" ? win32 : posix
        const root = fs.parse(path).root
        try {
          const page = await deps.acpDaemon?.workspace(agent.host.id, {
            root, path: path.slice(root.length).split(fs.sep).join("/"), action: "list", offset: 0, skipGit: true,
          }, agent.nodeGeneration)
          if (!page || page.missing || !Array.isArray(page.entries)) throw Error()
        } catch { return reply.code(409).send({ error: "无法访问这个目录，请重新选择" }) }
        const current = openbot.find(who.userId, agentId)
        if (!usableBy(current, who.userId) || current.ownerId !== who.userId || current.fingerprint !== agent.fingerprint)
          return reply.code(409).send({ error: "助手配置已变更，请重新选择目录" })
      }
      cwd = path
    }
    const host = cwd ? agent.host.id : undefined
    const empty = title === "新会话" && store.findEmpty(who.userId, agentId, cwd, host)
    if (empty) return { conversation: empty }
    // Only a new conversation may inherit the profile. Without a fresh
    // directory, defer unknown fields to the first verified native turn.
    let defaults
    if (personal && hasDirectory(agent)) {
      const { model, thought } = agent.profile
      const choice = !thought ? directory.selection(agent, model) : undefined
      const selected = model ?? choice?.selected
      if (selected) defaults = { model: selected, thought: thought ?? choice?.thought?.current }
    }
    return { conversation: store.create(who.userId, agentId, title, cwd, host, defaults) }
  })

  app.patch<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const manual = (req.body as { manualUnread?: unknown } | null)?.manualUnread
    if (manual === true || typeof manual === "string") {
      store.markUnread(scope.conversation.id,scope.who.userId,manual === true ? null : manual)
      return { conversation: store.get(scope.conversation.id,scope.who.userId) }
    }
    const receipt = (req.body as { readReplyId?: unknown } | null)?.readReplyId
    if (receipt !== undefined) {
      const readReplyId = typeof receipt === "string" && receipt.length === 36 &&
        store.markRead(scope.conversation.id, scope.who.userId, receipt)
      if (!readReplyId) return reply.code(400).send({ error: "无效的回复位置" })
      return { readReplyId }
    }
    const removal = (req.body as { removeQueued?: unknown } | null)?.removeQueued
    if (removal !== undefined) {
      if (typeof removal !== "string" || !store.removeQueued(scope.conversation.id, removal))
        return reply.code(409).send({ error: "消息已发送或已移除，请刷新查看" })
      return { queue: store.queue(scope.conversation.id) }
    }
    const body = (req.body ?? {}) as { title?: unknown; pinned?: unknown; archived?: unknown; model?: unknown; thought?: unknown }
    if (typeof body.pinned === "boolean") return { conversation: store.preference(scope.conversation.id, scope.who.userId, "pinned", body.pinned) }
    if (body.archived !== undefined || body.model !== undefined || body.thought !== undefined) {
      const { agent, conversation, who } = scope
      if (activeRuns.has(conversation.id) || conversation.status === "running" || conversation.status === "waiting_input") {
        return reply.code(409).send({ error: "请等本轮回复完成后再操作" })
      }
      if (typeof body.archived === "boolean") {
        if (body.archived) { leases.get(conversation.id)?.connection.close(); leases.delete(conversation.id) }
        return { conversation: store.preference(conversation.id, who.userId, "archived", body.archived) }
      }
      // Stamp before the asynchronous model probe so slow lookups cannot reorder edits.
      const modifiedAt = lastSettingsRequest = Math.max(Date.now(), lastSettingsRequest + 1, (conversation.settingsAt ?? 0) + 1)
      const saveSettings = async (model: string, thought: string) => {
        const saved = store.modelPreference(conversation.id, who.userId, model, thought, modifiedAt)
        if (!saved) return reply.code(404).send({ error: NO_CONVERSATION })
        // A bound desktop may take seconds to acknowledge. Keep its per-scope
        // serialization alive and recheck synchronization before sending a prompt.
        const work = runtime.turns?.syncSettings(saved)
        const sync = work && await Promise.race([work, delay(120, "pending" as const, { ref: false })])
        const updated = conversationScope(req, reply, saved.id)
        if (!updated) return
        return { conversation: updated.conversation, sync: (updated.conversation.settingsAt ?? 0) > modifiedAt ? "newer" : sync }
      }
      const model = conversation.model ?? agent.profile?.model
      if (body.thought !== undefined) {
        const choice = body.model ?? conversation.model ?? ""
        if (agent.openbot || agent.ownerId !== who.userId || !scope.usable || typeof body.thought !== "string" ||
            body.model === null || typeof choice !== "string" || (choice && !ACP_MODEL_ID.test(choice)))
          return reply.code(400).send({ error: "请选择当前助手支持的模型和思考深度" })
        if (hostOffline(agent)) return reply.code(409).send({ error: HOST_OFFLINE })
        const switching = choice !== (conversation.model ?? "")
        // Clearing both overrides leaves selection to the assistant, even if it no longer lists the old model.
        const reset = body.model === "" && body.thought === ""
        if (!reset && (body.thought || switching)) {
          if (body.thought && (!/^[a-zA-Z0-9_.:-]{1,100}$/.test(body.thought) || runtime.turns?.controls(agent) === false))
            return reply.code(400).send({ error: "请选择当前助手支持的思考深度" })
          // Only the target model can advertise its levels. Recheck the original selection after probing.
          const target = choice || agent.profile.model
          const list = hasDirectory(agent) && directory.read(agent)
            ? await directory.confirm(agent, target).catch(error => {
                reply.code(409).send({ error: publicRunError(error) })
              })
            : await modelCatalog(agent, target, reply)
          if (!list) return
          const latest = conversationScope(req, reply, conversation.id)
          if (!latest) return
          if (!latest.usable || latest.agent.ownerId !== who.userId || latest.agent.fingerprint !== agent.fingerprint ||
              latest.conversation.archived !== conversation.archived ||
              (agent.profile.preset !== "codex" && (latest.conversation.model !== conversation.model || latest.conversation.thought !== conversation.thought)) ||
              activeRuns.has(conversation.id) || latest.conversation.status === "running" || latest.conversation.status === "waiting_input")
            return reply.code(409).send({ error: "会话已变化，请重新选择模型和思考深度" })
          if (target && !list.ids.includes(target))
            return reply.code(400).send({ error: "请选择当前助手提供的模型" })
          const levels = runtime.turns?.controls(agent) === false ? undefined : list.thought
          if (body.thought ? !levels?.values.includes(body.thought) : levels)
            return reply.code(400).send({ error: "请选择当前助手支持的思考深度" })
        }
        if (!switching && body.thought === (conversation.thought ?? "") && agent.profile.preset !== "codex") return { conversation }
        if (switching) {
          leases.get(conversation.id)?.connection.close()
          leases.delete(conversation.id)
        }
        return saveSettings(choice, body.thought)
      }
      const list = modelLists.get(modelKey(agent.id, model))
      if (agent.openbot || agent.ownerId !== who.userId || !scope.usable || typeof body.model !== "string" ||
        (body.model && (list?.ownerId !== agent.ownerId || list.fingerprint !== agent.fingerprint ||
          list.fetchedAt + CATALOG_FRESH_MS <= Date.now() || !list.ids.includes(body.model)))) {
        return reply.code(400).send({ error: "请选择当前助手提供的模型" })
      }
      if (body.model === (conversation.model ?? "")) return { conversation }
      leases.get(conversation.id)?.connection.close()
      leases.delete(conversation.id)
      if (agent.profile.preset === "codex") return saveSettings(body.model, "")
      return { conversation: store.preference(conversation.id, who.userId, "model", body.model) }
    }
    const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : ""
    if (!title || Array.from(title).length > MAX_TITLE || /\u0000/.test(title)) {
      return reply.code(400).send({ ok: false, error: `会话标题须为 1 至 ${MAX_TITLE} 个字符` })
    }
    // 标题是本人会话的私人命名：后写覆盖，不带版本号，也不动更新时间与列表排序。
    const conversation = store.rename(scope.conversation.id, scope.who.userId, title)
    if (!conversation) return reply.code(404).send({ ok: false, error: NO_CONVERSATION })
    return { conversation }
  })

  app.delete<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    // 先停掉可能在跑的这一轮并等它收尾，再删记录：中途不会有写库把已删除的会话又写回来。
    if (await stopRun(scope.conversation.id))
      return reply.code(409).send({ error: "正在确认任务停止，请稍后再删除会话" })
    if (!store.delete(scope.conversation.id, scope.who.userId)) return reply.code(404).send({ ok: false, error: NO_CONVERSATION })
    return { ok: true }
  })

  app.get<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/export", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const { id, title, agentId, createdAt, updatedAt, model, status, archived, pinned } = scope.conversation
    reply.header("Cache-Control", "private, no-store")
    return {
      version: 1, exportedAt: new Date().toISOString(),
      conversation: { id, title, agentId, agentName: scope.agent.name, createdAt, updatedAt, model, status, archived, pinned },
      messages: store.messages(id).map(publicMessage), asks: store.asks(id).map(publicAsk),
    }
  })

  app.get<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/messages", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const { id, status } = scope.conversation
    const { limit, before, after, around } = req.query as Record<string, unknown>
    if ((limit !== undefined && (typeof limit !== "string" || !/^(?:[1-9]\d?|100)$/.test(limit))) ||
        [before, after, around].filter(value => value !== undefined).length > 1 ||
        [before, after, around].some(value => value !== undefined && (typeof value !== "string" || !value || value.length > 128)))
      return reply.code(400).send({ error: "聊天记录分页参数无效" })
    // 兼容旧客户端的完整快照。新页面按游标读取，导出仍取全量。
    const paged = limit !== undefined || before !== undefined || after !== undefined
    const page = typeof around === "string" ? store.around(id, around) : paged ? store.messagePage(id, Number(limit ?? 100), before as string | undefined, after as string | undefined) : undefined
    if (page === null) return reply.code(404).send({ error: "未找到对应的聊天记录" })
    const asks = store.asks(id, page?.messages.map(message => message.id))
    return {
      ...(page && { hasOlder: page.hasOlder, hasNewer: page.hasNewer }),
      notice: activeRuns.get(id)?.notice, queue: store.queue(id), messages: (page?.messages ?? store.messages(id)).map(publicMessage),
      asks: asks.filter(ask => ask.status === "pending").map(publicAsk),
      askHistory: asks.filter(ask => ask.status !== "pending" && (ask.status !== "cancelled" || asRecord(ask.payload)?.codexAsync)).map(publicAsk),
      status, lastEventId: store.latestEventId(id),
    }
  })

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/api/admin/digital-employee/conversations/:id/events", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const afterValue = req.query.after ?? "0"
    // after=latest 只定位游标：取本会话当前最大事件 id，下面按该游标取事件（此刻为空），调用方据此从现在开始轮询而不重放历史。
    const after = afterValue === "latest" ? store.latestEventId(scope.conversation.id) : /^\d{1,16}$/.test(afterValue) ? Number(afterValue) : Number.NaN
    if (!Number.isSafeInteger(after) || after < 0) return reply.code(400).send({ ok: false, error: "事件游标无效" })
    const fetched = store.events(scope.conversation.id, after, POLL_MAX)
    // 损坏的事件（payload 解不出或形状不对）直接过滤，不让单条坏记录把整个轮询接口变成 500；
    // 游标与 hasMore 按实际取到的行计算，坏记录不会让客户端停在同一位置反复拉取。
    const events = fetched.flatMap(renderEvent)
    return { queue: store.queue(scope.conversation.id), events, lastEventId: fetched.at(-1)?.id ?? after, hasMore: fetched.length === POLL_MAX, status: store.get(scope.conversation.id, scope.conversation.ownerId)?.status ?? "idle" }
  })

  app.post<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/collaboration", async (req, reply) => {
    const scope = conversationScope(req,reply,req.params.id)
    if (!scope) return
    const {conversation:c, agent, who} = scope
    if (agent.ownerId !== who.userId) return reply.code(404).send({error:NO_CONVERSATION})
    const body = z.strictObject({enabled:z.boolean(),revision:z.uuid().nullable()}).safeParse(req.body)
    if (!body.success) return reply.code(400).send({error:"同步设置无效"})
    const binding = store.binding(c.id)
    const {enabled,revision} = body.data
    if (!binding || (enabled && (!scope.usable || c.archived || !runtime.turns?.collaboration(c)?.available ||
        !["desktop","changed","ready"].includes(runtime.turns.sessionOwnership(c) ?? ""))))
      return reply.code(409).send({error:"请等待原会话连接并完成检查"})
    if (!store.configureSync(c.id,binding,enabled,revision))
      return reply.code(409).send({error:"同步设置已变化，请刷新后重试"})
    runtime.turns?.refreshOwnership(c)
    return {ok:true}
  })

  app.get<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/settings", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const { conversation: c, agent, who } = scope
    if (!scope.usable || agent.ownerId !== who.userId || !["codex", "zcode", "deepseek"].includes(agent.profile?.preset ?? ""))
      return reply.code(404).send({ error: NO_CONVERSATION })
    const control = runtime.turns?.sessionOwnership(c)
    return { model: c.model, thought: c.thought, settingsAt: c.settingsAt, control,
      collaboration: runtime.turns?.collaboration(c),
      watching: !!control && control !== "background" || !!runtime.turns?.settingsTarget(c) }
  })

  app.post<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/messages", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    const body = (req.body ?? {}) as { clientMessageId?: unknown; text?: unknown; mode?: unknown; resume?: unknown; replyId?: unknown; turn?:unknown; item?:unknown }
    const id = scope.conversation.id
    const mode = body.mode ?? "tail"
    const native = mode === "steer" || mode === "queue" || mode === "remove"
    if (mode !== "tail" && mode !== "first" && mode !== "now" && !native) return reply.code(400).send({ error: "发送方式无效" })
    if (native && ((mode === "remove" ? typeof body.item !== "string" || !/^[a-f0-9]{64}$/.test(body.item) : body.item !== undefined) ||
        typeof body.turn!=="string" || !/^[a-f0-9]{64}$/.test(body.turn) ||
        body.resume!==undefined || body.replyId!==undefined)) return reply.code(400).send({error:"补充消息无效"})
    const head = store.queue(id)[0]
    if (body.resume !== undefined && (!head || head.clientMessageId !== body.resume || activeRuns.has(id)))
      return reply.code(409).send({ error: "队列已变化，请刷新查看" })
    if (head && body.resume === head.clientMessageId) Object.assign(body, head)
    const clientMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId : ""
    const text = typeof body.text === "string" ? mode === "remove" ? body.text : body.text.trim() : ""
    if (!/^[\w-]{8,100}$/.test(clientMessageId) || !text || text.length > MAX_TEXT || /\u0000/.test(text)) {
      return reply.code(400).send({ ok: false, error: `消息内容无效，文本须为 1 至 ${MAX_TEXT} 字符并提供有效请求 ID` })
    }
    const prior = store.findClientMessage(scope.conversation.id, clientMessageId)
    if (prior) return { message: publicMessage(prior), conversation: scope.conversation, queue: store.queue(id) }
    if (store.held(id)) return reply.code(409).send({ error: "原任务停止状态未确认，请在目标电脑核对后使用新会话" })
    if (activeRuns.get(id)?.stopping) return reply.code(409).send({ error: "正在确认上一轮是否停止，请稍后再发送" })
    if (body.resume === undefined && head) {
      const queue = store.queue(id)
      if (queue.some(item => item.clientMessageId === clientMessageId)) return { queue, conversation: scope.conversation }
    }
    // 助手停用后不再开新的运行（在途的那一轮照常收尾或由本人停止）；历史仍可读。
    if (!scope.usable) return reply.code(409).send({ ok: false, code: "assistant_unavailable", error: unavailableText(scope.agent, scope.who.userId) })
    if (scope.conversation.archived) return reply.code(409).send({ error: "请先恢复已归档会话" })
    if (hostOffline(scope.agent)) return reply.code(409).send({ ok: false, code: "assistant_host_offline", error: HOST_OFFLINE })
    if (!scope.agent.openbot && runtime.turns) {
      const needed = runtime.turns.requirements(scope.agent, scope.agent.ownerId === scope.who.userId)
      const version = needed.requiredDaemon ||
        ((scope.conversation.model || scope.conversation.thought) && needed.selectionDaemon) ||
        ((scope.conversation.thought || text === "/compact") && needed.controlsDaemon)
      if (version) return reply.code(409).send({ code: "daemon_upgrade_required",
        error: `请将目标电脑上的 Daemon 升级到 ${version} 或更高版本，本轮未发送` })
    }
    if (scope.conversation.cwd && (scope.agent.ownerId !== scope.who.userId || !store.sameHost(id, scope.agent.host.id)))
      return reply.code(409).send({ error: "助手电脑已更换，请新建会话" })
    const active = activeRuns.get(id)
    if (native) {
      if (scope.agent.ownerId !== scope.who.userId || !runtime.turns || (scope.agent.profile?.preset !== "codex" && !runtime.turns.collaboration(scope.conversation)?.realtime))
        return reply.code(404).send({ error: NO_CONVERSATION })
      const result = await runtime.turns.steer(
        scope.conversation,
        body.turn as string,
        clientMessageId,
        text,
        mode,
        body.item as string | undefined,
      )
      if (result !== "accepted")
        return reply
          .code(409)
          .send({
            error:
              result === "unknown"
                ? "提交结果待确认，请先核对原会话，避免重复发送"
                : "当前任务或队列已变化，请核对原会话后重试",
          })
      const latest = conversationScope(req, reply, id)
      if (!latest) return
      return { queue: store.queue(id), conversation: latest.conversation }
    }
    if (mode === "now" && body.replyId !== undefined && body.replyId !== active?.replyId)
      return reply.code(409).send({ error: "该轮回复已结束，请确认当前会话后重试" })
    if (active) {
      const result = store.enqueue(id, clientMessageId, text, mode)
      if (result === "full") return reply.code(429).send({ error: "排队消息已达 20 条，请稍后再发" })
      if (result === "added" && mode === "now") {
        active.insertNow = true
        active.controller.abort()
        active.connection?.close()
      }
      return { queue: store.queue(id), conversation: scope.conversation }
    }
    const control = runtime.turns?.sessionOwnership(scope.conversation)
    const sync = store.collaboration(id)
    if (sync?.enabled) {
      const target = runtime.turns?.settingsTarget(scope.conversation)
      const detail = runtime.turns?.collaboration(scope.conversation)
      if (!detail?.available || !target?.policy || !target.generation || target.scope !== sync.scope ||
          !control || control === "background" || mode !== "tail")
        return reply.code(409).send({error:"等待原会话连接，协同时仅支持顺序发送"})
      if (body.resume === undefined && (control === "desktop" || control === "checking" || control === "ready" ||
          control === "changed" && detail.reason === "syncing")) {
        const result = store.enqueue(id,clientMessageId,text,mode,{
          revision:sync.revision,scope:target.scope,nodeId:target.nodeId,generation:target.generation,
          policy:target.policy,username:req.authUser!.username,
        })
        if (result === "full") return reply.code(429).send({error:"排队消息已达 20 条"})
        // A ZCode terminal keeps its live inputs and steering while the next
        // message waits. Handoff still requires a fresh post-enqueue ready probe.
        const watchingTerminal = target.preset === "zcode" && control === "desktop" && detail.realtime && detail.live
        if (!head && !watchingTerminal) runtime.turns?.refreshOwnership(scope.conversation)
        return {queue:store.queue(id),conversation:scope.conversation}
      }
      if (control !== "ready" || store.handoffs(id).length) return reply.code(409).send({error:"请等待桌面端释放会话并完成同步"})
    }
    if (control === "desktop" || control === "offline" || control === "changed" || control === "uncertain") {
      const messages = {
        desktop: "桌面端正在使用此会话，请稍后再试。",
        offline: "桌面助手未连接，请在目标电脑打开客户端。",
        changed: "无法确认桌面与平台的会话记录一致。请核对桌面记录，或从已确认的回复创建分支。",
        uncertain: "上次提交结果尚未确认，请核对桌面记录，避免重复发送。",
      }
      return reply.code(409).send({ error: messages[control] })
    }
    if (head && body.resume === undefined && mode === "tail") {
      if (store.enqueue(id, clientMessageId, text, mode) === "full") return reply.code(429).send({ error: "排队消息已达 20 条" })
      return { queue: store.queue(id), conversation: scope.conversation }
    }
    if (runtime.turns?.settingsTarget(scope.conversation)) {
      const sync = await runtime.turns.syncSettings(scope.conversation)
      const latest = conversationScope(req, reply, id)
      if (!latest) return
      if (sync === "pending" || !latest.usable || latest.conversation.archived || latest.agent.fingerprint !== scope.agent.fingerprint)
        return reply.code(409).send({ error: "会话设置正在同步，请稍后重试。本次提问尚未发送。" })
      scope.conversation = latest.conversation
    }
    const turn = launch(scope.agent, scope.conversation, text, clientMessageId, req.authUser!.username)
    if (turn.kind === "busy") return reply.code(409).send({ error: "会话正在恢复，请刷新重试" })
    return { message: publicMessage(turn.userMessage), conversation: store.get(id, scope.who.userId), queue: store.queue(id) }
  })

  // Both first delivery and a proven pre-submission restart use the exact
  // stored question and history boundary. The dispatch digest guards drift.
  function prepareStart(agent: EmployeeAgent, c: EmployeeConversation, user: EmployeeMessage,
    target: NonNullable<ReturnType<EmployeeTurns["target"]>>, id: string, deadline: number, required: boolean) {
    const text = user.content
    const plan = employeeMode(target.preset) && planningRequest(text)
    const prior = required ? [] : store.recentMessages(c.id, user.id, REPLAY_SCAN)
    // Newest first. A read-only status and its output must not be copied
    // into the first model prompt, even after several consecutive queries.
    const history = target.preset === "codex" ? prior.filter((row, index) => {
      const question = row.role === "assistant" ? prior[index + 1] : row
      return question?.role !== "user" || codexCommand(question.content) !== "status"
    }) : prior
    return {
      t: "turn.start" as const, id, scope: target.scope, deadline, cwd: target.cwd,
      model: target.model, thought: c.ownerId === agent.ownerId ? c.thought : undefined,
      preset: target.preset, required,
      ...(plan ? { planOnly: true as const, text: plan } : { text: withFiles(agent,c,text,text) }),
      history: continuationPrefix(history)?.prompt ?? "",
    }
  }

  function launch(agent: EmployeeAgent, conversation: EmployeeConversation, text: string, clientMessageId: string, username: string) {
    // 用户消息、两条消息事件与「运行中」的助手回复由 store 在一个事务里写入，中途失败时整轮回滚。
    // 幂等重放与会话是否仍在运行的判断也在事务内，这里只处理它的结果。
    const target = !agent.openbot ? runtime.turns?.target(conversation, agent) : undefined
    const binding = store.binding(conversation.id)
    const deadline = Date.now() + RUN_TIMEOUT_MS
    const turn = store.startTurn(conversation.id, text, clientMessageId, target && { ...target, username, deadline })
    if (turn.kind !== "started") return turn
    text = turn.userMessage.content
    const active = newRun(turn.replyMessage.id, !!target, agent)
    active.durableHandoff = !!target?.policy
    activeRuns.set(conversation.id, active)
    auditSharedRun(username, agent, conversation.ownerId)
    let done: Promise<void>
    const selected = !agent.openbot && conversation.ownerId === agent.ownerId && conversation.model
    // The isolated probe can omit private providers loaded by the bound writer.
    // Send the exact selection to that writer, which must verify it before prompt.
    // New sessions and preference changes still require catalog membership.
    const nativeSelection = target && binding === target.scope && selected === target.model &&
      deps.acpDaemon?.hub?.nodeStatus(target.nodeId).hello?.sessionOwnership
    const catalog = selected && !nativeSelection && !agent.openbot && hasDirectory(agent)
      ? directory.selection(agent, selected) : undefined
    if (selected && catalog && !resolveModelId(agent.profile.preset, catalog.ids, selected)) {
      store.finishRun(conversation.id, active.replyId, "所选模型已不可用，请重新选择模型", "failed")
      done = Promise.resolve()
    } else if (
      (binding && binding !== target?.scope) ||
      (!agent.openbot && deps.acpDaemon?.hub && agent.nodeGeneration !== deps.acpDaemon.generation(agent.host.id))
    ) {
      store.finishRun(conversation.id, active.replyId, "原生会话归属已变化或电脑版本不支持恢复，未新建会话", "failed")
      done = Promise.resolve()
    } else if (target) {
      const id = active.replyId
      done = runtime.turns!.track(
        { ...target, id, conversationId: conversation.id, ownerId: conversation.ownerId, username, deadline },
        active, prepareStart(agent,conversation,turn.userMessage,target,id,deadline,!!binding),
      )
    } else if (!agent.openbot && runtime.turns && employeeMode(agent.profile.preset)) {
      // Queued work can outlive a node connection. Never fall back to a legacy stream.
      store.finishRun(conversation.id, active.replyId, "无法确认电脑连接和自主执行能力，本轮未发送", "failed")
      done = Promise.resolve()
    } else done = runPrompt(agent, conversation, text, turn.userMessage, turn.replyMessage, active)
    followUp(done, active, conversation, agent, username)
    return turn
  }

  function followUp(done:Promise<void>,active:ActiveRun,conversation:EmployeeConversation,agent:EmployeeAgent,username:string) {
    const runKey = conversation.id
    active.done = done.then(
      () => undefined,
      (error: unknown) => { log("数字员工", `会话 ${conversation.id} 本轮收尾异常: ${errorText(error)}`) },
    ).finally(() => {
      if (activeRuns.get(runKey) !== active) return
      activeRuns.delete(runKey)
      if (!active.insertNow && (active.controller.signal.aborted || !store.completed(active.replyId))) return
      if (active.durableHandoff) return runtime.turns?.handoff(runKey)
      const next = store.queue(runKey)[0]
      if (!next) return
      // 同一运行槽内串行交接。每轮重新校验成员、共享、电脑状态与配置归属。
      const current = store.get(runKey, conversation.ownerId)
      const target = openbot.find(conversation.ownerId, agent.id)
      if (!current || current.archived || !usableBy(target, conversation.ownerId) ||
          target.fingerprint !== agent.fingerprint || hostOffline(target) ||
          (deps.auth && !deps.auth.isAccountEnabled(conversation.ownerId))) return
      launch(target, current, next.text, next.clientMessageId, username)
    }).catch(() => log("数字员工", "队列已暂停，请重新打开会话后继续"))
  }

  app.post<{ Params: { id: string; askId: string } }>("/api/admin/digital-employee/conversations/:id/asks/:askId/answer", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    if (!scope.usable) return reply.code(409).send({ ok: false, code: "assistant_unavailable", error: unavailableText(scope.agent, scope.who.userId) })
    const active = activeRuns.get(scope.conversation.id)
    const ask = store.getAsk(req.params.askId, scope.conversation.id)
    if (!active || !ask || ask.status !== "pending") return reply.code(409).send({ ok: false, error: "问题已结束或不存在，请刷新会话" })
    const body = { ...(req.body ?? {}) } as { answers?: unknown; action?: unknown }
    const codexAsync = asRecord(ask.payload)?.codexAsync === true
    const action = body.action
    if (action !== undefined && (!codexAsync || (action !== "decline" && action !== "cancel")))
      return reply.code(400).send({ ok: false, error: "此问题不支持该操作" })
    const pending = active.asks.get(ask.id)
    // 问题列表形状不对说明这条 ASK 记录已损坏：按无法回答处理，不让它把接口变成 500。
    const fields = askFields(ask.payload)
    if (action && fields) body.answers = fields.map(() => [])
    if (!pending || !Array.isArray(body.answers) || !fields) return reply.code(400).send({ ok: false, error: "回答格式无效" })
    if (body.answers.length !== fields.length) return reply.code(400).send({ ok: false, error: "回答数量与问题不匹配" })
    const content: Record<string, string | number | boolean | string[]> = {}
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]!
      const raw = body.answers[index]
      if (!Array.isArray(raw) || raw.some(item => typeof item !== "string")) return reply.code(400).send({ ok: false, error: "回答格式无效" })
      const values = raw as string[]
      if (field.required && values.length === 0) return reply.code(400).send({ ok: false, error: "请回答所有必填问题" })
      if (!values.length) continue
      if (field.type !== "array" && values.length !== 1) return reply.code(400).send({ ok: false, error: "每道单选题只能提交一个答案" })
      if (field.type === "array") {
        if (new Set(values).size !== values.length) return reply.code(400).send({ ok: false, error: "多选答案不能重复" })
        if (values.length > (field.maxItems ?? 50) || values.length < (field.minItems ?? 0) || values.some(value => !field.options?.some(option => option.value === value))) return reply.code(400).send({ ok: false, error: "多选答案不符合问题要求" })
        if (values.length) content[field.name] = values
      } else if (field.type === "boolean") {
        if (values.length && values[0] !== "true" && values[0] !== "false") return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        if (values.length) content[field.name] = values[0] === "true"
      } else if (field.type === "number" || field.type === "integer") {
        // 数值答案只认严格的十进制写法（整数不带小数点，小数点两侧都有数字）。空白、首尾空格、
        // 十六进制（0x1F）、指数（1e3）、Infinity、NaN 经 Number() 会被悄悄变成 0 或别的数值，一律拒绝。
        const value = values[0]!
        if (!(field.type === "integer" ? INTEGER_TEXT : DECIMAL_TEXT).test(value)) return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        const number = Number(value)
        if (!Number.isFinite(number) || (field.type === "integer" && !Number.isSafeInteger(number)) || (field.minimum !== undefined && number < field.minimum) || (field.maximum !== undefined && number > field.maximum)) return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        content[field.name] = number
      } else {
        const value = values[0] ?? ""
        if (field.required && !value.trim() || value.length > (field.maxLength ?? 4000) || value.length < (field.minLength ?? 0) || (field.options?.length && value && !field.options.some(option => option.value === value))) return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        if (value) content[field.name] = value
      }
    }
    if (codexAsync && !action && !hasCodexAnswer(content)) return reply.code(400).send({ ok: false, error: emptyCodexAnswer })
    if (active.managed) {
      if (!runtime.turns?.answer(active.replyId, ask.id, pending.requestId, content, action ? [] : body.answers as string[][], codexAsync, action))
        return reply.code(409).send({ ok: false, error: "问题已结束或回答未能提交" })
      active.asks.delete(ask.id)
      return { ok: true }
    }
    if (pending.answer) {
      active.asks.delete(ask.id)
      try {
        await pending.answer(String(content.answer))
      } catch {
        if (!active.controller.signal.aborted) active.asks.set(ask.id, pending)
        return reply.code(409).send({ error: "OpenBot 问题已结束或回答未能提交" })
      }
      if (active.controller.signal.aborted || activeRuns.get(scope.conversation.id) !== active)
        return reply.code(409).send({ error: "问题已结束" })
    } else {
      const outcome = active.connection?.answerElicitation(pending.requestId, action ? { action } : { action: "accept", content }, pending.sessionId)
      if (outcome !== "ok") return reply.code(409).send({ ok: false, error: "问题已结束或回答未能提交" })
    }
    // ASK 置为已回答、会话回到运行中与状态事件由 store 在一个事务里写入。
    store.answerAsk(scope.conversation.id, ask.id, action ? [] : body.answers as string[][], undefined,
      action === "decline" ? "declined" : action === "cancel" ? "dismissed" : codexAsync ? "submitted" : "answered")
    active.asks.delete(ask.id)
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/cancel", async (req, reply) => {
    const scope = conversationScope(req, reply, req.params.id)
    if (!scope) return
    // A slow stop from another device must never abort the subsequent turn.
    const replyId = (req.body as { replyId?: unknown } | null)?.replyId
    if (replyId !== undefined && activeRuns.get(scope.conversation.id)?.replyId !== replyId)
      return reply.code(409).send({ error: "该轮回复已结束，当前任务未被中断" })
    const turn = (req.body as { turn?: unknown } | null)?.turn
    if (turn !== undefined) {
      if (
        typeof turn !== "string" ||
        !/^[a-f0-9]{64}$/.test(turn) ||
        !scope.usable ||
        scope.agent.ownerId !== scope.who.userId ||
        !["codex","deepseek","zcode"].includes(scope.agent.profile?.preset ?? "") ||
        !runtime.turns ||
        scope.conversation.archived ||
        hostOffline(scope.agent)
      )
        return reply.code(409).send({ error: "当前任务无法中断，请核对原会话" })
      const outcome = await runtime.turns.steer(scope.conversation, turn, randomUUID(), "interrupt", "interrupt")
      if (outcome !== "accepted")
        return reply
          .code(409)
          .send({ error: outcome === "unknown" ? "停止结果待确认，请核对原会话" : "该轮回复已结束或暂时无法中断" })
      return reply.code(202).send({ ok: true, stopping: true })
    }
    if (await stopRun(scope.conversation.id))
      return reply.code(202).send({ ok: true, stopping: true })
    if (activeRuns.has(scope.conversation.id)) return { ok: true }
    // 收敛遗留的运行态：运行中的助手回复（连同对应的消息事件）、待答 ASK 与会话状态一次事务改为「已中断」。
    // 活动运行由上面的中止完成收尾，这里只补它没写成的那部分；没有活动运行时（上次运行不在本进程里结束、
    // 或收尾写库失败）全靠这一步，否则运行中的回复会一直挂着。没有遗留时不写入任何内容。
    store.interrupt(scope.conversation.id)
    return { ok: true }
  })

  /** 非所有者使用共享助手时留痕：记谁、何时、用了哪个助手，不记对话内容。没有基目录（独立测试）时不写。 */
  function auditSharedRun(username: string, agent: EmployeeAgent, userId: number): void {
    if (agent.ownerId === userId || typeof deps.baseDir !== "string" || !deps.baseDir) return
    recordAdminAudit({ baseDir: deps.baseDir, operator: username, category: "本机执行", action: "digital-employee-shared-run", target: "数字员工", scope: agent.id, allowed: true })
  }

  /** 本轮收尾写库：失败时只记日志。runPrompt 必须正常结束，否则会留下没有人消费的 rejection。 */
  function settleRun(store: DigitalEmployeeStore, conversationId: string, messageId: string, status: "complete" | "failed" | "interrupted", content: string): void {
    try {
      const reply = status === "complete" ? store.finalReply(conversationId, messageId, content) : content
      store.finishRun(conversationId, messageId, reply, status)
    } catch (error) {
      log("数字员工", `会话 ${conversationId} 本轮收尾写库失败，运行态将在取消或重启时收敛: ${errorText(error)}`)
    }
  }

  /**
   * 本轮运行。userMessage 是本轮的用户消息（接续上下文时以它为界，只取它之前的记录），
   * replyMessage 是「运行中」的助手回复。
   */
  async function runPrompt(agent: EmployeeAgent, conversation: EmployeeConversation, text: string, userMessage: EmployeeMessage, message: EmployeeMessage, active: ActiveRun,
    store = runtime.store, guard?: () => void): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException("运行超时", "TimeoutError"))
      active.connection?.close()
    }, RUN_TIMEOUT_MS)
    const signal = AbortSignal.any([active.controller.signal, controller.signal])
    let connection: AcpConnection | null = null
    let sessionId: string | null = null
    // 本轮是否沿用了租约里的 agent 会话：没有沿用（新开的会话）时要为它接续此前的对话。
    let resumed = false
    try {
      guard?.()
      const currentAgent = openbot.find(conversation.ownerId, agent.id)
      if (!usableBy(currentAgent, conversation.ownerId) || currentAgent.fingerprint !== agent.fingerprint) throw new RunRefusedError("助手配置或启用状态已变化，请刷新后重试")
      if (agent.openbot) {
        // 同一 Bot 的第二条消息在 v2 收件箱排队时没有可取消的 run。
        // 在本地等上一轮结束，用户取消排队时就不会在远端留下稍后执行的消息。
        const previous = [...activeRuns.values()].filter(run => run.botId === agent.id && run.done).map(run => run.done!)
        active.botId = agent.id
        if (previous.length) {
          active.notice = "该 Bot 正在处理另一个会话，本条消息排队中，可中断取消"
          store.appendEvent(conversation.id, "status", { status: "running", notice: active.notice })
          await new Promise<void>((resolve, reject) => {
            const cancel = () => reject(signal.reason)
            signal.addEventListener("abort", cancel, { once: true })
            void Promise.all(previous).then(() => {
              signal.removeEventListener("abort", cancel)
              resolve()
            }, reject)
          })
          signal.throwIfAborted()
          delete active.notice
          store.appendEvent(conversation.id, "status", { status: "running" })
          if (deps.auth && !deps.auth.isAccountEnabled(conversation.ownerId)) throw new RunRefusedError("账号已停用")
        }
        const answer = await openbot.run(agent, conversation.id, userMessage.id, text, signal,
          value => store.appendPartial(conversation.id, message.id, value),
          (id, question, submit) => {
            if (guard) { active.controller.abort(); return }
            const ask = store.recordAsk(conversation.id, message.id, id, {
              message: question, fields: [{ name: "answer", title: "回答", type: "string", required: true }],
            })
            active.asks.set(ask.id, { requestId: id, sessionId: conversation.id, answer: submit })
          }, guard, () => continuationPrefix(store.recentMessages(conversation.id, userMessage.id, REPLAY_SCAN), 15700 - text.length)?.prompt ?? "")
        settleRun(store, conversation.id, message.id, "complete", answer)
        return
      }
      const cached = leases.get(conversation.id)
      if (cached && cached.fingerprint === agent.fingerprint && cached.connection.alive) {
        cached.lastUsed = Date.now()
        connection = cached.connection
        sessionId = cached.sessionId
        resumed = true
      } else {
        cached?.connection.close()
        leases.delete(conversation.id)
        const now = Date.now()
        for (const [id, lease] of leases) {
          if (activeRuns.has(id)) continue
          if (!lease.connection.alive || now - lease.lastUsed > runtime.leaseIdleMs) {
            lease.connection.close()
            leases.delete(id)
          }
        }
        makeLeaseRoom()
        connection = registry.open(conversation.ownerId === agent.ownerId && (conversation.model || conversation.cwd)
          ? { ...agent, profile: { ...agent.profile, cwd: conversation.cwd ?? agent.profile.cwd,
            model: conversation.model ?? (hasDirectory(agent) ? undefined : agent.profile.model) } } : agent)
        if (!connection) throw new Error("ACP 助手启动失败，请检查电脑连接与预设配置")
        active.connection = connection
        connection.enableFormElicitation()
        await connection.initialize(signal)
        sessionId = await connection.newSession(signal)
      }
      active.connection = connection
      active.sessionId = sessionId
      if (conversation.thought && conversation.ownerId === agent.ownerId)
        await connection.applyThought(sessionId, conversation.thought, signal)
      if (text === "/compact" && !guard) {
        if (!resumed) throw new AcpError("compact_unavailable")
        await connection.requireCompact()
      }
      guard?.()
      const latestAgent = openbot.find(conversation.ownerId, agent.id)
      if (!usableBy(latestAgent, conversation.ownerId) || latestAgent.fingerprint !== agent.fingerprint) throw new RunRefusedError("助手的配置或启用状态已变化，本次消息未发送")
      // 沿用租约里的会话时助手自己记得上下文；新开的会话不记得，把本会话此前的记录随本次消息一并带给它，
      // 并在聊天里如实标注（提示写在运行中，随事件流回到页面）。
      let promptText = text
      if (!resumed) {
        const continuation = continuationPrefix(store.recentMessages(conversation.id, userMessage.id, REPLAY_SCAN))
        if (continuation) {
          promptText = continuation.prompt + text
          try { store.appendEvent(conversation.id, "status", { status: "running", notice: `已为助手接续此前 ${continuation.turns} 轮对话的上下文` }) }
          catch (error) { log("数字员工", `会话 ${conversation.id} 接续提示写入失败: ${errorText(error)}`) }
        }
      }
      if (!guard) promptText = withFiles(agent, conversation, text, promptText)
      const result = await connection.prompt(sessionId, promptText, signal, {
        finalOnly: !guard,
        onFormClosed: note => {
          store.closeForm(conversation.id, message.id, note)
          for (const [key, pending] of active.asks)
            if (pending.requestId === note.id) active.asks.delete(key)
        },
        onDroppedAnswer: () => store.droppedAnswer(conversation.id, message.id),
        onElicitation: (request: AcpElicitationRequest) => {
          if (guard) { active.controller.abort(); return }
          // 问题记录、ask 事件与「等待输入」的会话状态由 store 在一个事务里写入。
          // 写入失败时这里抛出，连接层会把这次提问按取消处理，本轮照常继续或收尾。
          const ask = store.recordAsk(conversation.id, message.id, request.id, { message: request.message, fields: request.fields, codexAsync: request.codexAsync })
          active.asks.set(ask.id, { requestId: request.id, sessionId: request.sessionId })
        },
      })
      if (signal.aborted || result.stopReason === "cancelled") {
        settleRun(store, conversation.id, message.id, "interrupted", controller.signal.aborted ? "助手响应超时，本轮已结束" : "本轮已停止")
        connection.close()
        return
      }
      store.usage(conversation.id, connection.usage)
      const reply = result.text.trimEnd()
      if (agent.profile.preset === "zcode" && (
        (reply.endsWith("This reply was not completed — resolve the cause above, then resend.]") && reply.includes("[Turn failed:")) ||
        (reply.endsWith("本次回复未完成——请先处理上述问题，再重新发送。]") && reply.includes("[回合失败："))
      )) {
        const quota = /1310|使用上限/.test(reply.slice(reply.search(/\[(?:Turn failed:|回合失败：)/)))
        settleRun(store, conversation.id, message.id, "failed", quota ? "当前模型额度已用完，请等待额度恢复或联系助手所有者切换模型" : "ZCode 本轮执行失败，请检查模型配置后重试")
        connection.close()
        return
      }
      if (!["end_turn", "max_tokens"].includes(result.stopReason) || !result.text.trim()) {
        settleRun(store, conversation.id, message.id, "failed", "助手未返回完整回复，请重新发送消息")
        connection.close()
        return
      }
      const content = result.stopReason === "max_tokens" ? result.text + "\n\n（已达到回复长度上限，可发送“继续”）" : result.text
      settleRun(store, conversation.id, message.id, "complete", content)
      // 多个冷启动可在同一轮事件循环内完成。归还时再核对上限，超额连接由 finally 关闭。
      if (!guard && connection.alive && sessionId && cached?.connection !== connection && makeLeaseRoom()) {
        leases.set(conversation.id, { connection, sessionId, fingerprint: agent.fingerprint, lastUsed: Date.now() })
        const leaseConnection = connection
        leaseConnection.onClose(() => {
          const lease = leases.get(conversation.id)
          if (lease?.connection === leaseConnection) leases.delete(conversation.id)
        })
      }
    } catch (error) {
      const interrupted = signal.aborted || (error instanceof AcpError && [ACP_ERROR.ABORTED, ACP_ERROR.CLOSED, ACP_ERROR.TIMEOUT, ACP_ERROR.ELICITATION_TIMEOUT, ACP_ERROR.TRANSPORT_OFFLINE, ACP_ERROR.RESPONSE_EOF].includes(error.code as never))
      let reason = runFailureText(error, controller.signal.aborted)
      if (agent.openbot) {
        reason = "OpenBot 未完成回复，请检查连接、授权和待处理事项"
        if (signal.aborted) reason = controller.signal.aborted ? "OpenBot 响应超时" : "本轮已停止"
        if (error instanceof StopUnconfirmed) reason = "已停止接收，未能确认远端任务已停止，请在 OpenBot 中检查"
      }
      settleRun(store, conversation.id, message.id, interrupted ? "interrupted" : "failed", reason)
      connection?.close()
    } finally {
      clearTimeout(timer)
      // 连接与 ASK 登记的清理不经过数据库：即使上面的收尾写库失败，连接也要关掉、登记也要清空。
      const lease = leases.get(conversation.id)
      if (connection && lease?.connection === connection) lease.lastUsed = Date.now()
      else connection?.close()
      active.connection = null
      active.asks.clear()
    }
  }

  const activeRuns = runtime.runs

  // Each handle closes over the authorised snapshot. Neither the model nor the browser supplies a registry ID.
  runtime.delegates = (userId, username) => {
    const available = (agent: EmployeeAgent | undefined): agent is EmployeeAgent =>
      usableBy(agent, userId) && (!deps.auth || deps.auth.isAccountEnabled(agent.ownerId)) &&
      (!deps.acpDaemon?.hub || (agent.host.ownerId === agent.ownerId && agent.nodeGeneration === deps.acpDaemon.generation(agent.host.id)))
    const agents = [...openbot.catalog(userId).agents.values()].filter(available)
    const presence = runtime.presence?.(agents.map(agent => agent.host))
    return agents.filter(agent => !runtime.presence || presence?.[agent.host.id]?.state === "online").map(agent => ({
      name: agent.name, shared: agent.ownerId !== userId, kind: agent.profile?.preset ?? "OpenBot",
      async execute(text, signal, check) {
        const guard = () => {
          signal.throwIfAborted()
          check()
          const latest = openbot.find(userId, agent.id)
          if (!available(latest) || latest.fingerprint !== agent.fingerprint ||
              latest.ownerId !== agent.ownerId || latest.name !== agent.name ||
              (runtime.presence && runtime.presence([latest.host])[latest.host.id]?.state !== "online")) {
            throw Error("delegate_unavailable")
          }
        }
        guard()
        if (!text.trim() || text.length > MAX_TEXT || text.includes("\0")) throw Error("invalid_task")
        // Reuse the normal runner and its cancellation/queue policy, without adding private turns
        // to digital employee history, persisting a remote mapping or reusing a session lease.
        const scratch = new DigitalEmployeeStore()
        const controller = new AbortController()
        const conversation = scratch.create(userId, agent.id)
        const key = conversation.id
        const abort = () => { controller.abort(); activeRuns.get(key)?.connection?.close() }
        signal.addEventListener("abort", abort, { once: true })
        try {
          const turn = scratch.startTurn(key, text, randomUUID())
          if (turn.kind !== "started") throw Error("delegate_busy")
          const active = newRun(turn.replyMessage.id, false, agent, controller)
          activeRuns.set(key, active)
          auditSharedRun(username, agent, userId)
          active.done = runPrompt(agent, conversation, text, turn.userMessage, turn.replyMessage, active, scratch, guard)
          await active.done
          guard()
          const reply = scratch.messages(key).at(-1)
          if (controller.signal.aborted || reply?.id !== active.replyId || reply.status !== "complete" || !reply.content.trim())
            throw Error("delegate_failed")
          return reply.content
        } finally {
          signal.removeEventListener("abort", abort)
          activeRuns.delete(key)
          scratch.close()
        }
      },
    }))
  }
  if (!runtime.turns && deps.acpDaemon?.hub) {
    const turns: EmployeeTurns = (runtime.turns = new EmployeeTurns(store, deps, deps.acpDaemon.hub, publicRunError, syncFiles,
      (c,agent,row) => {
        const target = turns.target(c,agent)
        const user = store.recentMessages(c.id,row.id,1)[0]
        if (!target?.policy || target.scope !== row.scope || target.nodeId !== row.nodeId ||
            target.generation !== row.generation || user?.role !== "user") return
        const binding = store.binding(c.id)
        if (binding && binding !== target.scope || row.wasBound && !binding) return
        return prepareStart(agent,c,user,target,row.id,row.deadline,!!row.wasBound)
      },
      (conversationId, probedAt) => {
        for (const row of store.handoffs(conversationId)) {
          if (activeRuns.has(row.conversationId)) continue
          const current = turns.current(row)
          if (!current || current.c.archived || store.held(row.conversationId) || Date.now() >= row.expires) {
            store.dropHandoff(row.id)
            continue
          }
          const {agent,c} = current
          const next = store.queue(c.id)[0]
          if (!next || next.clientMessageId !== row.clientId || hostOffline(agent)) continue
          const target = turns.target(c,agent)
          if (!target?.policy || !deps.acpDaemon?.hub?.nodeStatus(row.nodeId).online) continue
          if (target.policy !== row.policy || target.scope !== row.scope || target.generation !== row.generation ||
              target.nodeId !== row.nodeId) {
            store.dropHandoff(row.id)
            continue
          }
          const sync = store.collaboration(c.id)
          if (row.id.startsWith("desktop:") && (!sync?.enabled || row.id !== "desktop:" + sync.revision)) {
            store.dropHandoff(row.id)
            continue
          }
          if (sync?.enabled) {
            // The advisory cache can predate a simultaneous desktop send. A
            // timer may request inspection but only a fresh response can start
            // a turn. Allow a just-opened observer to publish its presence.
            if (sync.scope !== target.scope || !turns.collaboration(c)?.available) continue
            if (probedAt === undefined) {
              turns.sessionOwnership(c)
              continue
            }
            if (row.id.startsWith("desktop:") && probedAt < row.expires - DESKTOP_HANDOFF_MS + 750) continue
          }
          launch(agent,c,next.text,next.clientMessageId,row.username)
        }
      }))
    for (const row of store.pendingTurns()) {
      const current = turns.current(row)
      if (!current) {
        if (row.generation) {
          // Keep the slot occupied if the catalog or permission returns
          // before the original device confirms. Never chain a successor.
          const active: ActiveRun = { managed: true, controller: new AbortController(), replyId: row.id,
            asks: new Map(), done: null, connection: null, sessionId: null }
          activeRuns.set(row.conversationId, active)
          active.done = turns.track(row, active).finally(() => {
            if (activeRuns.get(row.conversationId) === active) activeRuns.delete(row.conversationId)
          })
          continue
        }
        store.finishRun(row.conversationId, row.id, "账号、助手或电脑的授权已变化", "interrupted")
        continue
      }
      const active = newRun(row.id, true, current.agent)
      active.durableHandoff = !!row.policy
      activeRuns.set(row.conversationId, active)
      followUp(turns.track(row, active), active, current.c, current.agent, row.username)
    }
    turns.handoff()
  }
}

/** 本轮失败或中断时写给用户的原因：超时与平台拒绝各有固定文案，其余按 ACP 错误码映射。 */
function runFailureText(error: unknown, timedOut: boolean): string {
  if (timedOut) return "助手响应超时，本轮已结束，请重新发送消息"
  return error instanceof RunRefusedError ? error.message : publicRunError(error)
}

function publicRunError(error: unknown): string {
  if (!(error instanceof AcpError)) return "助手运行失败，请检查 Agent 状态与目标电脑连接后重试"
  const failure = codexFailure(error.code)
  if (failure) return failure
  switch (error.code) {
    case "compact_unavailable": return "当前会话不支持原生压缩或连接已失效，历史消息已保留"
    case "thought_unavailable": return "当前模型不支持所选思考深度，请重新选择"
    case ACP_HOST_BUSY: return ACP_HOST_BUSY_MESSAGE
    case ACP_ERROR.AUTH_REQUIRED: return "助手认证失败，请在目标电脑检查当前模型的登录状态或 API 配置后重试"
    case ACP_ERROR.SELECTION_MISMATCH: return "助手回读的模型或思考深度与选择不一致，请重新选择。本轮未发送"
    case ACP_ERROR.SELECTION_UNSUPPORTED: return "请将目标电脑上的 Daemon 升级到 0.18.0 或更高版本后再读取模型"
    case ACP_ERROR.PROBE_UNSUPPORTED: return "请将目标电脑上的 Daemon 升级到 0.9.0 或更高版本后再读取模型"
    case ACP_ERROR.SESSION_BUSY: return "原生会话正被占用，请等待其他客户端结束操作后重试"
    case ACP_ERROR.MODEL_UNAVAILABLE: return "所选模型不可用，请检查助手模型配置"
    case ACP_ERROR.HOST_OFFLINE:
    case ACP_ERROR.TRANSPORT_OFFLINE: return "目标电脑连接中断，请确认 Daemon 在线后重试"
    case ACP_ERROR.RESPONSE_EOF: return "助手进程提前退出或连接已断开，请检查电脑上的助手环境后重试"
    case ACP_ERROR.HOST_REVOKED: return "目标电脑配对已撤销，请重新配对后重试"
    case ACP_ERROR.TIMEOUT: return "助手响应超时，本轮已结束，请重新发送消息"
    // 这一种超时是用户没有回答助手的提问，与助手本身没有响应区分开。
    case ACP_ERROR.ELICITATION_TIMEOUT: return "助手的提问等待回答已超时，本轮已结束，请重新发送消息"
    case ACP_ERROR.ABORTED:
    case ACP_ERROR.CLOSED: return "本轮已停止"
    case ACP_ERROR.BUSY: return "助手当前正忙，请稍后重试"
    default: return "助手运行失败，请检查 Agent 状态与目标电脑连接后重试"
  }
}

function publicMessage(message: EmployeeMessage) {
  return { ...(message.desktop ? {desktop:true} : {}), ...(message.quoteId ? { quoteId: message.quoteId } : {}), id: message.id, conversationId: message.conversationId, ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}), elapsedMs: message.elapsedMs, role: message.role, text: message.status === "running" ? "" : message.content, status: message.status, createdAt: message.createdAt }
}
function publicAsk(ask: EmployeeAsk) {
  const payload = asRecord(ask.payload)
  const questions = askFields(ask.payload) ?? []
  return {
    id: ask.id,
    messageId: ask.messageId,
    status: ask.status,
    codexAsync: payload?.codexAsync === true || undefined,
    issue: typeof payload?.issue === "string" && Object.hasOwn(formNotes, payload.issue) ? payload.issue : undefined,
    answers: ask.answers,
    createdAt: ask.createdAt,
    message: typeof payload?.message === "string" ? payload.message : undefined,
    questions: questions.map(field => ({
      id: field.name, label: field.title || field.name, description: field.description, required: field.required ?? false,
      type: field.type === "array" ? "string" : field.type,
      multiSelect: field.type === "array",
      options: field.options?.filter(option => !payload?.codexAsync || option.value !== OTHER_ANSWER).map(option => ({ value: option.value, label: option.title, description: option.description })),
      minLength: field.minLength, maxLength: field.maxLength, minimum: field.minimum, maximum: field.maximum,
      minItems: field.minItems, maxItems: field.maxItems,
    })),
  }
}

type AskField = { name: string; type: string; title?: string; description?: string; required: boolean; options?: Array<{ value: string; title: string; description?: string }>; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; minItems?: number; maxItems?: number }

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * ASK 的问题列表。payload 里没有 fields 时视为没有问题；有则必须是「name 与 type 都是字符串」的对象数组，
 * required 统一按布尔处理。形状不对说明这条记录已损坏，返回 null，由调用方按无法回答处理。
 */
function askFields(payload: unknown): AskField[] | null {
  const raw = asRecord(payload)?.fields
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const parsed: AskField[] = []
  for (const item of raw) {
    const field = asRecord(item)
    if (!field || typeof field.name !== "string" || typeof field.type !== "string") return null
    parsed.push({ ...field, name: field.name, type: field.type, required: field.required === true } as unknown as AskField)
  }
  return parsed
}

/** 事件里的消息记录：字段齐全才采用，否则说明这条事件已损坏。 */
function eventMessage(payload: unknown): EmployeeMessage | null {
  const record = asRecord(payload)
  if (!record || typeof record.id !== "string" || typeof record.conversationId !== "string" || typeof record.content !== "string" || typeof record.createdAt !== "number"
    || !MESSAGE_ROLES.has(record.role as string) || !MESSAGE_STATUSES.has(record.status as string)) return null
  return record as unknown as EmployeeMessage
}

/** 事件里的 ASK 记录：payload 是带字符串 id 的对象才采用，问题列表由 publicAsk 按 askFields 的规则整理。 */
function eventAsk(payload: unknown): EmployeeAsk | null {
  const record = asRecord(payload)
  if (!record || typeof record.id !== "string") return null
  return record as unknown as EmployeeAsk
}

/**
 * 把一条存储事件转成接口回显；payload 解不出或形状不对（记录损坏）时返回空数组，由调用方过滤掉，
 * 单条坏记录不会让整个轮询接口变成 500。
 */
function renderEvent(event: EmployeeEvent): Array<Record<string, unknown>> {
  if (event.type === "message") {
    const message = eventMessage(event.payload)
    return message ? [{ id: event.id, type: "message", message: publicMessage(message) }] : []
  }
  if (event.type === "ask") {
    const ask = eventAsk(event.payload)
    return ask ? [{ id: event.id, type: "ask", ask: publicAsk(ask) }] : []
  }
  if (event.type === "status") {
    const payload = asRecord(event.payload)
    const status = payload?.status
    if (typeof status !== "string" || !CONVERSATION_STATUSES.has(status)) return []
    // 运行中的附带说明（例如授权请求被自动拒绝）一并带给页面。
    const notice = payload?.notice
    return [{ id: event.id, type: "status", status, ...(typeof notice === "string" ? { notice } : {}) }]
  }
  if (event.type === "error") {
    const error = asRecord(event.payload)?.error
    return typeof error === "string" ? [{ id: event.id, type: "error", error }] : []
  }
  return []
}
