import { accessGrantFingerprint, accessRoleFor, canBindAcp, type AccessPolicy } from "../../acl/access-policy.js"
import { parseConvKey, writableConvKey } from "../../session/keys.js"
import { parseSessionKey } from "../../session/router.js"
import { normalizeGroupId, normalizePersonId } from "../../validators.js"
import { agentSourceAllowed, type AgentClient, type AgentSource, type AskOnceOptions, type AskOptions, type RouteInfo } from "../clients.js"
import { ConcurrencyGate, QueueTimeoutError } from "../gate.js"
import { agentResult, failResult, stripThinking, type AgentResult } from "../result.js"
import type { AgentSessionStore } from "../session-store.js"
import { AcpConnection, AcpError } from "./stdio.js"
import { ACP_HOST_BUSY } from "./daemon-service.js"
import type { AcpRegistry, RegisteredAgent } from "./registry.js"

const MAX_IDLE_CONNECTIONS = 24
const DEFAULT_IDLE_SEC = 1800
const RECHECK_MS = 100

/** 拒绝原因：无能力/无名 access_denied；开Agent能力但未绑定 acp_agent_unbound。 */
type Route =
  | { backend: "denied"; reason: "access_denied" | "acp_agent_unbound" }
  | { backend: "acp"; fingerprint: string; agentId: string; instance?: RegisteredAgent; error?: string; behaviorPrompt: string }

type AcpRoute = Extract<Route, { backend: "acp" }>

interface Session {
  key: string
  convKey: string
  requesterId: string
  route: AcpRoute
  connection: AcpConnection
  sessionId: string
  lastUsed: number
  busy: boolean
}

interface Call {
  convKey: string
  key: string
  requesterId: string
  controller: AbortController
  authorized: () => boolean
  error: string
}

function sameRoute(a: Route, b: Route): boolean {
  if (a.backend === "denied" || b.backend === "denied") {
    return a.backend === "denied" && b.backend === "denied" && a.reason === b.reason
  }
  if (a.fingerprint !== b.fingerprint) return false
  return a.agentId === b.agentId && a.instance?.fingerprint === b.instance?.fingerprint && a.error === b.error
}

function sourceMatches(source: AgentSource | undefined, requesterId: string): source is AgentSource {
  if (!source) return false
  const { kind, groupId, person, legacy } = parseConvKey(source.convKey)
  return !legacy && person === requesterId && source.convKey === writableConvKey(groupId, requesterId)
    && (kind === "dm" || (kind === "group" && normalizeGroupId(groupId) === groupId))
}

function slotMatches(slot: string, source: AgentSource): boolean {
  const parsed = parseSessionKey(slot)
  return Boolean(parsed && parsed.scope === source.convKey && parsed.tier === source.tier
    && (parsed.scene === "chat" || parsed.scene === "chitchat" || parsed.scene === "log")
    && /^(main|t[1-9]\d*)$/.test(parsed.topic))
}

/** 可整场清理的来源键：只认规范的「场所×人」现行键；空值、旧键、群级键、含分隔符或非规范写法一律返回空。 */
function conversationScope(convKey: string): string {
  const { kind, groupId, person, legacy } = parseConvKey(convKey)
  if (legacy || !person || convKey !== writableConvKey(groupId, person)) return ""
  return kind === "dm" || (kind === "group" && normalizeGroupId(groupId) === groupId) ? convKey : ""
}

/**
 * ACP 是唯一 Agent 后端：共享角色显式绑定（agentId）已登记、且归属启用管理员账号的 ACP 助手才能使用；助手在用户电脑上由常驻 Daemon 执行，不再走 SSH。
 * 普通成员的个人助手不进入共享角色；本机、WSL 与其他预设已退役，不提供启动入口。
 * 未绑定（acp_agent_unbound）或无 Agent 能力（access_denied）一律拒绝，不回落任何其他后端；
 * 匿名（不带身份与来源）的一次性调用同样拒绝。绑定/ACL/原路授权与授权指纹、会话槽、
 * 并发控制、取消、历史会话读的口径与入站编排一致。下线助手（acp_agent_offline）在每次
 * 路由与在途复核时拒绝，已建立的会话随换代作废；重新上线是新一代，不复用旧会话。
 *
 * ACP 会话只在原进程、原来源槽和原授权下续用。SQLite 映射仅用于会话列表，冷启动从新会话开始。
 */
