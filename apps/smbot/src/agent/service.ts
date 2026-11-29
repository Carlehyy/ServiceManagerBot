/** 统一 agent 出口（对拍 agent_io.ask_agent_result / ask_agent）：异常不外冒，转失败结果。 */
import type { AgentClient } from "./clients.js"
import { failResult, type AgentResult } from "./result.js"
import { getTrajectory } from "../features/trajectory.js"
import { log } from "../logger.js"

export class AgentService {
  constructor(public agent: AgentClient, private readonly defaultTimeoutSec = 600) {}

  async askResult(prompt: string, key: string, opts: { timeoutSec?: number; kind?: string; requesterId?: string; role?: string } = {}): Promise<AgentResult> {
    // 轨迹旁路：本回合内的 agent 调用记会话键/后端/耗时/错误（拿不到轨迹上下文时全为空操作）
    const traj = getTrajectory()
    const started = Date.now()
    traj?.noteAgentStart({ key, kind: opts.kind ?? "chat" })
    try {
      const res = await this.agent.ask(prompt, { chatKey: key, timeoutSec: opts.timeoutSec ?? this.defaultTimeoutSec, kind: opts.kind ?? "chat", requesterId: opts.requesterId, role: opts.role })
      if (!res.ok && res.error) log("agent", `失败(${res.error}): chat=${key}`)
      traj?.noteAgentResult({
        backend: this.agent.backend,
        sessionId: res.sessionId,
        accepted: res.accepted,
        error: res.error || undefined,
        durationMs: Date.now() - started,
        usage: res.meta?.usage as Record<string, unknown> | undefined,
      })
      return res
    } catch (e) {
      log("agent", `调用异常(${(e as Error)?.name}: ${String(e)}): chat=${key}`)
      const err = (e as Error)?.name || "Error"
      traj?.noteAgentResult({ backend: this.agent.backend, accepted: false, error: err, durationMs: Date.now() - started })
      return failResult(err)
    }
  }

  /** 只要文本：失败返回空串，handler 走自己的兜底文案。 */
  async ask(prompt: string, key: string, opts: { timeoutSec?: number; kind?: string; requesterId?: string; role?: string } = {}): Promise<string> {
    const r = await this.askResult(prompt, key, opts)
    return r.ok ? r.text : ""
  }

  async askOnce(prompt: string, timeoutSec = 120): Promise<string> {
    const traj = getTrajectory()
    const started = Date.now()
    traj?.noteAgentStart({ key: "once", kind: "router" })
    try {
      const r = await this.agent.askOnce(prompt, { timeoutSec })
      traj?.noteAgentResult({
        backend: this.agent.backend,
        sessionId: r.sessionId,
        accepted: r.accepted,
        error: r.error || undefined,
        durationMs: Date.now() - started,
        usage: r.meta?.usage as Record<string, unknown> | undefined,
      })
      return r.ok ? r.text : ""
    } catch (e) {
      traj?.noteAgentResult({ backend: this.agent.backend, accepted: false, error: (e as Error)?.name || "Error", durationMs: Date.now() - started })
      return ""
    }
  }
}
