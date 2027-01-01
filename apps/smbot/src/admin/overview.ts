import { displayAssistantName } from "../branding.js"
import type { FastifyInstance } from "fastify"
import { ACCESS_POLICY_KEY, type AccessPolicy } from "../acl/access-policy.js"
import { dataMode, type DataMode } from "../paths.js"
import type { AdminDeps } from "./routes.js"

export interface OverviewRuntime {
  gateway?: () => { enabled: boolean; connected: boolean; authenticated: boolean }
  agent?: () => { backend: string; reason?: string }
}

export type OverviewArea = "gateway" | "agent" | "accessPolicy" | "assistants"
export type PendingKind = "service" | "ops"
export type PendingSeverity = "high" | "medium" | "low"

export interface OverviewPendingItem {
  code: string
  kind: PendingKind
  severity: PendingSeverity
  area: OverviewArea
  count?: number
  reason?: string
}

export interface OverviewResponse {
  ok: true
  bot: { displayName: string }
  meta: { dataMode: DataMode; generatedAt: string; partial: boolean }
  health: {
    overall: "ok" | "attention" | "todo" | "unknown"
    gateway: { state: "disabled" | "connected" | "unauthenticated" | "disconnected" | "unknown" }
    agent: { state: "ok" | "unavailable" | "unknown"; backend?: string; reason?: string }
    accessPolicy: { state: "ok" | "missing" | "invalid" | "error" }
    assistants: {
      state: "ready" | "missing" | "invalid" | "unknown"
      registered: number | null
      boundRoles: number | null
      unavailableBindings: number | null
    }
  }
  pending: OverviewPendingItem[]
  /** 只暴露稳定模块名，不把文件路径或内部异常文本交给页面。 */
  errors: OverviewArea[]
}

/** 只读聚合当前值守需要的事实，不启动助手进程或做网络探测。 */
export function buildOverviewSnapshot(deps: AdminDeps): OverviewResponse {
  const mode = deps.dataMode ?? dataMode(deps.env ?? process.env)
  const runtime = deps.overviewRuntime
  const pending: OverviewPendingItem[] = []
  const errors: OverviewArea[] = []
  const health: OverviewResponse["health"] = {
    overall: "unknown",
    gateway: { state: "unknown" },
    agent: { state: "unknown" },
    accessPolicy: { state: "error" },
    assistants: { state: "unknown", registered: null, boundRoles: null, unavailableBindings: null },
  }

  if (!runtime?.gateway) {
    errors.push("gateway")
  } else {
    try {
      const gateway = runtime.gateway()
      if (!gateway.enabled) health.gateway = { state: "disabled" }
      else if (!gateway.connected) {
        // authenticated 可能残留旧值，优先看连接状态。
        health.gateway = { state: "disconnected" }
        pending.push({ code: "gateway_disconnected", kind: "service", severity: "high", area: "gateway" })
      } else if (!gateway.authenticated) {
        health.gateway = { state: "unauthenticated" }
        pending.push({ code: "gateway_unauthenticated", kind: "service", severity: "high", area: "gateway" })
      } else health.gateway = { state: "connected" }
    } catch {
      errors.push("gateway")
    }
  }

  if (!runtime?.agent) {
    errors.push("agent")
  } else {
    try {
      const agent = runtime.agent()
      if (agent.backend === "none") {
        const reason = agent.reason || "agent_disabled"
        health.agent = { state: "unavailable", backend: agent.backend, reason }
        pending.push({ code: "agent_unavailable", kind: "service", severity: "high", area: "agent", reason })
      } else if (agent.backend === "acp") {
        health.agent = { state: "ok", backend: agent.backend }
      } else {
        errors.push("agent")
      }
    } catch {
      errors.push("agent")
    }
  }

  let policy: AccessPolicy | null = null
  try {
    deps.loader.checkReload()
    const config = deps.loader.readFileConfig()
    policy = deps.accessPolicy ? deps.accessPolicy() : deps.loader.accessPolicy()
    if (policy) health.accessPolicy = { state: "ok" }
    else {
      const state = Object.hasOwn(config, ACCESS_POLICY_KEY) ? "invalid" : "missing"
      health.accessPolicy = { state }
      pending.push({ code: `access_policy_${state}`, kind: "service", severity: "high", area: "accessPolicy" })
    }
  } catch {
    errors.push("accessPolicy")
  }

  try {
    const { agents, agentRegistryStatus: state } = deps.loader.acpRegistry.publicSnapshot()
    const registeredIds = new Set(agents.map(({ id }) => id))
    const boundIds = policy && Object.values(policy.roles).flatMap(({ agentId }) => agentId ? [agentId] : [])
    const boundRoles = boundIds?.length ?? null
    const unavailableBindings = boundIds?.filter((id) => !registeredIds.has(id)).length ?? null
    health.assistants = { state, registered: state === "ready" ? agents.length : null, boundRoles, unavailableBindings }

    if (state !== "ready") {
      const activeBindings = (boundRoles ?? 0) > 0
      pending.push({
        code: `acp_registry_${state}`, area: "assistants", kind: activeBindings ? "service" : "ops",
        severity: activeBindings ? "high" : "low",
      })
    } else if (unavailableBindings) {
      pending.push({
        code: "acp_agent_not_registered", kind: "service", severity: "high", area: "assistants", count: unavailableBindings,
      })
    } else if (boundRoles === 0 && health.agent.state === "ok") {
      pending.push({ code: "acp_agent_unbound", kind: "ops", severity: "low", area: "assistants" })
    }
  } catch {
    errors.push("assistants")
  }

  if (pending.some(({ kind }) => kind === "service")) health.overall = "attention"
  else if (errors.length > 0) health.overall = "unknown"
  else health.overall = pending.length > 0 ? "todo" : "ok"

  return {
    ok: true,
    bot: { displayName: displayAssistantName(deps.loader.get("bot_display_name", "")) },
    meta: { dataMode: mode, generatedAt: new Date().toISOString(), partial: errors.length > 0 },
    health,
    pending,
    errors,
  }
}

export async function registerOverviewRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  app.get("/api/admin/overview", async () => buildOverviewSnapshot(deps))
}