export class AcpAgentRouter implements AgentClient {
  private readonly sessions = new Map<string, Session>()
  private readonly calls = new Set<Call>()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly now: () => number
  private closed = false
  private lastSweepAt = 0

  constructor(private readonly options: {
    registry: AcpRegistry
    accessPolicy: () => AccessPolicy | null
    gate: ConcurrencyGate
    store: AgentSessionStore | null
    now?: () => number
    idleSec?: () => number
  }) {
    this.now = options.now ?? (() => Date.now() / 1000)
    this.timer = setInterval(() => this.recheck(), RECHECK_MS)
    this.timer.unref()
  }

  get backend(): string { return "acp" }

  private route(requesterId: string): Route {
    try {
      const policy = this.options.accessPolicy()
      const access = accessRoleFor(policy, requesterId)
      const fingerprint = accessGrantFingerprint(policy, requesterId)
      if (!access || !fingerprint) return { backend: "denied", reason: "access_denied" }
      const { agentId, capabilities } = access.role
      if (!agentId) return { backend: "denied", reason: capabilities.agent ? "acp_agent_unbound" : "access_denied" }
      const base = { backend: "acp" as const, agentId, fingerprint, behaviorPrompt: capabilities.behaviorPrompt }
      if (!canBindAcp(access.id, capabilities)) return { ...base, error: "acp_role_not_supported" }
      const registry = this.options.registry.catalog()
      const instance = registry.agents.get(agentId)
      if (!instance) return { ...base, error: registry.status === "invalid" ? "acp_registry_invalid" : "acp_agent_not_registered" }
      // 成员名下的个人助手不得经共享角色执行：归属判定缺失或不可读时同样拒绝（fail-closed）。
      if (!this.options.registry.shareable(agentId)) return { ...base, error: "acp_agent_personal" }
      // 下线助手在每次路由计算时拒绝（真实会话不拉起）；管理端的连接测试不经此路径，下线仍可诊断。
      if (instance.offline) return { ...base, error: "acp_agent_offline" }
      return { ...base, instance }
    } catch {
      return { backend: "denied", reason: "access_denied" }
    }
  }

  routeInfo(requesterId: string): RouteInfo {
    const route = this.route(requesterId)
    if (route.backend === "denied") return { backend: "denied", reason: route.reason }
    const info: RouteInfo = { backend: "acp", agentId: route.agentId }
    if (route.error) info.error = route.error
    return info
  }

  captureRoute(requesterId: string): () => boolean {
    const baseline = this.route(requesterId)
    let valid = true
    return () => (valid = valid && !this.closed && sameRoute(baseline, this.route(requesterId)))
  }

  async ask(prompt: string, opts: AskOptions): Promise<AgentResult> {
    const scope = parseSessionKey(opts.chatKey)?.scope ?? opts.chatKey
    const requesterId = normalizePersonId(opts.requesterId ?? parseConvKey(scope).person) ?? ""
    const route = this.route(requesterId)
    if (this.closed) return failResult("closed", { backend: "none" })
    // 来源在入口处就已取消：按取消报告（与执行中取消的口径一致），不当作授权拒绝，也不启动 Agent。
    if (opts.source?.signal?.aborted) return failResult("aborted", route.backend === "acp" ? this.meta(route) : { backend: "none" })
    if (route.backend === "denied") return failResult(route.reason, { backend: "none" })
    if (opts.allowed === false || (opts.aclDecision && opts.aclDecision !== "allow") || !agentSourceAllowed(opts.source)) {
      return failResult("access_denied", this.meta(route))
    }
    if (!opts.requesterId || !sourceMatches(opts.source, requesterId) || !slotMatches(opts.chatKey, opts.source)) {
      return failResult("acp_source_required", this.meta(route))
    }
    return this.execute(prompt, opts, requesterId, route, opts.source, opts.chatKey)
  }

