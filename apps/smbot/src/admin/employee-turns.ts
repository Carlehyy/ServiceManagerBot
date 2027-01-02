import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { DAEMON_RPC_ERROR, type DaemonHelloFrame } from "../agent/acp/daemon-protocol.js"
import { AcpError, ACP_ERROR } from "../agent/acp/stdio.js"
import { employeeMode, needsSessionGuards, resolveModelId } from "../agent/acp/presets.js"
import { ACP_MODEL_ID, planSession } from "../agent/acp/launch.js"
import type { ManagedAgent } from "../agent/acp/registry.js"
import { DaemonHubError, type DaemonHub } from "../agent/acp/daemon-hub.js"
import { deliveryRefs } from "../agent/acp/deliveries.js"
import { EMPLOYEE_IDLE_MS, TURN_RECOVERY_MS, nativeTurnScope, turnCommand, turnRequestDigest, type TurnStart, type TurnCommand, type TurnState } from "../agent/acp/turn-protocol.js"
import { log } from "../logger.js"
import type { ActiveRun } from "./digital-employee.js"
import type { DigitalEmployeeStore, EmployeeConversation, PendingTurn } from "./digital-employee-store.js"
import type { AdminDeps } from "./routes.js"

function realtime(hello: DaemonHelloFrame | null | undefined, preset: "deepseek" | "zcode" | "codex", auto = false) {
  return preset === "codex" ? (auto ? hello?.codexAutoSync : hello?.codexLive) : hello?.desktopLive?.includes(preset)
}

const EMPLOYEE_VERSION = "0.31.0"
function supportsEmployee(hello: DaemonHelloFrame | null | undefined) {
  return hello?.employeeTurns && hello.employeeChecks
}

type Answer = Extract<TurnCommand, { t: "turn.answer" }>
type Ticket = PendingTurn & {
  active: ActiveRun
  resolve: () => void
  seq: number
  last: number
  grantSent?: number
  denials: number
  desktop?: boolean
}

// The registry fingerprint includes a process-local epoch and the selected model.
// Neither identifies a conversation. The native session id never leaves the computer.
export function turnScope(c: EmployeeConversation, agent: ManagedAgent): string {
  return nativeTurnScope(
    c.id, c.ownerId, agent.ownerId, agent.id, agent.host.id, agent.nodeGeneration, agent.profile.preset, c.ownerId === agent.ownerId && c.cwd || agent.profile.cwd,
  )
}

// The registry fingerprint includes a process-local counter. A persisted
// handoff instead pins the execution-affecting profile across process restarts.
function executionPolicy(agent: ManagedAgent) {
  return createHash("sha256").update(JSON.stringify([agent.ownerId,agent.nodeGeneration,
    agent.host.id,agent.host.ownerId,agent.host.os,agent.profile])).digest("hex")
}

const VERIFYING = "正在核对目标电脑上的原任务，未重复发送"
const STOPPING = "employee_stop_requested"
const UNCONFIRMED = "无法确认任务已停止，请先到目标电脑核对，后续消息已暂停"
const WAITING = "连接中断，正在等待电脑补发本轮回复"
const QUIET_COMMAND = "employee_silent_command"
const QUEUED = "正在目标电脑上排队，空闲后会自动开始。可点「中断生成」取消。"

export class EmployeeTurns {
  private readonly pending = new Map<string, Ticket>()
  private readonly timer: NodeJS.Timeout

  constructor(
    private readonly store: DigitalEmployeeStore,
    private readonly deps: AdminDeps,
    private readonly hub: DaemonHub,
    private readonly publicError: (e: unknown) => string,
    private readonly syncFiles?: (c: EmployeeConversation, mid: string) => void,
    private readonly reconstruct?: (c: EmployeeConversation, agent: ManagedAgent, row: PendingTurn) => TurnStart | undefined,
    private readonly dispatchQueue?: (conversationId?: string, probedAt?: number) => void,
  ) {
    hub.onCodexAligned = (node, scope) => {
      const c = this.store.boundConversation(scope)
      if (c?.status === "idle" && !this.store.held(c.id)) this.enableDesktopSync(c, node, scope)
    }
    hub.onSessionReady = (node,scope,cursor,requested) => {
      const c = this.store.boundConversation(scope)
      const sync = c && this.store.collaboration(c.id)
      if (c && sync?.enabled && sync.revision === cursor.revision && sync.ack === cursor.ack &&
          this.settingsTarget(c,node)?.personal) this.dispatchQueue?.(c.id, requested)
    }
    hub.onCodexInputs = (node, scope, cursor, settled) => {
      const c = this.store.boundConversation(scope)
      const target = c && this.settingsTarget(c, node)
      return !!(
        c &&
        target?.personal &&
        target.scope === scope &&
        realtime(this.hub.nodeStatus(node).hello, target.preset) &&
        this.store.importCodexInputs(c.id, scope, cursor, settled)
      )
    }
    hub.onDesktopPair = (node, scope, cursor, pair) => {
      const c = this.store.boundConversation(scope)
      const target = c && this.settingsTarget(c, node)
      if (c && target?.personal && target.scope === scope && this.hub.nodeStatus(node).hello?.sessionSync)
        this.store.importDesktop(c.id, scope, cursor, pair)
    }
    hub.onCodexChange = (node, scope) => {
      const c = this.store.boundConversation(scope)
      if (c) void this.syncSettings(c, node).catch(() => {})
    }
    hub.onTurn = (node, state) => this.receive(node, state)
    this.timer = setInterval(() => {
      for (const ticket of this.pending.values()) {
        try {
          this.sync(ticket)
        } catch {
          log("数字员工", "恢复检查失败，稍后重试")
        }
      }
      try { this.dispatchQueue?.() } catch { log("数字员工", "队列交接暂未完成，稍后核对") }
    }, 3000)
    this.timer.unref()
  }

