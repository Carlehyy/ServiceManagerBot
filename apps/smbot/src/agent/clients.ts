/**
 * 可插拔 Agent 后端（对拍 eabot/agent_client.py 的 AgentClient 协议）：
 * - PrintAgent：codeagent CLI `-p` 模式（首次 --session-id 建、之后 --sessions 续）
 * - HttpAgent：OpenAI 兼容 /chat/completions（可选，密钥只在运行时从 env/secrets 读）
 * - NullAgent：未配置任何后端时安全回落（全部返回失败结果，handler 走兜底文案）
 */
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { ConcurrencyGate, QueueTimeoutError } from "./gate.js"
import { agentResult, classifyError, extractFinalReply, failResult, stripThinking, type AgentResult } from "./result.js"
import type { AgentSessionStore } from "./session-store.js"
import type { CommandRunner } from "./runner.js"
import { log } from "../logger.js"

export interface AskOptions {
  chatKey: string
  timeoutSec: number
  kind?: string
  /** 工号；缺省时由 Pi 后端从会话键解析。 */
  requesterId?: string
  /**
   * 发送人角色（admin|team|guest；延后执行的定时/监听传创建人角色）。
   * 本轮仅把角色+工号传到 agent 边界，Pi 侧按角色绑定策略/工作区由后续任务消费；
   * 未传时下游必须按最保守策略处理（fail-closed），不得默认放行。
   */
  role?: string
  /** 入口名单未通过时必须为 false，Pi 后端不得 start。 */
  allowed?: boolean
  /** 与 allowed 同时使用的 ACL 判定；非 allow 时不拉起 Pi。 */
  aclDecision?: string
}

export interface AgentClient {
  readonly backend: string
  ask(prompt: string, opts: AskOptions): Promise<AgentResult>
  askOnce(prompt: string, opts: { timeoutSec: number }): Promise<AgentResult>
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

  /** 返回 [会话id, 是否复用]；依次尝试本后端槽位 / 裸键 / 其他后端槽位（换传输不换会话）。 */
  protected sessionFor(key: string, kind: string): [string, boolean] {
    const slot = this.slot(key)
    let sess = this.mem.get(slot) || this.store?.get(slot) || ""
    if (!sess && this.store) {
      for (const alt of [key, `sdk:${key}`, `print:${key}`]) {
        const cand = this.store.get(alt)
        if (cand) {
          this.store.set(slot, cand, kind)
          sess = cand
          break
        }
      }
    }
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

export class PrintAgent extends SessionedAgent implements AgentClient {
  readonly backend = "print"

  constructor(
    private readonly opts: { codeagent: string; runner: CommandRunner; cwd?: string; env?: NodeJS.ProcessEnv },
    store: AgentSessionStore | null,
    gate = new ConcurrencyGate(3),
  ) {
    super(store, gate)
  }

  private run(args: string[], timeoutSec: number): Promise<string> {
    return this.opts.runner([this.opts.codeagent, ...args], { timeoutSec, cwd: this.opts.cwd, env: this.opts.env })
  }

  async ask(prompt: string, o: AskOptions): Promise<AgentResult> {
    const started = Date.now()
    const state = { sess: "", reused: false }
    let out: string
    try {
      out = await this.gate.run(o.chatKey, async () => {
        ;[state.sess, state.reused] = this.sessionFor(o.chatKey, o.kind ?? "chat")
        return this.run(["-p", state.reused ? "--sessions" : "--session-id", state.sess, prompt], o.timeoutSec)
      }, o.timeoutSec)
    } catch (e) {
      if (e instanceof QueueTimeoutError) return failResult("queue_timeout", { backend: this.backend, detail: e.message })
      throw e
    }
    const text = stripThinking(extractFinalReply(out))
    if (state.reused && !text) {
      // 空输出无法区分「会话失效」与「超时」：只重建会话、不重发 prompt（防重复副作用）
      log("agent", `-p 会话可能失效，已丢弃会话（不重发）: ${o.chatKey}`)
      this.dropSession(o.chatKey)
    }
    return agentResult({
      text, sessionId: state.sess, ok: Boolean(text), error: text ? "" : "empty_output",
      meta: { backend: this.backend, elapsed_ms: Date.now() - started, resumed: state.reused },
    })
  }

  async askOnce(prompt: string, o: { timeoutSec: number }): Promise<AgentResult> {
    try {
      const out = await this.gate.run(`once:${randomUUID().slice(0, 8)}`,
        () => this.run(["-p", "--no-session-persistence", prompt], o.timeoutSec), o.timeoutSec)
      const text = stripThinking(extractFinalReply(out))
      return agentResult({ text, ok: Boolean(text), error: text ? "" : "empty_output", meta: { backend: this.backend } })
    } catch (e) {
      if (e instanceof QueueTimeoutError) return failResult("queue_timeout", { backend: this.backend })
      throw e
    }
  }

  health(): boolean {
    return Boolean(this.opts.codeagent) && existsSync(this.opts.codeagent)
  }
}

type ChatMessage = { role: "system" | "user" | "assistant"; content: string }
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>

export class HttpAgent extends SessionedAgent implements AgentClient {
  readonly backend = "http"
  private history = new Map<string, ChatMessage[]>()

  constructor(
    private readonly opts: { baseUrl: string; model: string; apiKey: string; fetch?: FetchLike; maxHistory?: number; system?: string },
    store: AgentSessionStore | null,
    gate = new ConcurrencyGate(3),
  ) {
    super(store, gate)
  }

  private async complete(messages: ChatMessage[], timeoutSec: number): Promise<{ text: string; error: string }> {
    const doFetch = this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutSec * 1000)
    try {
      const res = await doFetch(`${this.opts.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
        body: JSON.stringify({ model: this.opts.model, messages }),
        signal: ctrl.signal,
      })
      if (!res.ok) return { text: "", error: classifyError(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`) }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      return { text: stripThinking(String(data.choices?.[0]?.message?.content ?? "")), error: "" }
    } catch (e) {
      return { text: "", error: classifyError(String((e as Error)?.name === "AbortError" ? "timeout" : e)) }
    } finally {
      clearTimeout(timer)
    }
  }

