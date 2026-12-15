import { mkdirSync } from "node:fs"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { ACCESS_POLICY_KEY, readAccessPolicy } from "../acl/access-policy.js"
import { acpPresets } from "../agent/acp/launch.js"
import { AcpConnection, AcpError, ACP_ERROR } from "../agent/acp/stdio.js"
import { ACP_AGENT_ID, parseWorkspace, WORKSPACE_MAX_BYTES } from "../agent/acp/workspace.js"
import { atomicWriteJson } from "../config/loader.js"
import { recordAdminAudit } from "./audit.js"
import type { AdminDeps } from "./routes.js"

const CHANGED = "助手或主机配置已更新，请核对最新配置后重试"

function testError(error: unknown, transport?: "ssh" | "wsl"): string {
  if (error instanceof AcpError) {
    switch (error.code) {
      case ACP_ERROR.MODEL_UNAVAILABLE: return "助手未提供指定模型，请清空模型 ID 后测试可选模型"
      case ACP_ERROR.AUTH_REQUIRED: return "请在助手所在的机器上先登录 Agent"
      case ACP_ERROR.TIMEOUT: return "等待 ACP 应答超时，请检查连接和适配器状态"
      case ACP_ERROR.PROTOCOL_ERROR: return "收到无效的 ACP 应答，请检查适配器版本和启动输出"
      case ACP_ERROR.AGENT_ERROR: return "Agent 拒绝了请求，请检查工作目录、模型与登录状态"
    }
  }
  if (transport === "ssh") return "SSH 助手启动失败，请检查已知主机、非交互登录与远端适配器"
  if (transport === "wsl") return "WSL 助手启动失败，请检查发行版与 Linux 内的适配器"
  return "本机助手启动失败，请检查适配器和工作目录"
}