  requirements(agent: ManagedAgent, own: boolean) {
    const record = this.deps.acpDaemon!.nodes.byHost(agent.host.id)
    const hello = record && this.hub.nodeStatus(record.nodeId).hello
    if (hello && employeeMode(agent.profile.preset) && !supportsEmployee(hello)) return { requiredDaemon: EMPLOYEE_VERSION }
    if (!hello?.turns) return {}
    const guard = needsSessionGuards(agent.profile.preset)
    if (guard && !hello.sessionGuards) return { requiredDaemon: "0.9.0" }
    if (guard && !hello.isolatedSelection) {
      if (agent.profile.model) return { requiredDaemon: "0.18.0" }
      return own ? { selectionDaemon: "0.18.0" } : {}
    }
    return own && !hello.sessionControls ? { controlsDaemon: "0.13.0" } : {}
  }

  controls(agent: ManagedAgent) {
    const node = this.deps.acpDaemon!.nodes.byHost(agent.host.id)
    const hello = node && this.hub.nodeStatus(node.nodeId).hello
    return !hello?.turns || !!hello.sessionControls
  }

  target(c: EmployeeConversation, agent: ManagedAgent) {
    const node = this.deps.acpDaemon!.nodes.byHost(agent.host.id)
    if (!node || !this.hub.nodeStatus(node.nodeId).hello?.turns) return
    // A missing legacy choice means resume the native session as-is. A
    // later change to the profile must never become a session/load override.
    const own = c.ownerId === agent.ownerId
    const useDefault = !employeeMode(agent.profile.preset) || (!own && !this.store.binding(c.id))
    const model = (own ? c.model : undefined) ?? (useDefault ? agent.profile.model : undefined)
    const cwd = own ? c.cwd ?? agent.profile.cwd : agent.profile.cwd
    const plan = planSession({ ...agent.profile, cwd, model }, agent.host)
    if (!plan) return
    return {
      nodeId: node.nodeId,
      ...(this.hub.nodeStatus(node.nodeId).hello?.turnControl && employeeMode(agent.profile.preset)
        ? { generation: node.generation, ...(this.hub.nodeStatus(node.nodeId).hello?.turnRecovery
          ? { policy: executionPolicy(agent), dispatchHash:"", wasBound:+!!this.store.binding(c.id) } : {}) } : {}),
      scope: turnScope(c, agent),
      cwd: plan.sessionCwd,
      model: plan.model,
      preset: agent.profile.preset,
    }
  }

  private readonly syncing = new Map<string, Promise<"ready" | "pending" | "unavailable">>()
  private closed = false

  refreshOwnership(c: EmployeeConversation) {
    const target = this.settingsTarget(c)
    if (target) {
      this.hub.forgetOwnership(target.nodeId,target.scope)
      this.sessionOwnership(c)
    }
  }

  collaboration(c: EmployeeConversation) {
    const target = this.settingsTarget(c)
    const stored = this.store.collaboration(c.id)
    const hello = target && this.hub.nodeStatus(target.nodeId).hello
    const available = !!(target?.personal && hello?.sessionSync && hello.turnControl && hello.turnRecovery)
    if (!available && !stored?.enabled) return
    return { enabled: !!stored?.enabled, available, revision: stored?.revision ?? null,
      ...(target?.preset==="zcode" ? {platformQueue:true} : {}),
      realtime: !!(stored?.enabled && target && realtime(hello,target.preset) && stored.scope===target.scope && available),
      eventId: this.store.latestEventId(c.id),
      automatic: !!stored?.enabled && this.store.handoffs(c.id).some(row => row.expires > Date.now()),
      ...(target && available ? this.hub.sessionDetail(target.nodeId, target.scope,stored?.enabled && stored.scope===target.scope ? stored : undefined) : {}) }
  }

  async steer(
    c: EmployeeConversation,
    turn: string,
    request: string,
    text: string,
    action: "steer" | "queue" | "remove" | "interrupt",
    item?: string,
  ) {
    // Only a pre-dispatch busy response can be retried. Every attempt must
    // still target the same owner, consent revision, queue entry and turn.
    const revision = this.store.collaboration(c.id)?.revision
    for (let attempt = 0; ; attempt++) {
      const target = this.settingsTarget(c)
      const detail = this.collaboration(c)
      if (target?.preset==="zcode" && (action==="queue" || action==="remove")) return "unavailable"
      if (
        !target?.personal ||
        !target.generation ||
        !target.policy ||
        !detail?.realtime ||
        !detail.revision ||
        detail.revision !== revision ||
        !(detail.live?.steer || action==="remove" && detail.live?.paused && target.preset==="deepseek") ||
        detail.live.turn !== turn ||
        (action === "remove" && !detail.live.pending?.some((v) => v.key === item && v.text === text))
      )
        return "unavailable"
      try {
        const result = await this.hub.rpc(
          target.nodeId,
          "codexSteer",
          {
            scope: target.scope,
            generation: target.generation,
            revision: detail.revision,
            agentName: target.agentName,
            ...(target.preset !== "codex" ? {preset:target.preset} : {}),
            turn,
            request,
            text,
            action,
            item,
          },
          9000,
        )
        return result.state === "accepted" || result.state === "unavailable" ? result.state : "unknown"
      } catch (e) {
        if (
          !(
            e instanceof DaemonHubError &&
            (e.code === DAEMON_RPC_ERROR.BUSY || e.code === DAEMON_RPC_ERROR.HOST_BUSY)
          )
        )
          return "unknown"
        if (attempt >= 4) return "unavailable"
        await delay(100 * (attempt + 1))
      }
    }
  }

