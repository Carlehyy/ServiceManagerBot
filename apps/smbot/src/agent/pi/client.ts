/**
 * Pi 后端（AgentClient）：会话键沿用 print/sdk 的槽位规则（pi:${chatKey}），
 * 并把工号写入会话元数据。权限门未通过时不创建 Pi 会话。
 * CodeAgent（print/sdk）保留在 factory 中作显式回退后端（v1 访问策略治理下被拒绝），
 * 本客户端失败不会自动改走 ask 或放开工具。
 *
 * v1 访问策略（accessPolicy accessor，生产始终注入）：用户会话按工号×授权指纹绑定
 * （acl/access-policy.ts 的 accessRoleFor/accessGrantFingerprint），三处检查
 * （排队前/出队建会话前/结果交付前）；授权指纹变化（含降权）即丢弃重建会话，不沿用旧上下文/工具。
 * askOnce 仅保留平台内部零工具路径（不携带角色、不解析授权）；未注入 accessor 时保留
 * 旧 RoleName 兼容分支（行为与旧版一致，不放开任何新权限）。
 */
import { randomUUID } from "node:crypto"
import { ALLOW, type AclDecision } from "../../acl/index.js"
import type { AccessPolicy } from "../../acl/access-policy.js"
import { personIdFromKey } from "../../session/keys.js"
import { log } from "../../logger.js"
import { agentResult, classifyError, failResult, stripThinking, type AgentResult } from "../result.js"
import { ConcurrencyGate, QueueTimeoutError } from "../gate.js"
import type { AgentClient, AskOptions } from "../clients.js"
import type { AgentSessionStore } from "../session-store.js"
import { PiGateError, PI_GATE } from "./errors.js"
import { assertCanStartPi, assertPermissionExtensionLoaded, lockYoloRuntimeApi, type PreparedPiEnv } from "./runtime.js"
import { defaultSessionPolicyBinder, normalizeRole, type RoleName, type SessionPolicyBinding } from "./role-policy.js"
import { defaultAccessSessionBinder, resolveAccessGrant, type AccessGrant, type AccessGrantOutcome, type AccessSessionBinding } from "./access-binding.js"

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
   * v1 访问策略（accessPolicy）下仅用于平台内部 askOnce 的零工具会话；用户会话一律走 bindAccess。
   */
  bindPolicy?: (o: { role: RoleName; requesterId: string }) => SessionPolicyBinding
  /**
   * v1 访问策略 accessor（生产装配始终注入；null=策略未配置/损坏=Pi 关闭）。
   * 每次请求实时读取（热更新生效），三处检查：排队前、出队后建会话前、结果交付前；
   * 未授权（未列名/黑名单/角色未开 agent 能力）一律拒绝拉起 Pi；近轮历史与授权指纹
   * 由入站同伴按结果 meta 里的 grantFingerprint/roleId 处理。
   */
  accessPolicy?: () => AccessPolicy | null
  /** v1 工号授权 → 会话策略绑定（角色能力 → cwd/工具/路径门/行为提示词）。缺省 defaultAccessSessionBinder。 */
  bindAccess?: (grant: AccessGrant) => AccessSessionBinding
}

/** 一次 ask 的会话归属：平台内部零工具 / 旧 RoleName 兼容 / v1 访问策略（工号×授权指纹）。 */
type Turn =
  | { kind: "internal" }
  | { kind: "compat"; role: RoleName }
  | { kind: "access"; grant: AccessGrant }

interface TrackedSession {
  id: string
  /** 旧 RoleName 口径（兼容分支）。 */
  role?: RoleName
  /** v1 授权指纹（访问策略分支）：复用必须与当前工号授权指纹一致。 */
  grantFp?: string
}

export class PiAgent implements AgentClient {
  readonly backend = "pi"
  private readonly env: PreparedPiEnv
  private readonly runtime: PiRuntime
  private readonly store: AgentSessionStore | null
  private readonly gate: ConcurrencyGate
  private readonly bindPolicy: (o: { role: RoleName; requesterId: string }) => SessionPolicyBinding
  private readonly accessPolicy: (() => AccessPolicy | null) | null
  private readonly bindAccess: (grant: AccessGrant) => AccessSessionBinding
  private readonly sessions = new Map<string, TrackedSession>()
  private started = false
  private closed = false

