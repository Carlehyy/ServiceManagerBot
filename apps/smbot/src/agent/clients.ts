/**
 * Agent 客户端契约与本进程内的安全/测试实现：
 * - NullAgent：无有效配置时的安全回落（全部返回失败结果，handler 走各自兜底文案）；
 * - FakeAgent：测试替身。产品统一走 ACP（acp/router.ts），助手在用户电脑上由常驻 Daemon 执行；本机、SSH 与 WSL 入口已退役。
 */
import { randomUUID } from "node:crypto"
import { ConcurrencyGate } from "./gate.js"
import { agentResult, failResult, type AgentResult } from "./result.js"
import type { AgentSessionStore } from "./session-store.js"

/** 仅由入站编排提供，不能从消息文本、会话键或任务参数恢复。 */
export interface AgentSource {
  convKey: string
  tier: "internal" | "public"
  stillAllowed: () => boolean
  signal?: AbortSignal
}

export function agentSourceAllowed(source?: AgentSource): boolean {
  try { return !source || source.stillAllowed() === true } catch { return false }
}

export interface AskOnceOptions {
  timeoutSec: number
  requesterId?: string
  source?: AgentSource
}

export interface AskOptions extends AskOnceOptions {
  chatKey: string
  kind?: string
  /** 发送人角色（admin|team|guest；延后执行的定时/监听传创建人角色）。路由只按工号×访问策略裁定，本字段仅作记录。 */
  role?: string
  /** 入口名单未通过时必须为 false，Agent 后端不得启动。 */
  allowed?: boolean
  /** 与 allowed 同时使用的 ACL 判定；非 allow 时不启动 Agent。 */
  aclDecision?: string
}

/** 受保护的一次性路由信息：ACP 绑定（或拒绝原因），供意图分类与 handler 判断故障口径。 */
export interface RouteInfo {
  backend: string
  agentId?: string
  /** backend=acp：已绑定但登记不可用（acp_agent_not_registered / acp_registry_invalid 等）。 */
  error?: string
  /** backend=denied：access_denied（无能力/无名）或 acp_agent_unbound（未绑定）。 */
  reason?: string
}

export interface AgentClient {
  readonly backend: string
  ask(prompt: string, opts: AskOptions): Promise<AgentResult>
  askOnce(prompt: string, opts: AskOnceOptions): Promise<AgentResult>
  /** 固定本回合的当前路由，供编排层在回信及每个分片前复核。 */
  captureRoute?(requesterId: string): () => boolean
  /** 获取当前实际路由，供受保护的一次性分类和 handler 标记 ACP 故障。 */
  routeInfo?(requesterId: string): RouteInfo
  /** 同一来源的场景和话题槽一并重置（仅实现了来源分区的后端）。 */
  dropConversation?(convKey: string): void
  hasSession(key: string): boolean
  sessionAge(key: string): number
  dropSession(key: string): void
  health(): boolean
  close(): void
}

/** 基类：按 `${backend}:${key}` 槽位管理会话（逻辑键对调用方透明）。 */
abstract class SessionedAgent {
  abstract readonly backend: string
  protected mem = new Map<string, string>()

  constructor(protected readonly store: AgentSessionStore | null, protected readonly gate: ConcurrencyGate) {}

  protected slot(key: string): string {
    return `${this.backend}:${key}`
  }

  /** 返回 [会话id, 是否复用]；本后端槽位未命中时尝试裸键（历史遗留键），再不命中则新建。 */
  protected sessionFor(key: string, kind: string): [string, boolean] {
    const slot = this.slot(key)
    let sess = this.mem.get(slot) || this.store?.get(slot) || this.store?.get(key) || ""
    if (sess) {
      this.mem.set(slot, sess)
      this.store?.touch(slot)
      return [sess, true]
    }
    sess = randomUUID()
    this.mem.set(slot, sess)
    this.store?.set(slot, sess, kind)
    return [sess, false]
  }

  hasSession(key: string): boolean {
    const slot = this.slot(key)
    return Boolean(this.mem.get(slot) || this.store?.get(slot))
  }

  sessionAge(key: string): number {
    if (!this.hasSession(key)) return Number.POSITIVE_INFINITY
    return this.store ? this.store.age(this.slot(key)) : 0
  }

  dropSession(key: string): void {
    const slot = this.slot(key)
    this.mem.delete(slot)
    this.store?.drop(slot)
  }

  close(): void {}
}

/** 无有效配置：不抛异常、不造回答，所有 handler 走各自兜底文案。 */
export class NullAgent implements AgentClient {
  readonly backend = "none"
  constructor(readonly reason = "agent_not_configured") {}
  async ask(): Promise<AgentResult> {
    return failResult(this.reason, { backend: this.backend })
  }
  async askOnce(): Promise<AgentResult> {
    return failResult(this.reason, { backend: this.backend })
  }
  hasSession(): boolean {
    return false
  }
  sessionAge(): number {
    return Number.POSITIVE_INFINITY
  }
  dropSession(): void {}
  health(): boolean {
    return false
  }
  close(): void {}
}

/** 测试替身：按 prompt 回调生成答案，记录全部调用（含传到 agent 边界的工号/角色）。 */
export class FakeAgent extends SessionedAgent implements AgentClient {
  readonly backend = "fake"
  readonly calls: Array<{ prompt: string; chatKey: string; kind: string; once: boolean; requesterId?: string; role?: string }> = []

  constructor(private readonly reply: (prompt: string, chatKey: string) => string | Promise<string> = () => "ok", store: AgentSessionStore | null = null) {
    super(store, new ConcurrencyGate(8))
  }

  async ask(prompt: string, o: AskOptions): Promise<AgentResult> {
    const [sess] = this.sessionFor(o.chatKey, o.kind ?? "chat")
    this.calls.push({ prompt, chatKey: o.chatKey, kind: o.kind ?? "chat", once: false, requesterId: o.requesterId, role: o.role })
    const text = await this.reply(prompt, o.chatKey)
    return agentResult({ text, sessionId: sess, ok: Boolean(text), error: text ? "" : "empty_output", meta: { backend: "fake" } })
  }

  async askOnce(prompt: string): Promise<AgentResult> {
    this.calls.push({ prompt, chatKey: "", kind: "once", once: true })
    const text = await this.reply(prompt, "")
    return agentResult({ text, ok: Boolean(text), error: text ? "" : "empty_output" })
  }

  health(): boolean {
    return true
  }
}