  private enableDesktopSync(c: EmployeeConversation, node: string, scope: string) {
    const target = this.settingsTarget(c, node)
    if (!target?.personal || target.scope !== scope || !target.policy ||
        !realtime(this.hub.nodeStatus(node).hello, target.preset, true)) return
    // A stored off choice also has a revision. Never override it, including
    // when the user turned sync off while a probe was still in flight.
    if (this.store.configureSync(c.id, scope, true, null)) this.hub.forgetOwnership(node, scope)
  }

  sessionOwnership(c: EmployeeConversation) {
    const target = this.settingsTarget(c, undefined, true)
    if (!target?.personal || !this.hub.nodeStatus(target.nodeId).hello?.sessionOwnership) return
    const sync = this.store.collaboration(c.id)
    const automatic = target.policy && realtime(this.hub.nodeStatus(target.nodeId).hello, target.preset, true)
    const align = !sync && automatic && this.store.binding(c.id) === target.scope
    return this.hub.sessionOwnership(target.nodeId, {
      ...(automatic ? { agentName: target.agentName } : {}),
      ...(align ? { align: true } : {}),
      ...(sync?.enabled && sync.scope === target.scope ? {mirror:{revision:sync.revision, ack:sync.ack}} : {}),
      scope: target.scope, preset: target.preset, conversationId: c.id, cwd: target.cwd, ...target.personal,
    })
  }

  settingsTarget(c: EmployeeConversation, node?: string, includeNew = false) {
    if (this.closed || c.archived) return
    const agent = this.deps.loader.acpRegistry.catalog().agents.get(c.agentId)
    if (!agent || agent.ownerId !== c.ownerId) return
    const preset = agent.profile.preset
    if (preset !== "codex" && preset !== "zcode" && preset !== "deepseek") return
    const target = this.target(c, agent)
    const hello = target && this.hub.nodeStatus(target.nodeId).hello
    if (!target || (node && target.nodeId !== node) || !(preset === "codex" ? hello?.codexSettings : hello?.desktopSettings) ||
        (!(includeNew && !this.store.binding(c.id)) && this.store.binding(c.id) !== target.scope) ||
        !this.current({ ...target, conversationId: c.id, ownerId: c.ownerId })) return
    const personal = preset !== "codex" || hello?.personalSettings
      ? { ownerId: c.ownerId, agentId: agent.id, hostId: agent.host.id } : undefined
    return { ...target, preset: preset as "codex" | "deepseek" | "zcode", agentName: agent.name, personal }
  }

  async syncSettings(c: EmployeeConversation, node?: string): Promise<"ready" | "pending" | "unavailable" | undefined> {
    const target = this.settingsTarget(c, node)
    if (!target) return
    while (this.syncing.has(target.scope)) await this.syncing.get(target.scope)
    const latest = !this.closed && this.store.get(c.id, c.ownerId)
    const fresh = latest && this.settingsTarget(latest, target.nodeId)
    if (!latest || !fresh || fresh.scope !== target.scope) return
    const work = this.reconcile(latest, fresh).catch(() => "pending" as const)
    this.syncing.set(target.scope, work)
    try { return await work }
    finally { this.syncing.delete(target.scope) }
  }

  private async reconcile(c: EmployeeConversation, target: NonNullable<ReturnType<EmployeeTurns["settingsTarget"]>>) {
    const { nodeId, scope, cwd, agentName } = target
    const at = c.settingsAt ?? 0
    const send = () => target.preset === "codex" ? this.hub.rpc(nodeId, "codexSettings", {
      scope, cwd, preset: "codex", at, model: c.model ?? (at ? target.model : undefined), thought: c.thought,
      codexOwner: { conversationId: c.id, agentName }, personal: target.personal,
    }, 11000) : this.hub.rpc(nodeId, "desktopSettings", {
      scope, cwd, preset: target.preset as "zcode" | "deepseek", at, conversationId: c.id,
      personal: target.personal!, model: c.model ?? (at ? target.model : undefined), thought: c.thought,
    }, 6000)
    // Wait only for pre-dispatch contention. Revalidate the scope after every wait.
    let result
    for (let attempt = 0; ; attempt++) {
      try { result = await send(); break }
      catch (error) {
        if (!(error instanceof DaemonHubError) || error.code !== DAEMON_RPC_ERROR.BUSY || attempt >= 5) throw error
        await delay(80 * (attempt + 1))
        const latest = !this.closed && this.store.get(c.id, c.ownerId)
        if (!latest || latest.settingsAt !== c.settingsAt || this.settingsTarget(latest, nodeId)?.scope !== scope)
          return "pending" as const
      }
    }
    if (result.state === "unavailable") return "unavailable" as const
    if (result.state !== "ready" || !Number.isSafeInteger(result.at) || result.at < at || result.at > Date.now() + 5000 ||
        typeof result.model !== "string" || !ACP_MODEL_ID.test(result.model) ||
        typeof result.thought !== "string" || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(result.thought)) return "pending" as const
    const latest = !this.closed && this.store.get(c.id, c.ownerId)
    if (!latest || latest.settingsAt !== c.settingsAt || this.settingsTarget(latest, nodeId)?.scope !== scope)
      return "pending" as const
    if (result.at > at || !at) {
      this.store.modelPreference(c.id, c.ownerId, result.model, result.thought, result.at || 1)
    } else if ((c.model && c.model !== result.model) || (c.thought && c.thought !== result.thought)) return "pending" as const
    return "ready" as const
  }

