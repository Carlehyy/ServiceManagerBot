/**
 * Pi 后端（AgentClient）：会话键沿用 print/sdk 的槽位规则（pi:${chatKey}），
 * 并把工号写入会话元数据。权限门未通过时不创建 Pi 会话。
 * CodeAgent（print/sdk）保留在 factory 中作回退后端，本客户端失败不会自动改走 ask 或放开工具。
 */
import { randomUUID } from "node:crypto"
import { ALLOW, type AclDecision } from "../../acl/index.js"
import { personIdFromKey } from "../../session/keys.js"
import { log } from "../../logger.js"
import { agentResult, classifyError, failResult, stripThinking, type AgentResult } from "../result.js"
import { ConcurrencyGate, QueueTimeoutError } from "../gate.js"
import type { AgentClient, AskOptions } from "../clients.js"
import type { AgentSessionStore } from "../session-store.js"
import { PiGateError, PI_GATE } from "./errors.js"
import { assertCanStartPi, assertPermissionExtensionLoaded, lockYoloRuntimeApi, type PreparedPiEnv } from "./runtime.js"
import { defaultSessionPolicyBinder, normalizeRole, type RoleName, type SessionPolicyBinding } from "./role-policy.js"

/** 从 writable conv key 或 scene|scope|tier|topic 会话键中取出工号。 */
export function requesterFromAgentKey(key: string): string {
  const parts = String(key ?? "").split("|")
  const scope = parts.length === 4 ? (parts[1] ?? "") : String(key ?? "")
  return personIdFromKey(scope)
}


export interface PiRuntime {
  start(env: PreparedPiEnv): Promise<void>
  close(): void
  health(): boolean
  loadedExtensions(): string[]
  yoloMode?(): boolean
  createSession(opts: { convKey: string; requesterId: string; kind: string; role?: string; binding?: SessionPolicyBinding }): Promise<string>
  sessionExists(id: string): Promise<boolean>
  prompt(sessionId: string, text: string, opts: { timeoutSec: number; requesterId: string }): Promise<{ accepted: boolean; text?: string; error?: string }>
  abort?(sessionId: string): Promise<void>
  /** 释放内存里的会话（once 用完即弃、dropSession 时调用）。 */
  disposeSession?(sessionId: string): void
}

export interface PiAgentOptions {
  env: PreparedPiEnv
  runtime: PiRuntime
  store?: AgentSessionStore | null
  gate?: ConcurrencyGate
  /** 测试可注入；默认要求调用方显式允许后才建会话。未传 allowed 时沿用入口 ACL（由 ask 的 allowed 控制）。 */
  defaultAllowed?: boolean
  /**
   * 按角色+工号解析会话策略绑定（cwd/工具/路径门）。未提供时用默认绑定器（agentDir 派生工作区根）。
   * 绑定失败（如工号无法派生安全工作区名）fail-closed：该次请求拒绝，不回落、不放宽。
   */
  bindPolicy?: (o: { role: RoleName; requesterId: string }) => SessionPolicyBinding
}

interface TrackedSession {
  id: string
  role: RoleName
}

export class PiAgent implements AgentClient {
  readonly backend = "pi"
  private readonly env: PreparedPiEnv
  private readonly runtime: PiRuntime
  private readonly store: AgentSessionStore | null
  private readonly gate: ConcurrencyGate
  private readonly bindPolicy: (o: { role: RoleName; requesterId: string }) => SessionPolicyBinding
  private readonly sessions = new Map<string, TrackedSession>()
  private started = false
  private closed = false

  constructor(opts: PiAgentOptions) {
    this.env = opts.env
    this.runtime = opts.runtime
    this.store = opts.store ?? null
    this.gate = opts.gate ?? new ConcurrencyGate(3)
    this.bindPolicy = opts.bindPolicy ?? defaultSessionPolicyBinder({ agentDir: String(opts.env?.agentDir ?? "") })
  }

  private ns(chatKey: string): string {
    return `pi:${chatKey}`
  }