  async askOnce(prompt: string, opts: AskOnceOptions): Promise<AgentResult> {
    if (this.closed) return failResult("closed", { backend: "none" })
    // 匿名（不带身份与来源）的一次性调用拒绝：ACP 只服务显式绑定的可信来源，没有平台内部零工具后端。
    if (opts.requesterId === undefined && !opts.source) return failResult("access_denied", { backend: "none" })
    const requesterId = normalizePersonId(opts.requesterId) ?? ""
    const route = this.route(requesterId)
    if (opts.source?.signal?.aborted) return failResult("aborted", route.backend === "acp" ? this.meta(route) : { backend: "none" })
    if (route.backend === "denied") return failResult(route.reason, { backend: "none" })
    if (!sourceMatches(opts.source, requesterId) || !agentSourceAllowed(opts.source)) {
      return failResult("access_denied", this.meta(route))
    }
    return this.execute(prompt, opts, requesterId, route, opts.source)
  }

  private meta(route: AcpRoute): Record<string, unknown> {
    return { backend: "acp", agentId: route.agentId }
  }

  private execute(prompt: string, opts: AskOnceOptions, requesterId: string, route: AcpRoute, source: AgentSource, slot?: string): Promise<AgentResult> {
    if (!route.instance) {
      if (slot) this.remove(slot)
      return Promise.resolve(failResult(route.error ?? "acp_agent_not_registered", this.meta(route)))
    }
    const instance = route.instance
    const timeoutSec = Number.isFinite(opts.timeoutSec) ? Math.max(0, opts.timeoutSec) : 60
    const deadline = Date.now() + timeoutSec * 1000
    const call: Call = {
      convKey: source.convKey, key: slot ?? "", requesterId, controller: new AbortController(), error: "",
      authorized: () => !this.closed && !source.signal?.aborted && agentSourceAllowed(source) && sameRoute(route, this.route(requesterId)),
    }
    const relayAbort = () => this.abort(call, "aborted")
    source.signal?.addEventListener("abort", relayAbort, { once: true })
    if (source.signal?.aborted) relayAbort()
    this.calls.add(call)
    return this.options.gate.run(slot ?? `acp:once:${source.convKey}`, async () => {
      if (!this.checkCall(call)) return failResult(call.error, this.meta(route))
      const remaining = deadline - Date.now()
      if (remaining <= 0) return failResult("queue_timeout", this.meta(route))
      const timer = setTimeout(() => this.abort(call, "timeout"), remaining)
      const { signal } = call.controller
      let session: Session | undefined
      let connection: AcpConnection | undefined
      let sessionId = ""
      let accepted = false
      let retain = false
      try {
        if (slot) {
          session = this.liveSession(slot)
          if (session && (session.requesterId !== requesterId || !sameRoute(route, session.route))) {
            this.remove(slot)
            session = undefined
          }
        }
        if (session) {
          session.busy = true
          connection = session.connection
          sessionId = session.sessionId
        } else {
          // 节点不在线时注册表抛 acp_host_offline / acp_host_revoked，由下面的 catch 归类。
          const opened = this.openOnHost(instance)
          if (!opened) throw new AcpError("acp_spawn_failed")
          connection = opened
          await connection.initialize(signal)
          if (!this.checkCall(call)) throw new AcpError(call.error)
          sessionId = await connection.newSession(signal)
        }
        if (!this.checkCall(call)) throw new AcpError(call.error)
        const text = slot && route.behaviorPrompt ? `【角色行为要求】\n${route.behaviorPrompt}\n\n${prompt}` : prompt
        const result = await connection.prompt(sessionId, text, signal)
        accepted = true
        if (!this.checkCall(call)) throw new AcpError(call.error, true)
        if (result.stopReason !== "end_turn" && result.stopReason !== "max_tokens") {
          return agentResult({ ok: false, error: result.stopReason === "cancelled" ? "aborted" : "acp_prompt_incomplete", accepted, meta: this.meta(route) })
        }
        const answer = stripThinking(result.text)
        if (!answer) return agentResult({ ok: false, error: "empty_output", accepted, meta: this.meta(route) })
        if (slot && connection.alive) {
          if (session) {
            session.lastUsed = this.now()
            this.options.store?.touchAcpSession(slot)
          } else {
            this.options.store?.setAcpSession({ key: slot, person: requesterId, agentId: route.agentId,
              grantFingerprint: route.fingerprint, configFingerprint: instance.fingerprint })
            session = { key: slot, convKey: source.convKey, requesterId, route, connection, sessionId, lastUsed: this.now(), busy: true }
            this.sessions.set(slot, session)
          }
          retain = true
        }
        return agentResult({ text: answer, accepted, sessionId, meta: { ...this.meta(route), stopReason: result.stopReason } })
      } catch (error) {
        const code = call.error || (error instanceof AcpError ? error.code : "acp_unavailable")
        return agentResult({ ok: false, error: code, accepted: accepted || (error instanceof AcpError && error.accepted), meta: this.meta(route) })
      } finally {
        clearTimeout(timer)
        if (session) session.busy = false
        if (!retain) {
          if (session && this.sessions.get(session.key) === session) this.remove(session.key)
          else connection?.close()
        }
        this.evictIdle()
      }
    }, timeoutSec, call.controller.signal).catch((error: unknown) => {
      const code = call.error || (error instanceof QueueTimeoutError ? "queue_timeout" : "acp_unavailable")
      return failResult(code, this.meta(route))
    }).finally(() => {
      source.signal?.removeEventListener("abort", relayAbort)
      this.calls.delete(call)
    })
  }

