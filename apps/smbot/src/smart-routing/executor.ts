/**
 * 智能路由的助手执行器：每条投递新开连接与新会话，跑完即关。
 *
 * 与数字员工聊天的区别：
 * - 不启用表单 elicitation，助手发起的提问由连接层直接回 cancel，不会有后台任务等人回答；
 * - 不复用聊天租约，自动事件不会带进人工对话的上下文；
 * - 不申请任何文件、终端或外发能力，助手请求授权时由连接层一律拒绝。
 */
import { setTimeout as delay } from "node:timers/promises"
import { AcpError, ACP_ERROR } from "../agent/acp/stdio.js"
import type { AcpRegistry, ManagedAgent } from "../agent/acp/registry.js"
import { hashText, RoutingError } from "./models.js"

// A queue can outlive a registry epoch. Bind the work to the paired execution
// environment, independently of the model chosen on that computer.
export function acpBinding(agent: ManagedAgent) {
  const { host, profile } = agent
  if (!host || !profile) return agent.fingerprint
  return hashText(JSON.stringify(["acp", agent.ownerId, agent.id, host.id, host.ownerId, host.kind, host.os,
    agent.nodeGeneration, profile.hostId, profile.preset, profile.cwd]))
}

export type RoutingStage = "等待电脑空位" | "连接" | "建会话" | "等待正文" | "接收正文" | "等待回执" | "模型回复"

export interface RoutingExecutorInput {
  mark?: (stage: RoutingStage) => void
  agent: ManagedAgent
  fingerprint: string
  prompt: string
  signal: AbortSignal
  beforePrompt?: () => void
}
export interface RoutingExecutor {
  run(input: RoutingExecutorInput): Promise<{ text: string }>
}

type RegistryPort = Pick<AcpRegistry, "catalog" | "open">

export class AcpRoutingExecutor implements RoutingExecutor {
  constructor(private readonly registry: RegistryPort) {}

  async run({ agent, fingerprint, prompt, signal, beforePrompt, mark }: RoutingExecutorInput): Promise<{ text: string }> {
    if (agent.offline || agent.fingerprint !== fingerprint) throw new RoutingError(409, "agent_changed", "助手配置已变化")
    const binding = acpBinding(agent)
    // Leave model selection to the local ACP session. Never write the platform's
    // cached model back to the computer or mutate the shared registry entry.
    const recheck = () => {
      const current = this.registry.catalog().agents.get(agent.id)
      if (!current || current.offline || current.ownerId !== agent.ownerId || acpBinding(current) !== binding) throw new RoutingError(409, "agent_changed", "助手配置已变化")
      signal.throwIfAborted()
      beforePrompt?.()
      return current
    }
    // close() starts shutdown. The stream still counts until the daemon reports exit.
    // Only a synchronous refusal before opening is safe to retry. Never repeat a prompt.
    const waits = [100, 200, 400, 800, 1000, 1000, 1000]
    let attempt = 0
    let target = agent
    let connection: ReturnType<RegistryPort["open"]>
    while (true) {
      signal.throwIfAborted()
      try {
        connection = this.registry.open({ ...target, profile: { ...target.profile, model: undefined } })
        break
      } catch (error) {
        if (!(error instanceof AcpError) || error.code !== ACP_ERROR.HOST_BUSY || error.accepted) throw error
        const ms = waits[attempt++]
        if (!ms) {
          mark?.("等待电脑空位")
          throw new RoutingError(503, "agent_busy", "助手当前正忙")
        }
        await delay(ms, undefined, { signal })
        target = recheck()
      }
    }
    if (!connection) throw new RoutingError(503, "agent_unavailable", "助手启动失败")
    try {
      if (attempt > 0) mark?.("等待电脑空位")
      await connection.initialize(signal)
      mark?.("连接")
      const sessionId = await connection.newSession(signal)
      mark?.("建会话")
      // 送 prompt 之前再复核一次：等待期间助手被停用、改配或换电脑，都不再发送。
      recheck()
      let started = false
      const result = await connection.prompt(sessionId, prompt, signal, {
        onText(text) {
          if (started || !text.trim()) return
          started = true
          mark?.("等待正文")
        },
      })
      mark?.(started ? "接收正文" : "等待回执")
      if (signal.aborted || result.stopReason === "cancelled") throw new RoutingError(499, "stopped", "本次执行已停止")
      if (!["end_turn", "max_tokens"].includes(result.stopReason) || !result.text.trim()) {
        throw new RoutingError(502, "empty_result", "助手没有返回结果")
      }
      return { text: result.text }
    } finally {
      connection.close()
    }
  }
}