  private async ensureStarted(): Promise<void> {
    if (this.started) {
      assertPermissionExtensionLoaded(this.env, {
        loadedNames: this.runtime.loadedExtensions(),
        yoloMode: this.runtime.yoloMode?.(),
      })
      return
    }
    await this.runtime.start(this.env)
    lockYoloRuntimeApi()
    assertPermissionExtensionLoaded(this.env, {
      loadedNames: this.runtime.loadedExtensions(),
      yoloMode: this.runtime.yoloMode?.(),
    })
    this.started = true
  }

  /** 按角色+工号解析策略绑定；绑定失败 fail-closed（该次请求拒绝）。 */
  private bind(role: RoleName, requesterId: string): SessionPolicyBinding {
    return this.bindPolicy({ role, requesterId })
  }

  private async getSession(chatKey: string, requesterId: string, kind: string, role: RoleName): Promise<string> {
    // once（意图路由等一次性调用）：每次新建、用完即弃，不进内存映射也不写 SQLite，避免会话与行无限增长。
    if (kind === "once") {
      return this.runtime.createSession({ convKey: chatKey, requesterId, kind, role, binding: this.bind(role, requesterId) })
    }
    const key = this.ns(chatKey)
    const mem = this.sessions.get(key)
    if (mem) {
      // 恢复会话同样按当前角色绑定：角色变化（名单热调整）即丢弃重建，不沿用旧角色的工具集。
      if (mem.role === role) return mem.id
      log("agent", `Pi 会话角色已变化（${mem.role}→${role}），重建会话: ${chatKey}`)
      this.dropSession(chatKey)
    } else if (this.store) {
      // 只复用本进程内已知角色的会话；SQLite 里的历史 ID 先确认运行时仍持有，否则当作新建。
      for (const alt of [`pi:${chatKey}`, chatKey, `print:${chatKey}`, `sdk:${chatKey}`]) {
        const cand = this.store.get(alt) || ""
        if (!cand) continue
        if (!(await this.runtime.sessionExists(cand))) {
          this.store.drop(alt)
          continue
        }
        if (alt === `pi:${chatKey}`) {
          // 运行时持有但本 PiAgent 无角色记录（跨装配遗留）：保守重建，避免沿用未知角色的工具集。
          log("agent", `Pi 会话映射缺少角色记录，重建会话: ${chatKey}`)
          this.store.drop(alt)
        }
        break
      }
    }
    const binding = this.bind(role, requesterId)
    const sess = await this.runtime.createSession({ convKey: chatKey, requesterId, kind, role, binding })
    if (sess) {
      this.sessions.set(key, { id: sess, role })
      this.store?.set(key, sess, kind)
    }
    return sess
  }

  async ask(prompt: string, o: AskOptions): Promise<AgentResult> {
    const requesterId = o.requesterId || requesterFromAgentKey(o.chatKey)
    if (o.allowed === false || (o.aclDecision && o.aclDecision !== ALLOW)) {
      return failResult(PI_GATE.ACL_DENIED, { backend: this.backend, accepted: false, requesterId })
    }
    const role = normalizeRole(o.role)
    try {
      assertCanStartPi((o.aclDecision ?? ALLOW) as AclDecision)
      return await this.gate.run(o.chatKey, () => this.askInner(prompt, o, requesterId, role), o.timeoutSec)
    } catch (e) {
      if (e instanceof QueueTimeoutError) return failResult("queue_timeout", { backend: this.backend })
      if (e instanceof PiGateError) {
        log("agent", `Pi 权限门拒绝启动: ${e.code} ${e.message}`)
        return failResult(e.code, { backend: this.backend, accepted: false, requesterId })
      }
      // 运行时异常（SDK 加载失败、网络等）同样拒绝该次请求，不回落 CodeAgent。
      log("agent", `Pi 运行时异常: ${String((e as Error)?.message || e).slice(0, 300)}`)
      return failResult("pi_runtime_error", { backend: this.backend, accepted: false, requesterId })
    }
  }