  current(row: Pick<PendingTurn, "conversationId" | "ownerId" | "scope" | "nodeId" | "generation">) {
    const c = this.store.get(row.conversationId, row.ownerId)
    if (!c) return
    const agent = this.deps.loader.acpRegistry.catalog().agents.get(c.agentId)
    if (
      !agent ||
      agent.offline ||
      (agent.ownerId !== c.ownerId && !agent.profile.shared) ||
      agent.host.ownerId !== agent.ownerId ||
      (c.cwd && !this.store.sameHost(c.id,agent.host.id)) ||
      turnScope(c, agent) !== row.scope
    )
      return
    const node = this.deps.acpDaemon!.nodes.byHost(agent.host.id)
    if (
      !node ||
      node.revoked ||
      node.ownerId !== agent.ownerId ||
      node.nodeId !== row.nodeId ||
      (row.generation !== undefined && node.generation !== row.generation) ||
      node.generation !== agent.nodeGeneration
    )
      return
    const auth = this.deps.auth
    if (auth && (!auth.isAccountEnabled(c.ownerId) || !auth.isAccountEnabled(agent.ownerId))) return
    return { c, agent }
  }

  track(row: PendingTurn, active: ActiveRun, start?: Extract<TurnCommand, { t: "turn.start" }>) {
    let resolve!: () => void
    const done = new Promise<void>((finish) => {
      resolve = finish
    })
    const ticket: Ticket = { ...row, active, resolve, seq: 0, last: 0, denials: 0 }
    if (row.stopAt) {
      ticket.seq = row.lastSeq ?? 0
      active.insertNow = !!row.handoff
      active.stopping = true
    }
    this.pending.set(row.id, ticket)
    active.controller.signal.addEventListener(
      "abort",
      () => {
        if (!this.pending.has(row.id)) return
        try {
          this.cancel(ticket, ticket.desktop ? "已停止接收回复。若任务仍在运行，请在原客户端停止。" : "本轮已停止")
        } catch {
          log("数字员工", "停止状态保存失败，稍后重试")
        }
      },
      { once: true },
    )
    if (!start && !row.stopAt)
      for (const ask of this.store.pendingAsks(row.conversationId)) {
        if (ask.messageId === row.id && ask.requestId !== null)
          active.asks.set(ask.id, { requestId: ask.requestId, sessionId: "" })
      }
    if (start) this.dispatch(ticket,start)
    else {
      active.notice = WAITING
      this.sync(ticket)
    }
    return done
  }

  private sendStart(ticket: Ticket, start: TurnStart) {
    if (ticket.policy) {
      start.recoverable = true
      const digest = turnRequestDigest(start)
      if (!this.store.markDispatch(ticket.id,digest)) return false
      ticket.dispatchHash = digest
    }
    return this.hub.sendTurn(ticket.nodeId,start)
  }

  private dispatch(ticket: Ticket, start: TurnStart) {
    const { active } = ticket
    const row = ticket
    if (ticket.generation) {
      start.generation = ticket.generation
      start.grantAt = ticket.grantSent = Date.now()
    }
    const current = this.current(ticket)
    if (current && employeeMode(start.preset)) {
      const hello = this.hub.nodeStatus(row.nodeId).hello
      if (hello?.activityTurns) {
        start.renewOnActivity = true
        if (hello.commandMonitoring) start.monitorCommands = true
      }
      start.employee = {
        conversationId: current.c.id, ownerId: current.c.ownerId, agentOwnerId: current.agent.ownerId,
        agentId: current.agent.id, hostId: current.agent.host.id,
      }
    }
    if (current && current.c.ownerId === current.agent.ownerId) {
      if (!start.planOnly && start.text !== "/compact") start.reportFiles = true
      if (this.hub.nodeStatus(row.nodeId).hello?.ownerTurns) {
        start.ownerSession = {
          conversationId: current.c.id, ownerId: current.c.ownerId, agentId: current.agent.id, hostId: current.agent.host.id,
        }
      }
    }
    if (current && current.c.ownerId === current.agent.ownerId &&
        (start.preset === "zcode" || start.preset === "deepseek") && this.hub.nodeStatus(row.nodeId).hello?.desktopSettings) {
      if (start.employee && start.ownerSession && realtime(this.hub.nodeStatus(row.nodeId).hello,start.preset)) {
        if (!start.required && ticket.wasBound === 0 && !this.store.collaboration(current.c.id)) start.desktopAutoSync = true
        if (start.required && this.collaboration(current.c)?.realtime) start.desktopLive = true
      }
      start.conversationId = current.c.id
      start.personal = { ownerId: current.c.ownerId, agentId: current.agent.id, hostId: current.agent.host.id }
    }
    if (current && current.agent.profile.preset === "codex" && current.c.ownerId === current.agent.ownerId) {
      if (!start.required && start.employee && start.ownerSession && ticket.wasBound === 0 &&
          this.hub.nodeStatus(row.nodeId).hello?.codexAutoSync) start.codexAutoSync = true
      if (this.settingsTarget(current.c)) {
        start.syncedSettings = true
        if (start.required && start.employee && this.collaboration(current.c)?.realtime) start.codexLive = true
      }
      if (this.hub.nodeStatus(row.nodeId).hello?.personalSettings || (start.required && start.employee && start.ownerSession))
        start.personal = { ownerId: current.c.ownerId, agentId: current.agent.id, hostId: current.agent.host.id }
      start.platformControls = true
      start.codexOwner = { conversationId: current.c.id, agentName: current.agent.name }
    }
    if (start.employee && !supportsEmployee(this.hub.nodeStatus(row.nodeId).hello))
      this.cancel(ticket, `请将目标电脑上的 Daemon 升级到 ${EMPLOYEE_VERSION} 或更高版本，本轮未发送`)
    else if ((start.thought || start.text === "/compact") && !this.hub.nodeStatus(row.nodeId).hello?.sessionControls)
      this.cancel(ticket, "请将目标电脑上的 Daemon 升级到 0.13.0 或更高版本，本轮未发送")
    else if (needsSessionGuards(start.preset) && !this.hub.nodeStatus(row.nodeId).hello?.sessionGuards)
      this.cancel(ticket, "请将目标电脑上的 Daemon 升级到 0.9.0 或更高版本，本轮未发送")
    else if ((start.model || start.thought) && needsSessionGuards(start.preset) && !this.hub.nodeStatus(row.nodeId).hello?.isolatedSelection)
      this.cancel(ticket, "请将目标电脑上的 Daemon 升级到 0.18.0 或更高版本，本轮未发送")
    else if (!current || (ticket.policy && executionPolicy(current.agent) !== ticket.policy))
      this.cancel(ticket, "助手配置已变化，本轮未发送")
    else if (!this.sendStart(ticket, start))
      this.cancel(ticket, "电脑不可用或助手权限已变化，本轮未发送")
    else {
      ticket.last = Date.now()
      if (start.preset !== "codex" || !start.employee) active.notice = "正在连接助手…"
      this.store.appendEvent(row.conversationId, "status", { status: "running", notice: active.notice })
    }
  }

