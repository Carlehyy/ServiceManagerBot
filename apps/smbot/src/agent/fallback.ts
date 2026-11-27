/** SDK 优先，仅在「请求未被受理」时降级到 -p（对拍 FallbackAgent）。一旦 accepted 绝不换后端重发。 */
import { log } from "../logger.js"
import { failResult, type AgentResult } from "./result.js"
import type { AgentClient, AskOptions } from "./clients.js"

const NOT_FAULT = new Set(["queue_timeout", "session_busy", "agent_not_ready"])
const IN_FLIGHT = new Set(["stream_lost", "closed"])

export class FallbackAgent implements AgentClient {
  readonly backend = "sdk+print"
  constructor(private readonly primary: AgentClient, private readonly fallback: AgentClient, private readonly enabled = true) {}

  private async retry(primary: () => Promise<AgentResult>, fallback: () => Promise<AgentResult>, key: string, label: string): Promise<AgentResult> {
    let res: AgentResult
    try {
      res = await primary()
    } catch (e) {
      log("agent", `${label} 异常(${String(e)})，按已受理保守处理`)
      return { ...failResult("transport_uncertain", { no_retry_reason: "unknown_exception" }), accepted: true }
    }
    if (res.ok || !this.enabled) return res
    if (res.accepted) {
      log("agent", `SDK 已受理但失败(${res.error})，拒绝降级以免重复执行: ${key}`)
      res.meta = { ...res.meta, degraded: false, no_retry_reason: "already_accepted" }
      return res
    }
    if (NOT_FAULT.has(res.error) || IN_FLIGHT.has(res.error)) return res
    log("agent", `SDK 未受理即失败(${res.error})，降级 -p: ${key}`)
    try {
      const fb = await fallback()
      fb.meta = { ...fb.meta, degraded: true }
      return fb
    } catch (e) {
      return failResult(`transport_error:${(e as Error).name}`)
    }
  }

  ask(prompt: string, o: AskOptions): Promise<AgentResult> {
    return this.retry(() => this.primary.ask(prompt, o), () => this.fallback.ask(prompt, o), o.chatKey, "ask")
  }

  askOnce(prompt: string, o: { timeoutSec: number }): Promise<AgentResult> {
    return this.retry(() => this.primary.askOnce(prompt, o), () => this.fallback.askOnce(prompt, o), "once", "ask_once")
  }

  hasSession(key: string): boolean { return this.primary.hasSession(key) || this.fallback.hasSession(key) }
  sessionAge(key: string): number { return Math.min(this.primary.sessionAge(key), this.fallback.sessionAge(key)) }
  dropSession(key: string): void { this.primary.dropSession(key); this.fallback.dropSession(key) }
  health(): boolean { return this.primary.health() || this.fallback.health() }
  close(): void { try { this.primary.close() } finally { this.fallback.close() } }
}