  private async askInner(prompt: string, o: AskOptions, requesterId: string, role: RoleName): Promise<AgentResult> {
    if (this.closed) return failResult("closed", { backend: this.backend, accepted: false })
    await this.ensureStarted()
    // 游客优先不启动 Pi 由入口层保证；若游客请求仍到达此处（兜底），按零工具会话处理（binding.tools 为空）。
    const sess = await this.getSession(o.chatKey, requesterId, o.kind ?? "chat", role)
    if (!sess) return { ...failResult("session_create_failed", { backend: this.backend, requesterId }), accepted: false }
    let posted: Awaited<ReturnType<PiRuntime["prompt"]>>
    try {
      posted = await this.runtime.prompt(sess, prompt, { timeoutSec: o.timeoutSec, requesterId })
    } finally {
      if (o.kind === "once") this.runtime.disposeSession?.(sess)
    }
    if (!posted.accepted) {
      const err = posted.error || "agent_error"
      if (classifyError(err) === "http_404") this.dropSession(o.chatKey)
      return { ...failResult(err, { backend: this.backend, requesterId }), accepted: false }
    }
    const out = stripThinking(posted.text || "")
    return agentResult({
      text: out,
      sessionId: sess,
      ok: Boolean(out) && !posted.error,
      error: posted.error ?? (out ? "" : "empty_output"),
      accepted: true,
      meta: { backend: this.backend, requesterId, convKey: o.chatKey, role },
    })
  }

  async askOnce(prompt: string, o: { timeoutSec: number } = { timeoutSec: 60 }): Promise<AgentResult> {
    const key = `once:${randomUUID().slice(0, 8)}`
    // 平台内部一次性 LLM 调用（意图/定时/监听解析）不携带角色：按最保守（游客=零工具）处理。
    return this.ask(prompt, { chatKey: key, timeoutSec: o.timeoutSec, kind: "once", requesterId: "once" })
  }

  hasSession(key: string): boolean {
    return this.sessions.has(this.ns(key)) || Boolean(this.store?.get(this.ns(key)))
  }

  sessionAge(key: string): number {
    return this.store?.age(this.ns(key)) ?? (this.hasSession(key) ? 0 : Number.POSITIVE_INFINITY)
  }

  dropSession(key: string): void {
    const tracked = this.sessions.get(this.ns(key))
    const id = tracked?.id || this.store?.get(this.ns(key)) || ""
    if (id) this.runtime.disposeSession?.(id)
    this.sessions.delete(this.ns(key))
    this.store?.drop(this.ns(key))
  }

  health(): boolean {
    return !this.closed && this.started && this.runtime.health()
  }

  close(): void {
    this.closed = true
    this.runtime.close()
  }
}

/** 测试替身：记录是否被 start / createSession（含角色与策略绑定），并报告已加载的扩展。 */
export class FakePiRuntime implements PiRuntime {
  started = false
  closed = false
  healthy = true
  extensions: string[] = ["pi-permission-system"]
  yolo = false
  sessions = new Map<string, { convKey: string; requesterId: string; kind: string; role?: string; binding?: SessionPolicyBinding }>()
  /** 全部 createSession 调用记录（含 once 用完即弃的会话）。 */
  created: Array<{ convKey: string; requesterId: string; kind: string; role?: string; binding?: SessionPolicyBinding }> = []
  prompts: Array<{ sessionId: string; text: string; requesterId: string }> = []
  autoReply: (sessionId: string, text: string) => { accepted: boolean; text?: string; error?: string } = (sid, text) => ({
    accepted: true,
    text: `PI:${text}`,
  })

  async start(): Promise<void> { this.started = true }
  close(): void { this.closed = true }
  health(): boolean { return this.healthy }
  loadedExtensions(): string[] { return this.extensions }
  yoloMode(): boolean { return this.yolo }
  async sessionExists(id: string): Promise<boolean> { return this.sessions.has(id) }
  disposed: string[] = []
  disposeSession(id: string): void { this.disposed.push(id); this.sessions.delete(id) }
  async createSession(opts: { convKey: string; requesterId: string; kind: string; role?: string; binding?: SessionPolicyBinding }): Promise<string> {
    const id = `pi_${randomUUID().slice(0, 8)}`
    this.sessions.set(id, opts)
    this.created.push({ ...opts })
    return id
  }
  async prompt(sessionId: string, text: string, opts: { requesterId: string }) {
    this.prompts.push({ sessionId, text, requesterId: opts.requesterId })
    return this.autoReply(sessionId, text)
  }
}