  // A normal reconnect only queries. Redispatch requires either the local
  // unsent outbox row or the original daemon's pre-submission fence and seq.
  private resume(ticket: Ticket, current: NonNullable<ReturnType<EmployeeTurns["current"]>>, seq?: number) {
    if (!ticket.policy || ticket.stopAt || ticket.active.controller.signal.aborted) return
    const node = this.hub.nodeStatus(ticket.nodeId)
    if (current.c.archived || Date.now() >= ticket.deadline || executionPolicy(current.agent) !== ticket.policy) {
      this.cancel(ticket, "原任务已过期或配置已变化，本轮未发送")
      return
    }
    if (!node.online || !node.hello?.turnRecovery) return
    const start = this.reconstruct?.(current.c,current.agent,ticket)
    if (!start) return this.cancel(ticket,"原任务内容无法核实，本轮未发送")
    if (seq !== undefined) start.resumeSeq = seq
    this.dispatch(ticket,start)
  }

  private sync(ticket: Ticket) {
    const { id, nodeId, scope, deadline, seq, active, conversationId } = ticket
    if (ticket.stopAt) return this.deliverStop(ticket)
    const current = this.current(ticket)
    if (active.controller.signal.aborted || !current) return this.cancel(ticket, "本轮已停止或助手权限已变化")
    if (ticket.dispatchHash === "") return this.resume(ticket,current)
    if (Date.now() > deadline + TURN_RECOVERY_MS) return this.cancel(ticket, "等待补发超时，本轮已结束")
    const now = Date.now()
    if (now - ticket.last < 2500 && (!ticket.generation || now - (ticket.grantSent ?? 0) < 60000)) return
    const grant = ticket.generation ? { generation: ticket.generation, grantAt: now } : {}
    if (this.hub.sendTurn(nodeId, { t: "turn.sync", id, scope, seq, ...grant })) ticket.grantSent = now
    else if (active.notice !== WAITING) {
      active.notice = WAITING
      this.store.appendEvent(conversationId, "status", {
        status: active.asks.size ? "waiting_input" : "running",
        notice: WAITING,
      })
    }
  }

  answer(id: string, askId: string, requestId: number | string, content: Answer["content"], answers: string[][], codexAsync = false, action?: Answer["action"]) {
    const ticket = this.pending.get(id)
    if (!ticket || ticket.stopAt || ticket.active.controller.signal.aborted || !this.current(ticket)) return false
    const command: Answer = { t: "turn.answer", id, generation: ticket.generation, scope: ticket.scope, requestId, content, action }
    const data = JSON.stringify(command)
    if (Buffer.byteLength(data) > 65536) return false
    this.store.answerAsk(ticket.conversationId, askId, answers, data, codexAsync ? "sending" : "answered")
    ticket.answer = data
    this.hub.sendTurn(ticket.nodeId, command)
    return true
  }