  /**
   * 打开连接。节点流数已满（acp_host_busy）时先回收本路由器名下同一台电脑最旧的空闲会话，
   * 再重试一次；仍满则把 acp_host_busy 交给上层给出「电脑正忙」的提示。
   */
  private openOnHost(instance: RegisteredAgent): AcpConnection | null {
    try {
      return this.options.registry.open(instance)
    } catch (error) {
      if (!(error instanceof AcpError) || error.code !== ACP_HOST_BUSY) throw error
      if (!this.evictHost(instance.host.id)) throw error
    }
    return this.options.registry.open(instance)
  }

  /** 回收指定电脑上最旧的空闲会话；没有可回收的返回 false。 */
  private evictHost(hostId: string): boolean {
    const idle = [...this.sessions.values()]
      .filter((session) => !session.busy && session.route.instance?.host.id === hostId)
      .sort((a, b) => a.lastUsed - b.lastUsed)
    const oldest = idle[0]
    if (oldest === undefined) return false
    this.remove(oldest.key)
    return true
  }

  private checkCall(call: Call): boolean {
    if (call.controller.signal.aborted) return false
    if (call.authorized()) return true
    // 在途复核失败的原因可归为助手下线时按下线报告，其余（撤权、换绑、登记换代）仍按授权变化。
    const current = this.route(call.requesterId)
    this.abort(call, current.backend === "acp" && current.error === "acp_agent_offline" ? "acp_agent_offline" : "acp_authorization_changed")
    return false
  }

  private abort(call: Call, error: string): void {
    if (call.controller.signal.aborted) return
    call.error = error
    call.controller.abort()
  }