  constructor(opts: PiAgentOptions) {
    this.env = opts.env
    this.runtime = opts.runtime
    this.store = opts.store ?? null
    this.gate = opts.gate ?? new ConcurrencyGate(3)
    this.bindPolicy = opts.bindPolicy ?? defaultSessionPolicyBinder({ agentDir: String(opts.env?.agentDir ?? "") })
    this.accessPolicy = opts.accessPolicy ?? null
    this.bindAccess = opts.bindAccess ?? defaultAccessSessionBinder({ agentDir: String(opts.env?.agentDir ?? "") })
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

  /** v1 工号授权 → 会话策略绑定；绑定失败 fail-closed（该次请求拒绝）。 */
  private bindGrant(grant: AccessGrant): AccessSessionBinding {
    return this.bindAccess(grant)
  }

  /**
   * v1 授权解析：实时读策略并取该工号的 agent 授权（角色 capabilities.agent 必须开启）。
   * 未配置/损坏策略（access_policy_missing）、未列名/黑名单/未开 agent 能力（access_denied）
   * 一律拒绝（不拉起 Pi，普通游客只走 FAQ）。
   */
  private agentGrant(requesterId: string): AccessGrantOutcome {
    const r = resolveAccessGrant(this.accessPolicy!, requesterId)
    if (!r.ok) return r
    if (r.grant.role.capabilities.agent !== true) return { ok: false, reason: PI_GATE.ACCESS_DENIED }
    return r
  }

  /** SQLite 里的历史会话 ID：只复用本进程内已知角色/授权指纹的会话；运行时已丢或跨装配遗留一律清理重建。 */
  private async dropStaleStoredSession(chatKey: string): Promise<void> {
    if (!this.store) return
    for (const alt of [`pi:${chatKey}`, chatKey, `print:${chatKey}`, `sdk:${chatKey}`]) {
      const cand = this.store.get(alt) || ""
      if (!cand) continue
      if (!(await this.runtime.sessionExists(cand))) {
        this.store.drop(alt)
        continue
      }
      if (alt === `pi:${chatKey}`) {
        // 运行时持有但本 PiAgent 无角色/授权指纹记录（跨装配遗留）：保守重建，避免沿用未知授权的工具集。
        log("agent", `Pi 会话映射缺少角色/授权记录，重建会话: ${chatKey}`)
        this.store.drop(alt)
      }
      break
    }
  }

  private async getSession(chatKey: string, requesterId: string, kind: string, turn: Turn): Promise<string> {
    // once（意图路由等平台内部一次性调用）：每次新建、用完即弃，零工具内部绑定（不解析授权、不带角色、无工作区）。
    if (kind === "once") {
      return this.runtime.createSession({ convKey: chatKey, requesterId, kind, role: "guest", binding: this.bindPolicy({ role: "guest", requesterId: "once" }) })
    }
    const key = this.ns(chatKey)
    const mem = this.sessions.get(key)
    if (mem && turn.kind !== "internal") {
      if (turn.kind === "access") {
        // 授权指纹一致才复用；降权/改权（指纹变化）或跨模式遗留（无指纹记录）一律丢弃重建，不沿用旧上下文/工具。
        if (mem.grantFp === turn.grant.fingerprint) return mem.id
        log("agent", `Pi 会话授权指纹已变化（${mem.grantFp ? mem.grantFp.slice(0, 8) : "无记录"}→${turn.grant.fingerprint.slice(0, 8)}），重建会话: ${chatKey}`)
        this.dropSession(chatKey)
      } else {
        // 恢复会话同样按当前角色绑定：角色变化（名单热调整）即丢弃重建，不沿用旧角色的工具集。
        if (mem.role === turn.role) return mem.id
        log("agent", `Pi 会话角色已变化（${mem.role ?? "?"}→${turn.role}），重建会话: ${chatKey}`)
        this.dropSession(chatKey)
      }
    } else if (!mem) {
      await this.dropStaleStoredSession(chatKey)
    }
    if (turn.kind === "access") {
      const binding = this.bindGrant(turn.grant)
      const sess = await this.runtime.createSession({ convKey: chatKey, requesterId, kind, role: binding.roleId, binding })
      if (sess) {
        this.sessions.set(key, { id: sess, grantFp: turn.grant.fingerprint })
        this.store?.set(key, sess, kind)
      }
      return sess
    }
    const role: RoleName = turn.kind === "compat" ? turn.role : "guest"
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
    try {
      assertCanStartPi((o.aclDecision ?? ALLOW) as AclDecision)
      if (this.accessPolicy) {
        if (o.kind !== "once") {
          // v1 排队前检查：未授权（策略缺失/损坏、未列名、黑名单、未开 agent 能力）不占并发槽、不启动 Pi（普通游客只走 FAQ）。
          const pre = this.agentGrant(requesterId)
          if (!pre.ok) return this.accessDenied(o, requesterId, pre.reason)
          return await this.gate.run(o.chatKey, async () => {
            // v1 出队后、建会话前复查：策略可能在排队期间变更。
            const grant = this.agentGrant(requesterId)
            if (!grant.ok) return this.accessDenied(o, requesterId, grant.reason)
            return await this.askInner(prompt, o, requesterId, { kind: "access", grant: grant.grant })
          }, o.timeoutSec)
        }
        // 平台内部一次性调用（askOnce）：仅保留零工具内部路径（无角色、不解析授权）。
        return await this.gate.run(o.chatKey, () => this.askInner(prompt, o, requesterId, { kind: "internal" }), o.timeoutSec)
      }
      const role = normalizeRole(o.role)
      return await this.gate.run(o.chatKey, () => this.askInner(prompt, o, requesterId, { kind: "compat", role }), o.timeoutSec)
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

  /** v1 拒绝并丢弃该会话键的旧会话（降权绝不复用旧上下文/工具），不回落、不放宽。 */
  private accessDenied(o: AskOptions, requesterId: string, reason: string): AgentResult {
    log("agent", `v1 访问策略拒绝 Pi 会话（${reason}）: ${requesterId}`)
    if (o.kind !== "once") this.dropSession(o.chatKey)
    return { ...failResult(reason, { backend: this.backend, accepted: false, requesterId }), accepted: false }
  }

  private async askInner(prompt: string, o: AskOptions, requesterId: string, turn: Turn): Promise<AgentResult> {
    if (this.closed) return failResult("closed", { backend: this.backend, accepted: false })
    await this.ensureStarted()
    // 游客优先不启动 Pi 由入口层保证；若游客请求仍到达此处（兜底），按零工具会话处理（binding.tools 为空）。
    const sess = await this.getSession(o.chatKey, requesterId, o.kind ?? "chat", turn)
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
    let meta: Record<string, unknown> = { backend: this.backend, requesterId, convKey: o.chatKey }
    if (turn.kind === "access" && this.accessPolicy) {
      // v1 结果交付前复查：执行期间授权被撤销（策略移除/列名移出/黑名单/agent 能力关闭）→
      // 结果不交付、会话丢弃；授权变化（降权/改权）→ 本轮结果照常交付、会话丢弃待下轮按新授权重建，
      // 绝不让降权复用旧上下文/工具。
      const now = this.agentGrant(requesterId)
      if (!now.ok) {
        log("agent", `v1 访问策略在执行期间撤销授权（${now.reason}），拒绝交付结果并丢弃会话: ${requesterId}`)
        this.dropSession(o.chatKey)
        return { ...failResult(PI_GATE.ACCESS_REVOKED, { backend: this.backend, requesterId, accepted: false }), accepted: false }
      }
      if (now.grant.fingerprint !== turn.grant.fingerprint) {
        log("agent", `v1 授权指纹已变化（${turn.grant.fingerprint.slice(0, 8)}→${now.grant.fingerprint.slice(0, 8)}），会话按新授权重建（本轮结果照常交付）: ${o.chatKey}`)
        this.dropSession(o.chatKey)
      }
      // 沟通政策指纹：入站同伴按 grantFingerprint/roleId 处理近轮历史（策略变化即不串用旧历史）。
      meta = { ...meta, roleId: turn.grant.roleId, grantFingerprint: turn.grant.fingerprint, policyVersion: 1 }
    } else if (turn.kind === "compat") {
      meta = { ...meta, role: turn.role }
    }
    const out = stripThinking(posted.text || "")
    return agentResult({
      text: out,
      sessionId: sess,
      ok: Boolean(out) && !posted.error,
      error: posted.error ?? (out ? "" : "empty_output"),
      accepted: true,
      meta,
    })
  }

  async askOnce(prompt: string, o: { timeoutSec: number } = { timeoutSec: 60 }): Promise<AgentResult> {
    const key = `once:${randomUUID().slice(0, 8)}`
    // 平台内部一次性 LLM 调用（意图/定时/监听解析）：仅保留零工具内部路径，不携带角色、不解析工号授权。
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
