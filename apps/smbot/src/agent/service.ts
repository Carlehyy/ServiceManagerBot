/** 统一 agent 出口（对拍 agent_io.ask_agent_result / ask_agent）：异常不外冒，转失败结果。 */
import type { AgentClient, AskOnceOptions, AskOptions } from "./clients.js"
import { failResult, type AgentResult } from "./result.js"
import { getTrajectory } from "../features/trajectory.js"
import { log } from "../logger.js"

type ServiceAskOptions = Omit<AskOptions, "chatKey" | "timeoutSec"> & { timeoutSec?: number }

export class AgentService {
  constructor(public agent: AgentClient, private readonly defaultTimeoutSec = 600) {}

  askResult(prompt: string, key: string, opts: ServiceAskOptions = {}): Promise<AgentResult> {
    const kind = opts.kind ?? "chat"
    return this.invoke(key, kind, () => this.agent.ask(prompt, { ...opts, chatKey: key, timeoutSec: opts.timeoutSec ?? this.defaultTimeoutSec, kind }))
  }

  /** 只要文本：失败返回空串，handler 走自己的兜底文案。 */
  async ask(prompt: string, key: string, opts: ServiceAskOptions = {}): Promise<string> {
    const r = await this.askResult(prompt, key, opts)
    return r.ok ? r.text : ""
  }

  askOnceResult(prompt: string, opts: AskOnceOptions): Promise<AgentResult> {
    return this.invoke("once", "router", () => this.agent.askOnce(prompt, opts))
  }

  async askOnce(prompt: string, timeoutSec = 120): Promise<string> {
    const r = await this.askOnceResult(prompt, { timeoutSec })
    return r.ok ? r.text : ""
  }

  private async invoke(key: string, kind: string, call: () => Promise<AgentResult>): Promise<AgentResult> {
    const traj = getTrajectory()
    const started = Date.now()
    traj?.noteAgentStart({ key, kind })
    let res: AgentResult
    try {
      res = await call()
    } catch (error) {
      res = failResult(error instanceof Error ? error.name : "agent_error")
    }
    if (!res.ok && res.error) log("agent", `失败(${res.error}): chat=${key}`)
    traj?.noteAgentResult({
      backend: typeof res.meta.backend === "string" ? res.meta.backend : this.agent.backend,
      agentId: typeof res.meta.agentId === "string" ? res.meta.agentId : undefined,
      sessionId: res.sessionId,
      accepted: res.accepted,
      error: res.error || undefined,
      durationMs: Date.now() - started,
      usage: res.meta.usage as Record<string, unknown> | undefined,
    })
    return res
  }
}