  private receive(nodeId: string, state: TurnState) {
    const { id, scope, seq, status, ask, text } = state
    const ticket = this.pending.get(id)
    if (!ticket) {
      // Late output or an ACK lost after commit. Never start or reopen a run here.
      this.hub.sendTurn(nodeId, status === "running"
        ? { t: "turn.cancel", id, scope, generation: state.generation }
        : { t: "turn.ack", id, scope, seq, generation: state.generation })
      return
    }
    if (ticket.nodeId !== nodeId || scope !== ticket.scope || ticket.generation !== state.generation) return
    const current = this.current(ticket)
    const { conversationId, active, generation } = ticket
    if (!ticket.stopAt && (active.controller.signal.aborted || !current))
      return this.cancel(ticket, "账号、助手或电脑的授权已变化")
    if (generation && (ticket.stopAt || state.stop || status === "missing")) {
      if (status !== "missing" && seq <= ticket.seq) return
      if (status === "running") {
        if (state.stop === "pending") {
          // A lease expiry can originate on the target. Persist its stop
          // fence before exposing the receipt or accepting the next sequence.
          const at = ticket.stopAt ?? Date.now()
          this.store.requestTurnStop(id, at, !!ticket.handoff, seq)
          ticket.stopAt = at
          ticket.answer = undefined
          ticket.active.asks.clear()
          ticket.active.stopping = true
          ticket.seq = seq
          this.stoppingNotice(ticket, "employee_stop_received")
        }
        return
      }
      // An already committed completion wins. A stale permission never
      // permits a late response body or a queued successor to cross the boundary.
      if (!current || status !== "complete") {
        const confirmed = status === "interrupted" &&
          (state.stop === "not_started" || state.stop === "cancelled" || state.stop === "exited")
        const ended = confirmed || status === "complete"
        if (!confirmed || !current) active.insertNow = false
        const reason = !ended ? UNCONFIRMED : !current ? "助手权限已变化，本轮已结束"
          : state.error === "lease_expired" ? "执行授权已到期，目标电脑已停止任务"
          : state.stop === "not_started" ? "已取消，任务尚未提交" : "目标电脑已确认停止"
        this.store.finishRun(conversationId, id, reason, "interrupted", undefined, ended ? undefined : scope,
          confirmed && !!current && !!active.insertNow)
        this.finish(ticket)
        this.hub.sendTurn(nodeId, { t: "turn.ack", id, scope, seq, generation })
        return
      }
    }
    if (!current) return
    if (state.recovery && generation && ticket.policy && !ticket.stopAt && status === "running") {
      if (seq < ticket.seq || (seq === ticket.seq && (state.recovery !== "ready" || Date.now()-ticket.last < 2500))) return
      if (state.recovery === "ready") {
        if (!ticket.dispatchHash || ticket.answer || active.asks.size) return
        this.resume(ticket,current,seq)
      } else if (active.notice !== VERIFYING) {
        active.notice = VERIFYING
        this.store.appendEvent(conversationId,"status",{status:"running",notice:VERIFYING})
      }
      ticket.seq = seq
      return
    }
    if (!ticket.stopAt && Date.now() > ticket.deadline + TURN_RECOVERY_MS) return this.cancel(ticket, "等待补发超时，本轮已结束")
    if (status === "missing") return this.cancel(ticket, "电脑未保留该任务，本轮已中断，未自动重试")
    if (ticket.answer) {
      const command = turnCommand.parse(JSON.parse(ticket.answer))
      if (command.t === "turn.answer" && command.requestId === ask?.id && command.scope === scope && command.id === id) {
        this.hub.sendTurn(nodeId, command)
        return
      }
      if (seq > ticket.seq && command.t === "turn.answer") {
        this.store.settleAnswer(conversationId, id, command.requestId, state.answeredRequestId === command.requestId, command.action)
        ticket.answer = undefined
      }
    }
    if (seq <= ticket.seq) return
    // Persist the moving recovery window before consuming the sequence. A restart
    // resets seq, so derive the deadline from the original activity, never receipt.
    const hello = this.hub.nodeStatus(nodeId).hello
    let quiet = false
    if (status === "running" && !state.queued && state.activityAt !== undefined &&
        employeeMode(current.agent.profile.preset) && hello?.activityTurns) {
      const now = Date.now()
      const checked = state.quietCommandAt
      quiet = !!hello.commandMonitoring && !ask && checked !== undefined &&
        checked >= state.activityAt + EMPLOYEE_IDLE_MS - 1000 && checked <= now + 60_000
      const deadline = Math.min(now, quiet ? checked! : state.activityAt) + EMPLOYEE_IDLE_MS
      if (state.activityAt <= now + 60_000 && deadline > ticket.deadline) {
        this.store.extendTurn(id, deadline)
        ticket.deadline = deadline
      }
    }
    for (const note of state.formNotes ?? []) {
      this.store.closeForm(conversationId, id, note)
      for (const [key, pending] of active.asks)
        if (pending.requestId === note.id) active.asks.delete(key)
    }
    if (current.agent.profile.preset === "codex" && status === "running") {
      for (const [key, pending] of active.asks) if (pending.requestId !== ask?.id) {
        this.store.closeForm(conversationId, id, { kind: "expired", id: pending.requestId })
        active.asks.delete(key)
      }
    }
    if (state.bound && !this.store.binding(conversationId)) this.store.bind(conversationId, scope)
    if (state.bound && state.desktopAutoSync && ticket.wasBound === 0 && current.agent.profile.preset !== "codex" &&
        (status === "running" || status === "complete")) this.enableDesktopSync(current.c, nodeId, scope)
    if (status !== "running") {
      if (state.droppedAnswer) this.store.droppedAnswer(conversationId, id)
      const complete = status === "complete" && !!text.trim()
      const { c, agent } = current
      const pair = state.selection
      // Backfill once from this owner's bound writer only. Never overwrite
      // explicit settings or pair an effort with a different model.
      if (complete && pair && state.bound && agent.ownerId === c.ownerId && employeeMode(agent.profile.preset) &&
          this.store.binding(c.id) === scope && (!c.model || (!c.thought && pair.thought)) &&
          (!c.model || resolveModelId(agent.profile.preset, [pair.model], c.model)) &&
          (!c.thought || c.thought === pair.thought)) {
        this.store.modelPreference(c.id, c.ownerId, c.model ?? pair.model, pair.thought ?? "",
          Math.max(Date.now(), (c.settingsAt ?? 0) + 1))
      }
      if (status === "complete") this.store.usage(conversationId,state.usage)
      const reply = complete ? this.store.finalReply(conversationId, id, text) : text
      const files = complete && current.agent.ownerId === current.c.ownerId
        ? [...(state.outputs ?? []), ...deliveryRefs(reply, current.c.cwd ?? current.agent.profile.cwd, true).map(path => ({path}))]
        : undefined
      this.store.finishRun(
        conversationId,
        id,
        complete ? reply : state.error === ACP_ERROR.SESSION_BUSY && current.agent.profile.preset === "deepseek"
          ? "DeepSeek Harness 的这条会话正在使用中，本次提问未发送。请稍后重试。"
          : this.reason(state.error),
        complete ? "complete" : status === "interrupted" ? "interrupted" : "failed",
        files, undefined, complete && (!ticket.stopAt || !!active.insertNow),
      )
      if (complete && state.bound && state.codexAutoSync && ticket.wasBound === 0)
        this.enableDesktopSync(c, nodeId, scope)
      this.finish(ticket)
      this.hub.sendTurn(nodeId, { t: "turn.ack", id, scope, seq, generation })
      if (complete && state.outputs?.length && current.agent.ownerId === current.c.ownerId) this.syncFiles?.(current.c,id)
      return
    }
    if (ask && ![...active.asks.values()].some((a) => a.requestId === ask.id)) {
      const record = this.store.recordAsk(conversationId, id, ask.id, { message: ask.message, fields: ask.fields, codexAsync: ask.codexAsync })
      active.asks.set(record.id, { requestId: ask.id, sessionId: "" })
    }
    if (state.queued) {
      // current(ticket) checked the owner, shared access and pairing above. Confirm
      // this snapshot without sending the original prompt a second time.
      this.hub.sendTurn(nodeId, { t: "turn.sync", id, scope, seq,
        ...(generation ? { generation, grantAt: Date.now() } : {}) })
      if (active.notice !== QUEUED) {
        active.notice = QUEUED
        this.store.appendEvent(conversationId, "status", { status: "running", notice: QUEUED })
      }
    } else if (quiet) {
      if (state.desktop) ticket.desktop = true
      if (active.notice !== QUIET_COMMAND) {
        active.notice = QUIET_COMMAND
        this.store.appendEvent(conversationId, "status", { status: "running", notice: active.notice })
      }
    } else if (state.desktop) {
      // Keep cancellation semantics independent of the visible thinking indicator.
      ticket.desktop = true
      if (active.notice) {
        active.notice = undefined
        this.store.appendEvent(conversationId, "status", { status: "running" })
      }
    } else if ((state.denials ?? 0) > ticket.denials || active.notice === WAITING) {
      ticket.denials = state.denials ?? 0
      active.notice = ticket.denials
        ? "已按安全设置拒绝助手的授权请求（共 " + ticket.denials + " 次）"
        : "已重新连接电脑，继续接收回复"
      this.store.appendEvent(conversationId, "status", { status: ask ? "waiting_input" : "running", notice: active.notice })
    } else if (active.notice === QUEUED || active.notice === QUIET_COMMAND || active.notice === "正在连接助手…") {
      active.notice = undefined
      this.store.appendEvent(conversationId, "status", { status: "running" })
    }
    ticket.seq = seq
    ticket.last = Date.now()
  }

