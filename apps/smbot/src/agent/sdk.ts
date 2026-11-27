/**
 * SDK 后端（对拍 agent_client.SdkAgent）：常驻 serve + 单条 SSE + 权限交互。
 * 真实 codeagent_sdk 经 SdkRuntime 注入；缺失或初始化失败由 factory 回落到 PrintAgent。
 * 事件约定：session.completed / permission.asked / question.asked / error / stream_down。
 */
import { randomUUID } from "node:crypto"
import { log } from "../logger.js"
import { agentResult, classifyError, failResult, stripThinking, type AgentResult } from "./result.js"
import { ConcurrencyGate, QueueTimeoutError } from "./gate.js"
import type { AgentClient, AskOptions } from "./clients.js"
import type { AgentSessionStore } from "./session-store.js"
import { conservativeAnswers, judgePermission, permissionSummary, type PermProps } from "./permission.js"

export type SdkEventType = "session.completed" | "permission.asked" | "question.asked" | "error" | "stream_ready" | "stream_down" | "text.delta"

export interface SdkEvent {
  type: SdkEventType
  sessionId?: string
  text?: string
  props?: PermProps & { id?: string; questions?: Array<{ options?: Array<{ label?: string }> }> }
  error?: string
}

export interface SdkRuntime {
  start(): Promise<void>
  close(): void
  health(): boolean
  streamAlive(): boolean
  createSession(kind: string): Promise<string>
  sessionExists(id: string): Promise<boolean>
  prompt(sessionId: string, text: string): Promise<{ accepted: boolean; error?: string; httpStatus?: number }>
  replyPermission(reqId: string, decision: "allow" | "reject"): Promise<void>
  replyQuestion(reqId: string, answers: string[][]): Promise<void>
  onEvent(handler: (ev: SdkEvent) => void): void
}

export interface SdkAgentOptions {
  runtime: SdkRuntime
  store?: AgentSessionStore | null
  gate?: ConcurrencyGate
  permissionMode?: string
}

export class SdkAgent implements AgentClient {
  readonly backend = "sdk"
  private readonly runtime: SdkRuntime
  private readonly store: AgentSessionStore | null
  private readonly gate: ConcurrencyGate
  private sessions = new Map<string, string>()
  private waiters = new Map<string, { ev: { resolve: (s: { text: string; error?: string }) => void }; slot: { text: string; error: string; accepted: boolean } }>()
  private closed = false

  constructor(opts: SdkAgentOptions) {
    this.runtime = opts.runtime
    this.store = opts.store ?? null
    this.gate = opts.gate ?? new ConcurrencyGate(3)
    this.runtime.onEvent((ev) => this.onEvent(ev))
  }

  static async connect(opts: SdkAgentOptions): Promise<SdkAgent> {
    await opts.runtime.start()
    return new SdkAgent(opts)
  }

  private ns(chatKey: string): string {
    return `sdk:${chatKey}`
  }

  private onEvent(ev: SdkEvent): void {
    if (ev.type === "permission.asked" && ev.props?.id) {
      const [decision, reason] = judgePermission(ev.props)
      log("agent", `权限 ${decision} (${reason}): ${permissionSummary(ev.props)}`)
      void this.runtime.replyPermission(String(ev.props.id), decision).catch((e) => log("agent", `自动回复权限失败: ${String(e)}`))
      return
    }
    if (ev.type === "question.asked" && ev.props?.id) {
      const answers = conservativeAnswers(ev.props.questions ?? [])
      if (!answers) { log("agent", "提问无可选项，跳过回复"); return }
      log("agent", `自动回答提问（保守选择）: ${JSON.stringify(answers)}`)
      void this.runtime.replyQuestion(String(ev.props.id), answers).catch((e) => log("agent", `自动回复提问失败: ${String(e)}`))
      return
    }
    const sid = ev.sessionId ?? ""
    const w = this.waiters.get(sid)
    if (!w) return
    if (ev.type === "text.delta" && ev.text) w.slot.text += ev.text
    if (ev.type === "session.completed") {
      if (ev.text) w.slot.text = ev.text
      w.ev.resolve({ text: w.slot.text, error: ev.error })
      this.waiters.delete(sid)
    }
    if (ev.type === "error" || ev.type === "stream_down") {
      w.slot.error = ev.error || (ev.type === "stream_down" ? "stream_lost" : "agent_error")
      w.ev.resolve({ text: w.slot.text, error: w.slot.error })
      this.waiters.delete(sid)
    }
  }

  private async getSession(chatKey: string, kind: string): Promise<string> {
    const key = this.ns(chatKey)
    const mem = this.sessions.get(key)
    if (mem) return mem
    let sess = this.store?.get(key) || ""
    if (!sess && this.store) {
      for (const alt of [chatKey, `print:${chatKey}`]) {
        const cand = this.store.get(alt) || ""
        if (cand && await this.runtime.sessionExists(cand)) {
          this.store.set(key, cand, kind)
          sess = cand
          break
        }
      }
    }
    if (!sess) {
      sess = await this.runtime.createSession(kind)
      if (sess && this.store) this.store.set(key, sess, kind)
    }
    if (sess) this.sessions.set(key, sess)
    return sess
  }

