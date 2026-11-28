/** 统一 agent 出口（对拍 agent_io.ask_agent_result / ask_agent）：异常不外冒，转失败结果。 */
import type { AgentClient } from "./clients.js"
import { failResult, type AgentResult } from "./result.js"
import { log } from "../logger.js"

export class AgentService {
  constructor(public agent: AgentClient, private readonly defaultTimeoutSec = 600) {}

  async askResult(prompt: string, key: string, opts: { timeoutSec?: number; kind?: string; requesterId?: string; role?: string } = {}): Promise<AgentResult> {
    try {
      const res = await this.agent.ask(prompt, { chatKey: key, timeoutSec: opts.timeoutSec ?? this.defaultTimeoutSec, kind: opts.kind ?? "chat", requesterId: opts.requesterId, role: opts.role })
      if (!res.ok && res.error) log("agent", `失败(${res.error}): chat=${key}`)
      return res
    } catch (e) {
      log("agent", `调用异常(${(e as Error)?.name}: ${String(e)}): chat=${key}`)
      return failResult((e as Error)?.name || "Error")
    }
  }

  /** 只要文本：失败返回空串，handler 走自己的兜底文案。 */
  async ask(prompt: string, key: string, opts: { timeoutSec?: number; kind?: string; requesterId?: string; role?: string } = {}): Promise<string> {
    const r = await this.askResult(prompt, key, opts)
    return r.ok ? r.text : ""
  }

  async askOnce(prompt: string, timeoutSec = 120): Promise<string> {
    try {
      const r = await this.agent.askOnce(prompt, { timeoutSec })
      return r.ok ? r.text : ""
    } catch {
      return ""
    }
  }
}