  private reason(code?: string) {
    switch (code) {
      case "employee_idle_timeout":
        return "助手已连续 1 小时无进展，本轮已停止。请先核对已完成的操作。"
      case "queue_timeout":
        return "等待目标电脑空闲超时，本次提问未发送给助手。"
      case "desktop_offline":
        return "电脑已连接，桌面助手未连接。本次未发送，请在目标电脑打开已联动的客户端后重试。"
      case "desktop_unconfirmed":
        return "上次提交的结果尚未确认，已暂停续聊。请先核对桌面记录，再从已确认的回复创建分支。"
      case "desktop_history_changed":
        return "无法确认桌面与平台的会话记录一致，本次未发送。请核对桌面记录，或从已确认的回复创建分支继续。"
      case "desktop_interrupted":
        return "本轮提交后桌面连接中断或会话被接管。请先核对原会话的执行结果，避免重复提交。"
      case "desktop_disabled":
        return "这条会话使用原客户端的存储，已暂停续聊。历史记录已保留，请新建独立后台会话。"
      case "desktop_in_use":
        return "桌面端正在使用这条会话，本次提问未发送。请稍后再试。"
      case "codex_session_busy":
        return "Codex 的这条会话正在使用中或无法确认空闲，本次提问未发送。请稍后重试。"
      case "codex_live_interrupted":
        return "原生任务已中断"
      case "codex_live_failed":
        return "原生任务失败"
      case "codex_desktop_sync_only":
        return "本次未发送。目标电脑的旧版 Daemon 暂不支持自动接续这条 Codex 会话。"
      case "codex_writer_timeout":
        return "等待原 Codex 会话可用超时，本次提问未发送。"
      case "codex_desktop_changed":
        return "本轮已提交，但无法确认执行权限、模型或思考深度与提交时一致。请先核对原会话的执行结果，避免重复操作。"
      case "codex_desktop_unavailable":
        return "未能接入 Mac 上的 Codex 桌面端。请检查桌面端登录状态和原会话，确认后重试。本次提问尚未发送。"
      case "codex_desktop_settings":
        return "无法确认 Codex 桌面端的模型和思考深度与本次选择一致，提问尚未发送。请核对设置后重试。"
      case "codex_desktop_pending":
        return "暂时无法确认 Codex 桌面端的执行结果。请先在原会话查看本轮进度，避免重复提交。"
      case "employee_mode_unavailable":
        return "无法确认助手的自主执行权限，本轮未发送。请检查目标电脑的 Agent 版本和权限设置。"
      case "employee_plan_unavailable":
        return "无法确认助手的计划模式与本轮要求一致，本轮未发送。请检查原会话的模式。"
      case "employee_configuration_changed":
        return "执行期间助手的模型、思考深度或计划模式发生变化，本轮已停止。请核对已完成的操作后再继续。"
      case "employee_permission_required":
        return "助手的执行权限已变化或操作受限，本轮已停止。请核对已完成的操作和目标电脑的权限设置。"
      case "codex_mode_unavailable":
        return "无法确认此会话的 Codex 权限，请检查目标电脑上的授权和适配器版本。本次提问尚未发送。"
      case "zcode_binding_invalid":
        return "无法确认 ZCode 会话归属，请检查目标电脑上的会话映射与工作目录，本轮未发送提问"
      case "session_restore_failed":
        return "原生会话恢复失败，请检查目标电脑上的会话和助手版本。未新建会话"
      case "agent_cooling":
        return "此助手近期连续执行异常或额度受限，已暂停接单。请稍后重试。"
      case "worker_stalled":
        return "执行进程持续无响应，已隔离。请先检查原会话中的执行结果，避免重复操作。"
      case "process_lost":
        return "电脑上的执行进程已停止，未收到完整回复"
      case "quota":
        return "当前模型额度已用完，请稍后重试或切换模型"
      case "zcode":
        return "ZCode 本轮执行失败，请检查模型配置后重试"
      case "incomplete":
        return "助手未返回完整回复，请重新发送消息"
      default:
        return this.publicError(new AcpError(code ?? "failed"))
    }
  }