  private base(): ChatMessage[] {
    return this.opts.system ? [{ role: "system", content: this.opts.system }] : []
  }

  async ask(prompt: string, o: AskOptions): Promise<AgentResult> {
    try {
      return await this.gate.run(o.chatKey, async () => {
        const [sess, reused] = this.sessionFor(o.chatKey, o.kind ?? "chat")
        const hist = this.history.get(sess) ?? this.base()
        const msgs: ChatMessage[] = [...hist, { role: "user", content: prompt }]
        const { text, error } = await this.complete(msgs, o.timeoutSec)
        if (text) {
          const max = this.opts.maxHistory ?? 20
          const next = [...msgs, { role: "assistant" as const, content: text }]
          this.history.set(sess, next.length > max ? [...this.base(), ...next.slice(-max)] : next)
        }
        return agentResult({ text, sessionId: sess, ok: Boolean(text), error: text ? "" : error || "empty_output",
          accepted: true, meta: { backend: this.backend, resumed: reused } })
      }, o.timeoutSec)
    } catch (e) {
      if (e instanceof QueueTimeoutError) return failResult("queue_timeout", { backend: this.backend })
      throw e
    }
  }

  async askOnce(prompt: string, o: { timeoutSec: number }): Promise<AgentResult> {
    const { text, error } = await this.complete([...this.base(), { role: "user", content: prompt }], o.timeoutSec)
    return agentResult({ text, ok: Boolean(text), error: text ? "" : error || "empty_output", meta: { backend: this.backend } })
  }

  override dropSession(key: string): void {
    const sess = this.mem.get(this.slot(key)) || this.store?.get(this.slot(key))
    if (sess) this.history.delete(sess)
    super.dropSession(key)
  }

  health(): boolean {
    return Boolean(this.opts.baseUrl && this.opts.apiKey && this.opts.model)
  }
}

/** 未配置后端：不抛异常、不造回答，所有 handler 走各自兜底文案。 */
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
