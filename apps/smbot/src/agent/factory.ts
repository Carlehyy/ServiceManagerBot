/**
 * Agent 装配：ACP 是唯一后端，工作区（agent/acp/workspace.ts）登记成员归属的 ACP 助手，助手进程由用户电脑上的常驻 Daemon 启动。
 *
 * - 显式绑定即启用：角色在访问策略里绑定（agentId）已登记的 ACP Agent 才能使用 Agent；
 *   无有效配置不启动任何进程（未绑定/无能力一律拒绝，不回落 FAQ 之外的其他后端）。
 * - Pi / HTTP / CodeAgent 等旧后端已清退：agent_backend 的旧取值（auto/pi/sdk/print/http/codeagent）
 *   不能启用任何其他后端，仅 none 与 SMBOT_AGENT_ENABLED=0 作为全局停用开关。
 * - 会话按工号×授权指纹（acl/access-policy.ts）逐会话绑定；黑名单与一人一角色口径不变。
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { AccessPolicy } from "../acl/access-policy.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import { log } from "../logger.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "./acp/registry.js"
import { AcpAgentRouter } from "./acp/router.js"
import { NullAgent, type AgentClient } from "./clients.js"
import { ConcurrencyGate } from "./gate.js"
import type { AgentSessionStore } from "./session-store.js"

export interface AgentFactoryInput {
  baseDir: string
  config: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  store: AgentSessionStore | null
  /** v1 访问策略 accessor（生产装配始终注入；null=策略未配置/损坏=全部拒绝，不启动任何 Agent）。 */
  accessPolicy: () => AccessPolicy | null
  acpRegistry?: AcpRegistry
  now?: () => number
  idleSec?: () => number
}

export function readSecret(baseDir: string, key: string): string {
  const p = path.join(baseDir, CONFIG_DIR_NAME, "secrets.json")
  if (!existsSync(p)) return ""
  try {
    const v = (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>)[key]
    return typeof v === "string" ? v : ""
  } catch {
    return ""
  }
}

export function buildAgent(input: AgentFactoryInput): AgentClient {
  const env = input.env ?? process.env
  const raw = String(env.SMBOT_AGENT_BACKEND || input.config.smbot_agent_backend || input.config.agent_backend || "auto").toLowerCase()
  if (raw === "none" || env.SMBOT_AGENT_ENABLED === "0") return new NullAgent("agent_disabled")
  if (raw !== "auto" && raw !== "acp") {
    log("agent", `agent_backend=${raw} 不再选择任何后端：ACP 是唯一 Agent 后端，由访问策略的角色显式绑定决定（none/SMBOT_AGENT_ENABLED=0 仍可整体停用）`)
  }
  const gate = new ConcurrencyGate(Math.max(1, Number(input.config.agent_global_slots ?? 3) || 3))
  return new AcpAgentRouter({
    registry: input.acpRegistry ?? new AcpRegistry(path.join(input.baseDir, CONFIG_DIR_NAME, ACP_REGISTRY_FILE)),
    accessPolicy: input.accessPolicy,
    gate,
    store: input.store,
    now: input.now,
    idleSec: input.idleSec,
  })
}