/** 只管理预设，不提供读取或改写机主启动参数的途径。 */
export function registerAcpRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const registry = deps.loader.acpRegistry
  const workspace = registry.workspace
  const tests = new Set<string>()
  const audit = (req: FastifyRequest, action: string, allowed: boolean, scope: string) => recordAdminAudit({
    baseDir: deps.baseDir, operator: req.authUser?.username ?? "bearer-token", category: "名单与策略",
    action, target: "ACP", scope, allowed,
  })

  app.get("/api/admin/acp/workspace", async () => {
    const { status, revision, hosts, profiles, offlineAgentIds } = workspace.read()
    return { ok: true, status, revision, hosts, profiles, offlineAgentIds, defaultCwd: workspace.defaultCwd, presets: acpPresets(), ...registry.publicSnapshot() }
  })

  app.put("/api/admin/acp/workspace", { bodyLimit: WORKSPACE_MAX_BYTES }, async (req, reply) => {
    const reject = (status: number, error: string) => {
      audit(req, "acp-workspace-update", false, `保存失败 ${status}`)
      return reply.code(status).send({ ok: false, error })
    }
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body.revision !== "string" || Object.keys(body).some(k => !["revision", "hosts", "profiles", "offlineAgentIds"].includes(k))) {
      return reject(400, "请提交完整的助手和主机配置及版本号")
    }
    const current = workspace.read()
    const local = registry.read()
    if (current.status === "invalid" || local.status === "invalid") return reject(400, "登记文件损坏，未覆盖配置。请先修复登记文件")
    if (current.revision !== body.revision) return reject(409, CHANGED)
    let next
    try {
      // 旧请求不携带下线清单：沿用已保存的下线状态，防止旧客户端把助手误上线；携带时按提交内容校验。
      next = parseWorkspace({
        version: 1, hosts: body.hosts, profiles: body.profiles,
        offlineAgentIds: Object.hasOwn(body, "offlineAgentIds") ? body.offlineAgentIds : current.offlineAgentIds,
      })
    } catch (error) {
      return reject(400, error instanceof Error ? error.message : "助手配置无效")
    }
    const ids = new Set(next.profiles.map(p => p.id))
    if (next.profiles.some(p => local.agents.has(p.id))) return reject(400, "助手 ID 与机主登记重复，请换一个 ID")
    // 机主暂时撤下私有登记时允许保留原下线状态，避免阻塞其他保存或恢复登记时意外上线。
    // 已删除的托管助手不保留。全新下线条目仍须存在于本次登记中。
    const previousManaged = new Set(current.profiles.map(p => p.id))
    const previousPrivate = new Set(current.offlineAgentIds.filter(id => !previousManaged.has(id)))
    const knownOffline = (id: string) => ids.has(id) || local.agents.has(id) || previousPrivate.has(id)
    if (Object.hasOwn(body, "offlineAgentIds")) {
      const unknown = next.offlineAgentIds?.find(id => !knownOffline(id))
      if (unknown) return reject(400, `下线助手 ${unknown} 尚未登记，请刷新助手清单后重试`)
    }
    const offlineAgentIds = (next.offlineAgentIds ?? []).filter(knownOffline)
    try {
      // 只认已落盘的角色绑定。丢失的机主登记也不能被同名预设静默接管。
      const config = deps.loader.readFileConfig(true)
      const policy = readAccessPolicy(config)
      if (!policy && Object.hasOwn(config, ACCESS_POLICY_KEY)) return reject(400, "请先修复无效的权限策略")
      for (const { agentId } of Object.values(policy?.roles ?? {})) {
        if (!agentId) continue
        const managed = current.profiles.some(p => p.id === agentId)
        if (managed !== ids.has(agentId)) return reject(400, "该助手 ID 仍被角色绑定，请先解除绑定并保存权限策略")
      }
      if (next.profiles.some(p => !p.hostId && p.cwd === workspace.defaultCwd)) mkdirSync(workspace.defaultCwd, { recursive: true })
      atomicWriteJson(workspace.file, { version: 1 as const, hosts: next.hosts, profiles: next.profiles, ...(offlineAgentIds.length ? { offlineAgentIds } : {}) }, WORKSPACE_MAX_BYTES)
    } catch {
      return reject(500, "无法读取权限策略或写入助手登记，请检查运行目录及配置文件")
    }
    // 使连续修改 A → B → A 也被当前进程观察到。
    registry.catalog()
    audit(req, "acp-workspace-update", true, `助手 ${ids.size} 个，主机 ${next.hosts.length} 台，下线 ${offlineAgentIds.length} 个`)
    return { ok: true }
  })

  app.post("/api/admin/acp/test", async (req, reply) => {
    const reject = (status: number, error: string) => {
      audit(req, "acp-test", false, `连接测试失败 ${status}`)
      return reply.code(status).send({ ok: false, error })
    }
    const body = req.body as Record<string, unknown> | null
    const id = body?.agentId
    if (!body || typeof id !== "string" || !ACP_AGENT_ID.test(id) || Object.keys(body).some(k => !["agentId", "revision"].includes(k))) {
      return reject(400, "请选择已登记的助手")
    }
    if (body.revision !== workspace.read().revision) return reject(409, CHANGED)
    const agent = registry.catalog().agents.get(id)
    if (!agent) return reject(400, "助手尚未登记或登记已失效")
    if (tests.size >= 3 || tests.has(id)) return reject(429, "连接测试正在进行，请稍后重试")
    tests.add(id)
    let connection: AcpConnection | undefined
    const host = "host" in agent ? agent.host : undefined
    try {
      const launch = registry.launchOptions(agent)
      if (!launch) return reject(400, host ? "未找到对应的 SSH 或 WSL 客户端" : "未检测到本机适配器，请先安装并检查服务运行账号的 PATH")
      connection = new AcpConnection(launch)
      const signal = AbortSignal.timeout(30_000)
      await connection.initialize(signal)
      await connection.newSession(signal)
      if (registry.catalog().agents.get(id)?.fingerprint !== agent.fingerprint) return reject(409, CHANGED)
      audit(req, "acp-test", true, `助手 ${id} 连接成功`)
      return { ok: true, models: connection.models.slice(0, 100) }
    } catch (error) {
      return reject(502, testError(error, host?.kind))
    } finally {
      connection?.close()
      tests.delete(id)
    }
  })
}