  /**
   * 仍然可续用的会话：进程还在，且仍是同一个人、同一份授权与登记。
   *
   * 这里不看任何一次调用的来源（AgentSource）是否仍然有效。来源的 signal 与 stillAllowed 只属于发起它的
   * 那一次调用，调用结束后仍可能变化，例如编排层处理追加消息时会作废上一轮的 signal。若据此判断，
   * 同槽的下一轮会在复用之前就被判成失效，每次追加都换一个新进程和新会话。当前这一次调用是否仍然有效，
   * 由它自己的 call.authorized 在出队后、建会话后和交付前校验；在途调用被取消或撤权时，由 execute 的收尾丢弃会话。
   */
  private liveSession(key: string): Session | undefined {
    const session = this.sessions.get(key)
    if (!session) return undefined
    if (!session.connection.alive || !sameRoute(session.route, this.route(session.requesterId))) {
      this.remove(key)
      return undefined
    }
    return session
  }

  private recheck(): void {
    for (const call of this.calls) this.checkCall(call)
    // 活跃调用以较短周期处理撤权。空闲进程另以秒级周期回收，避免重复查询配置。
    const now = this.now()
    if (now - this.lastSweepAt < 1) return
    this.lastSweepAt = now
    this.evictIdle()
  }

  private evictIdle(): void {
    const idleSec = this.options.idleSec?.() ?? DEFAULT_IDLE_SEC
    const idle = Array.from(this.sessions.values()).filter(s => !s.busy).sort((a, b) => a.lastUsed - b.lastUsed)
    for (const session of idle) {
      if (idleSec > 0 && this.now() - session.lastUsed > idleSec) this.remove(session.key)
      else this.liveSession(session.key)
    }
    const remaining = idle.filter(s => this.sessions.has(s.key))
    for (const session of remaining.slice(0, Math.max(0, remaining.length - MAX_IDLE_CONNECTIONS))) this.remove(session.key)
  }

  /** 丢弃一个会话槽：结束进程，并清掉它的列表元数据。内存里没有进程时（上一进程遗留的行）元数据同样要清，显式重置才算完整。 */
  private remove(key: string): void {
    const session = this.sessions.get(key)
    this.sessions.delete(key)
    session?.connection.close()
    this.options.store?.dropAcpSession(key)
  }

  /** 会话槽只对应用户来源槽；非用户槽（平台内部任务等）在 ACP 唯一后端下没有会话。 */
  hasSession(key: string): boolean {
    if (this.closed) return false
    const scope = parseSessionKey(key)?.scope ?? key
    return Boolean(conversationScope(scope)) && this.route(parseConvKey(scope).person).backend === "acp" && Boolean(this.liveSession(key))
  }

  sessionAge(key: string): number {
    if (this.closed) return Number.POSITIVE_INFINITY
    const scope = parseSessionKey(key)?.scope ?? key
    if (!conversationScope(scope) || this.route(parseConvKey(scope).person).backend !== "acp") return Number.POSITIVE_INFINITY
    const session = this.liveSession(key)
    return session ? Math.max(0, this.now() - session.lastUsed) : Number.POSITIVE_INFINITY
  }

  dropSession(key: string): void {
    for (const call of this.calls) if (call.key === key) this.abort(call, "aborted")
    this.remove(key)
  }

  dropConversation(convKey: string): void {
    for (const call of this.calls) if (call.convKey === convKey) this.abort(call, "aborted")
    for (const session of this.sessions.values()) if (session.convKey === convKey) this.remove(session.key)
    // 该来源只存在于会话库里的会话元数据（上一进程遗留的行）也一并清掉；非规范的来源键不清理任何元数据。
    if (conversationScope(convKey)) this.options.store?.dropAcpConversation(convKey)
  }

  health(): boolean {
    return !this.closed && Array.from(this.sessions.values()).some(s => s.connection.alive)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    for (const call of this.calls) this.abort(call, "closed")
    for (const key of this.sessions.keys()) this.remove(key)
  }
}