  private stoppingNotice(ticket: Ticket, notice: string) {
    if (ticket.active.notice === notice) return
    this.store.appendEvent(ticket.conversationId, "status", { status: "running", notice })
    ticket.active.notice = notice
  }

  private deliverStop(ticket: Ticket) {
    const { nodeId, id, scope, generation, stopAt } = ticket
    if (!stopAt) return
    const now = Date.now()
    const nodes = this.deps.acpDaemon?.nodes.list?.()
    const samePair = !nodes || nodes.some(n => n.nodeId === nodeId && n.generation === generation && !n.revoked)
    if (!samePair || now - stopAt >= TURN_RECOVERY_MS) {
      ticket.active.insertNow = false
      this.store.finishRun(ticket.conversationId, id, UNCONFIRMED, "interrupted", undefined, scope)
      this.finish(ticket)
      return
    }
    if (now - ticket.last < 2500) return
    ticket.last = now
    const sent = this.hub.sendTurn(nodeId, { t: "turn.cancel", id, scope, generation })
    if (!sent || ticket.active.notice === WAITING || !ticket.active.notice || now - stopAt > 30000)
      this.stoppingNotice(ticket, !sent ? "employee_stop_offline"
        : now - stopAt > 30000 ? "employee_stop_waiting" : STOPPING)
  }

  cancelHandoff(id: string) {
    const ticket = this.pending.get(id)
    if (!ticket?.stopAt || !ticket.handoff) return
    this.store.requestTurnStop(id, ticket.stopAt, false, ticket.seq)
    ticket.handoff = 0
    ticket.active.insertNow = false
  }

  private cancel(ticket: Ticket, reason: string) {
    const { conversationId, nodeId, id, scope } = ticket
    const unsent = reason.endsWith("本轮未发送")
    if (ticket.generation && !unsent) {
      ticket.active.stopping = true
      if (!ticket.stopAt) {
        const now = Date.now()
        const handoff = !!ticket.active.insertNow
        this.store.requestTurnStop(id, now, handoff, ticket.seq)
        ticket.stopAt = now
        ticket.handoff = +handoff
        ticket.last = 0
        ticket.answer = undefined
        ticket.active.asks.clear()
        this.stoppingNotice(ticket, STOPPING)
      }
      this.deliverStop(ticket)
      return
    }
    this.store.finishRun(conversationId, id, reason, unsent ? "failed" : "interrupted")
    this.finish(ticket)
    if (!unsent) this.hub.sendTurn(nodeId, { t: "turn.cancel", id, scope })
  }

  private finish(ticket: Ticket) {
    this.pending.delete(ticket.id)
    ticket.active.asks.clear()
    ticket.resolve()
  }

  handoff(conversationId?: string) {
    if (!this.closed) this.dispatchQueue?.(conversationId)
  }

  close() {
    clearInterval(this.timer)
    this.closed = true
    this.hub.onCodexAligned = undefined
    this.hub.onCodexInputs = undefined
    this.hub.onDesktopPair = undefined
    this.hub.onSessionReady = undefined
    this.hub.onCodexChange = undefined
    this.hub.onTurn = undefined
    for (const ticket of this.pending.values()) {
      ticket.active.insertNow = false
      this.finish(ticket)
    }
  }
}