  async ask(prompt: string, o: AskOptions): Promise<AgentResult> {
    try {
      return await this.gate.run(o.chatKey, () => this.askInner(prompt, o), o.timeoutSec)
    } catch (e) {
      if (e instanceof QueueTimeoutError) return failResult("queue_timeout", { backend: this.backend })
      throw e
    }
  }

  private async askInner(prompt: string, o: AskOptions): Promise<AgentResult> {
    if (this.closed) return failResult("closed", { backend: this.backend, accepted: false })
    if (!this.runtime.streamAlive()) return { ...failResult("stream_down", { backend: this.backend }), accepted: false }
    const sess = await this.getSession(o.chatKey, o.kind ?? "chat")
    if (!sess) return { ...failResult("session_create_failed", { backend: this.backend }), accepted: false }
    const slot = { text: "", error: "", accepted: false }
    const done = new Promise<{ text: string; error?: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ text: slot.text, error: "timeout" }), Math.max(1, o.timeoutSec) * 1000)
      this.waiters.set(sess, { ev: { resolve: (v) => { clearTimeout(timer); resolve(v) } }, slot })
    })
    const posted = await this.runtime.prompt(sess, prompt)
    if (!posted.accepted) {
      this.waiters.delete(sess)
      const err = posted.error || (posted.httpStatus === 404 ? "http_404" : "agent_error")
      if (err === "http_404" || classifyError(err) === "http_404") this.dropSession(o.chatKey)
      return { ...failResult(posted.httpStatus === 404 ? "http_404" : err, { backend: this.backend }), accepted: false }
    }
    slot.accepted = true
    const text = await done
    if (text.error === "stream_lost") return { ...failResult("stream_lost", { backend: this.backend }), accepted: true, text: stripThinking(text.text) }
    const out = stripThinking(text.text || "")
    return agentResult({ text: out, sessionId: sess, ok: Boolean(out) && !text.error, error: text.error ?? (out ? "" : "empty_output"), accepted: true, meta: { backend: this.backend } })
  }

  async askOnce(prompt: string, o: { timeoutSec: number } = { timeoutSec: 60 }): Promise<AgentResult> {
    const key = `once:${randomUUID().slice(0, 8)}`
    return this.ask(prompt, { chatKey: key, timeoutSec: o.timeoutSec, kind: "once" })
  }

  hasSession(key: string): boolean {
    return this.sessions.has(this.ns(key)) || Boolean(this.store?.get(this.ns(key)))
  }

  sessionAge(key: string): number {
    return this.store?.age(this.ns(key)) ?? (this.hasSession(key) ? 0 : Number.POSITIVE_INFINITY)
  }

  dropSession(key: string): void {
    this.sessions.delete(this.ns(key))
    this.store?.drop(this.ns(key))
  }

  health(): boolean {
    return !this.closed && this.runtime.health()
  }

  close(): void {
    this.closed = true
    this.runtime.close()
  }
}

/** 测试替身：内存事件循环，可按脚本推送权限/完成事件。 */
export class FakeSdkRuntime implements SdkRuntime {
  alive = true
  healthy = true
  sessions = new Set<string>()
  prompts: Array<{ sessionId: string; text: string }> = []
  perms: Array<{ id: string; decision: string }> = []
  questions: Array<{ id: string; answers: string[][] }> = []
  private handler: ((ev: SdkEvent) => void) | null = null
  /** 自定义 prompt 钩子：默认立刻 completed。 */
  autoComplete: (sessionId: string, text: string) => SdkEvent[] = (sid, text) => [{ type: "session.completed", sessionId: sid, text: `SDK:${text}` }]

  async start(): Promise<void> { this.alive = true }
  close(): void { this.alive = false }
  health(): boolean { return this.healthy }
  streamAlive(): boolean { return this.alive }
  async createSession(): Promise<string> { const id = `sess_${randomUUID().slice(0, 8)}`; this.sessions.add(id); return id }
  async sessionExists(id: string): Promise<boolean> { return this.sessions.has(id) }
  onEvent(handler: (ev: SdkEvent) => void): void { this.handler = handler }
  emit(ev: SdkEvent): void { this.handler?.(ev) }
  async prompt(sessionId: string, text: string) {
    if (!this.alive) return { accepted: false, error: "stream_down" }
    this.prompts.push({ sessionId, text })
    const events = this.autoComplete(sessionId, text)
    queueMicrotask(() => { for (const ev of events) this.emit(ev) })
    return { accepted: true }
  }
  async replyPermission(reqId: string, decision: "allow" | "reject") { this.perms.push({ id: reqId, decision }) }
  async replyQuestion(reqId: string, answers: string[][]) { this.questions.push({ id: reqId, answers }) }
}
