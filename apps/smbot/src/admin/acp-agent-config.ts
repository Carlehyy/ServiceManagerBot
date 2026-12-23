/**
 * 查看某个 Agent 运行时在目标电脑上的用户级 MCP 与 Skill 配置。
 *
 * 只按登记的 hostId 选择电脑，且必须是操作人自己名下的（管理员可全部）；
 * 请求只能指定预设，不能指定路径——候选文件由 Daemon 按预设自己决定，
 * 因此这个接口不会变成「读取目标机任意文件」的通道。配置内容与凭据都不进审计。
 */
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { ACP_AGENT_CONFIG_ERROR, AcpAgentConfigError, agentConfigError, createAcpAgentConfig } from "../agent/acp/agent-config.js"
import { supportsLocalConfig } from "../agent/acp/presets.js"
import { acpPreset } from "../agent/acp/launch.js"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { recordAdminAudit } from "./audit.js"
import { acpAccess, canAccess, type AcpOperator } from "./acp-access.js"
import type { AdminDeps } from "./routes.js"

/** 全局最多同时处理的读取请求数：每台电脑的 RPC 会占用 Daemon 的一条连接，总量必须有界。 */
const MAX_INFLIGHT = 4
/** 每台电脑每分钟的请求上限。 */
const RATE_WINDOW_MS = 60_000
const RATE_MAX = 60

/** 不区分“未登记”和“无权访问”，避免借接口探测他人电脑；与 acp-environments.ts 同一句文案。 */
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const CHANGED = "主机或助手登记已变化，请刷新后重新查看"
const WORKSPACE_INVALID = "主机登记无效或仍是旧版本，请先运行助手工作区迁移"
const DISABLED = "当前实例未启用主机配置查看"
const BUSY_HOST = "这台电脑正在读取配置，请稍后重试"
const BUSY_GLOBAL = "正在读取配置的请求过多，请稍后再试"
const TOO_FREQUENT = "查看配置过于频繁，请稍后再试"

const configBody = z.object({
  revision: z.string().min(1),
  hostId: z.string().regex(ACP_AGENT_ID),
  preset: z.string().regex(ACP_AGENT_ID),
}).strict()

export function registerAcpAgentConfigRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const workspace = deps.loader.acpRegistry.workspace
  const service = deps.acpAgentConfig ?? (deps.acpDaemon ? createAcpAgentConfig(deps.acpDaemon) : null)
  /** 同一台电脑同一时刻只允许一个在途读取请求：Hub 对同一节点也只承载一个 RPC。 */
  const busy = new Set<string>()
  /** 每台电脑一个一分钟窗口；键只来自工作区里已登记的电脑，规模有界。 */
  const windows = new Map<string, { at: number; count: number }>()

  const tooFrequent = (hostId: string, now: number): boolean => {
    const entry = windows.get(hostId)
    if (entry === undefined || now - entry.at >= RATE_WINDOW_MS) {
      windows.set(hostId, { at: now, count: 1 })
      return false
    }
    entry.count += 1
    return entry.count > RATE_MAX
  }

  app.post("/api/admin/acp/environments/config", { bodyLimit: 2048 }, async (req, reply) => {
    let operator: AcpOperator | null = null
    let scope = ""
    const audit = (status: number) => {
      if (operator === null) return
      // 只记主机、预设与结果：配置内容与凭据一律不进审计。
      recordAdminAudit({
        baseDir: deps.baseDir, operator: operator.label, category: "本机执行",
        action: "acp-agent-config-read", target: "ACP", scope: `${scope} ${status}`.trim(), allowed: status === 200,
      })
    }
    const reject = (status: number, error: string, code?: string) => {
      audit(status)
      return reply.code(status).send({ ok: false, error, ...(code ? { code } : {}) })
    }

    const access = acpAccess(req)
    if (!access.ok) return reject(access.status, access.error)
    operator = access.operator
    if (!service) return reject(503, DISABLED)
    const body = configBody.safeParse(req.body)
    if (!body.success) return reject(400, "请选择已登记的电脑和有效的 Agent 预设")
    const { hostId, revision } = body.data
    const preset = acpPreset(body.data.preset)
    if (preset === null) return reject(400, "所选 Agent 预设无效")

    const current = workspace.read()
    if (current.status === "invalid") return reject(400, WORKSPACE_INVALID)
    if (current.revision !== revision) return reject(409, CHANGED)
    const host = current.hosts.find((item) => item.id === hostId)
    if (!host || !canAccess(operator, host.ownerId)) return reject(400, NO_HOST)
    if (!supportsLocalConfig(preset.id)) return reject(400, "该助手暂不支持查看本机配置")
    scope = `daemon/${host.id} ${preset.id}`
    if (tooFrequent(host.id, Date.now())) return reject(429, TOO_FREQUENT)
    if (busy.has(host.id)) return reject(429, BUSY_HOST)
    if (busy.size >= MAX_INFLIGHT) return reject(429, BUSY_GLOBAL)

    busy.add(host.id)
    try {
      const config = await service.read(host.id, preset.id)
      audit(200)
      return { ok: true, config }
    } catch (error) {
      // 服务层已把 Daemon 的失败换成固定码；未知异常也按读取失败处理，不透出原始信息。
      const failure = error instanceof AcpAgentConfigError ? error : agentConfigError(ACP_AGENT_CONFIG_ERROR.FAILED)
      // 429 沿用现有接口的写法：只回中文提示，不带机器码。
      return reject(failure.status, failure.message, failure.status === 429 ? undefined : failure.code)
    } finally {
      busy.delete(host.id)
    }
  })
}
