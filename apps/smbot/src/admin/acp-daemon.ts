/**
 * Daemon 电脑管理接口：生成配对码与安装命令、查询配对状态、撤销连接、设置默认电脑、发起升级，
 * 以及安装包的公开下载（安装命令里的下载地址，不含配对码；完整性由命令里的 SHA-256 保证）。
 * 电脑只能经配对添加；这里不改助手配置，默认电脑标记由服务层同步提交。
 */
import type { FastifyInstance, FastifyRequest } from "fastify"
import { DAEMON_POLL_PATH } from "../agent/acp/poll-protocol.js"
import { DAEMON_PAIRING_CODE_RE } from "../agent/acp/daemon-protocol.js"
import { DAEMON_EXE_NAME } from "../agent/acp/daemon-release.js"
import { AcpDaemonError, DAEMON_DOWNLOAD_UNAVAILABLE, type AcpDaemonService } from "../agent/acp/daemon-service.js"
import { ACP_AGENT_ID, type AcpHost } from "../agent/acp/workspace.js"
import { recordAdminAudit } from "./audit.js"
import { acpAccess, canAccess, creationOwner, type AcpOperator } from "./acp-access.js"
import type { AdminDeps } from "./routes.js"

const NO_HOST = "电脑不存在或无权访问"
const CHANGED = "主机或助手登记已变化，请刷新后重试"
/** 开通接入是平台所在主机的部署事项，要找的是平台部署负责人，不是后台的管理员账号。 */
const DISABLED = "平台尚未开通电脑接入，请联系平台部署负责人"
const OWNER_UNRESOLVED = "无法确定电脑的归属账号，请用管理员账号登录后再试"

function bodyOf(req: FastifyRequest, keys: readonly string[]): Record<string, unknown> | null {
  const value = req.body as Record<string, unknown> | null
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return Object.keys(value).some((key) => !keys.includes(key)) ? null : value
}

function visibleHosts(operator: AcpOperator, hosts: readonly AcpHost[]): AcpHost[] {
  return operator.isAdmin ? [...hosts] : hosts.filter((host) => host.ownerId === operator.userId)
}

export function registerAcpDaemonRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const registry = deps.loader.acpRegistry
  const workspace = registry.workspace
  const service = deps.acpDaemon ?? null
  const audit = (operator: string | undefined, action: string, allowed: boolean, scope: string) => {
    if (operator === undefined) return
    recordAdminAudit({ baseDir: deps.baseDir, operator, category: "名单与策略", action, target: "ACP", scope, allowed })
  }
  /** 按当前配置找到操作人可访问的电脑；他人名下的与不存在回同一个 404、同一句话。 */
  const host = (operator: AcpOperator, hostId: unknown): AcpHost | null => {
    if (typeof hostId !== "string" || !ACP_AGENT_ID.test(hostId)) return null
    const current = workspace.read()
    const target = current.status === "ready" ? current.hosts.find((item) => item.id === hostId) : undefined
    return target && canAccess(operator, target.ownerId) ? target : null
  }
  const nodeViews = (operator: AcpOperator) => service?.nodeViews(visibleHosts(operator, workspace.read().hosts)) ?? {}

  /** 生成配对码：新电脑带名称；已有电脑带 hostId 重新配对。安装命令由服务层按当前安装包整条拼好。 */
  app.post("/api/admin/acp/hosts/pairing", { bodyLimit: 2048 }, async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string, code?: string) => {
      if (access.ok) audit(access.operator.label, "acp-host-pairing", false, `生成配对码失败 ${status}`)
      return reply.code(status).send({ ok: false, error, ...(code ? { code } : {}) })
    }
    if (!access.ok) return reject(access.status, access.error)
    const { operator } = access
    if (!service) return reject(503, DISABLED)
    const input = bodyOf(req, ["name", "hostId", "assistantControl"])
    if (!input || (typeof input.hostId !== "string" && typeof input.name !== "string")) return reject(400, "请填写电脑名称，或选择要重新配对的电脑")
    const target = typeof input.hostId === "string" ? host(operator, input.hostId) : null
    if (typeof input.hostId === "string" && !target) return reject(404, NO_HOST)
    const ownerId = target?.ownerId ?? creationOwner(operator, deps)
    if (ownerId === null) return reject(403, OWNER_UNRESOLVED)
    if (input.assistantControl !== undefined &&
        (input.assistantControl !== true || input.hostId !== undefined || operator.userId !== ownerId || req.adminBearer))
      return reject(400, "只有机主在添加新电脑时可以授权超级助理")
    let pairing
    try {
      pairing = service.createPairing(ownerId, input)
    } catch (error) {
      if (error instanceof AcpDaemonError) return reject(error.status, error.message, error.code)
      throw error
    }
    audit(operator.label, "acp-host-pairing", true, target ? `重新配对 ${target.id}` : input.assistantControl ? "新电脑（授权超级助理）" : "新电脑")
    return { ok: true, ...pairing }
  })

  /** 页面轮询配对进度：代码本身就是凭据，持有者即可查询。 */
  app.get("/api/admin/acp/pairing/:code", async (req) => {
    const access = acpAccess(req)
    if (!access.ok) return { ok: false, error: access.error }
    const code = (req.params as { code?: unknown }).code
    if (!service || typeof code !== "string" || !DAEMON_PAIRING_CODE_RE.test(code)) return { ok: true, state: "unknown", hostId: null, expiresAt: 0 }
    return { ok: true, ...service.pairingStatus(code) }
  })

  /** 撤销：令牌立即失效、连接断开；电脑记录保留，可重新配对。 */
  app.post("/api/admin/acp/hosts/:hostId/revoke", { bodyLimit: 1024 }, async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string) => {
      if (access.ok) audit(access.operator.label, "acp-host-revoke", false, `撤销失败 ${status}`)
      return reply.code(status).send({ ok: false, error })
    }
    if (!access.ok) return reject(access.status, access.error)
    if (!service) return reject(503, DISABLED)
    const target = host(access.operator, (req.params as { hostId?: unknown }).hostId)
    if (!target) return reject(404, NO_HOST)
    const input = bodyOf(req, ["revision"])
    if (!input || typeof input.revision !== "string") return reject(400, "请提交当前的配置版本号")
    if (workspace.read().revision !== input.revision) return reject(409, CHANGED)
    service.revoke(target.id)
    audit(access.operator.label, "acp-host-revoke", true, `电脑 ${target.id}`)
    return { ok: true, revision: input.revision, nodes: nodeViews(access.operator) }
  })

  /** 默认电脑只影响界面预选；离线时也保留，不影响助手绑定。 */
  for (const key of ["default", "autoUpgrade"] as const) app.post("/api/admin/acp/hosts/:hostId/" + key, { bodyLimit: 1024 }, async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string, code?: string) => {
      if (access.ok) audit(access.operator.label, "acp-host-" + key, false, `保存电脑设置失败 ${status}`)
      return reply.code(status).send({ ok: false, error, ...(code ? { code } : {}) })
    }
    if (!access.ok) return reject(access.status, access.error)
    if (!service) return reject(503, DISABLED)
    const target = host(access.operator, (req.params as { hostId?: unknown }).hostId)
    if (!target) return reject(404, NO_HOST)
    const input = bodyOf(req, ["revision", "value"])
    if (!input || typeof input.revision !== "string" || typeof input.value !== "boolean") return reject(400, "请提交当前的配置版本号与开关状态")
    const result = service.setPreference(target.id, input.value, input.revision, key)
    if (!result.ok) return reject(result.status, result.message, result.code)
    const action = key === "default" ? (input.value ? "设为默认" : "取消默认") : (input.value ? "开启自动升级" : "关闭自动升级")
    audit(access.operator.label, "acp-host-" + key, true, `电脑 ${target.id} ${action}`)
    return { ok: true, revision: result.revision, hosts: visibleHosts(access.operator, result.hosts) }
  })

  // Reading the cache never sends a frame. POST is exclusively a bounded
  // snapshot request. No browser-supplied method, node ID or parameters.
  app.route({
    method: ["GET", "POST"], url: "/api/admin/acp/hosts/:hostId/telemetry", bodyLimit: 1024,
    async handler(req, reply) {
      reply.header("Cache-Control", "no-store")
      const access = acpAccess(req)
      const sample = req.method === "POST"
      const reject = (status: number, error: string) => {
        if (sample && access.ok) audit(access.operator.label, "acp-host-telemetry", false, `采样失败 ${status}`)
        return reply.code(status).send({ ok: false, error })
      }
      if (!access.ok) return reject(access.status, access.error)
      if (!service) return reject(503, DISABLED)
      const target = host(access.operator, (req.params as { hostId?: unknown }).hostId)
      if (!target) return reject(404, NO_HOST)
      if (sample) {
        if (!bodyOf(req, [])) return reject(400, "采样不接受参数")
        try {
          await service.refreshTelemetry(target.id)
        } catch (error) {
          if (error instanceof AcpDaemonError) return reject(error.status, error.message)
          throw error
        }
        if (host(access.operator, target.id)?.ownerId !== target.ownerId) return reject(404, NO_HOST)
        audit(access.operator.label, "acp-host-telemetry", true, `电脑 ${target.id}`)
      }
      return { ok: true, overview: service.telemetry(target.id) }
    },
  })

  /** 让在线电脑升级到平台当前的安装包版本；推送在后台进行，进度经工作区接口的 nodes 反映。 */
  app.post("/api/admin/acp/hosts/:hostId/upgrade", { bodyLimit: 1024 }, async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string, code?: string) => {
      if (access.ok) audit(access.operator.label, "acp-host-upgrade", false, `发起升级失败 ${status}`)
      return reply.code(status).send({ ok: false, error, ...(code ? { code } : {}) })
    }
    if (!access.ok) return reject(access.status, access.error)
    if (!service) return reject(503, DISABLED)
    const target = host(access.operator, (req.params as { hostId?: unknown }).hostId)
    if (!target) return reject(404, NO_HOST)
    const input = bodyOf(req, ["revision"])
    if (!input || typeof input.revision !== "string") return reject(400, "请提交当前的配置版本号")
    if (workspace.read().revision !== input.revision) return reject(409, CHANGED)
    try {
      service.upgrade(target.id)
    } catch (error) {
      if (error instanceof AcpDaemonError) return reject(error.status, error.message, error.code)
      throw error
    }
    audit(access.operator.label, "acp-host-upgrade", true, `电脑 ${target.id}`)
    return { ok: true }
  })

  // Take the raw body before Fastify's JSON parser. Both listeners enforce
  // the same byte limit, strict UTF-8, origin checks and authentication.
  app.post(DAEMON_POLL_PATH, { onRequest: async (req, reply) => {
    if (!service) return reply.code(503).send({})
    reply.hijack()
    await service.httpPoll(req.raw, reply.raw)
  } }, async (_req, reply) => reply.code(403).send({}))

  // Only the configured HTTPS proxy and a paired node token may reach this route.
  app.post("/api/daemon/update", async (req, reply) => {
    if (!service) return reply.code(503).send({})
    reply.hijack()
    service.httpUpdate(req.raw, reply.raw)
  })

  /** 安装包下载：安装命令从这里取文件后再按命令里的 SHA-256 校验，所以不需要登录，也不带配对码。 */
  app.get("/api/daemon/download", async (req, reply) => {
    if (!service) return reply.code(503).send({ ok: false, error: DAEMON_DOWNLOAD_UNAVAILABLE })
    // 并发与来源频率只在公开下载上限制，不影响管理接口。
    const posix = (req.query as { platform?: string }).platform === "posix"
    const admission = service.beginDownload(service.downloadClient(req.raw), posix)
    if (!admission.ok) return reply.code(admission.status).send({ ok: false, error: admission.error })
    // 响应结束后才释放并发名额：慢速客户端期间同样占一个，避免各自攒下一份完整 Buffer。
    reply.raw.once("close", admission.release)
    try {
      return reply
        .header("cache-control", "no-store")
        .header("content-type", "application/octet-stream")
        .header("content-disposition", `attachment; filename="${posix ? "smbot-daemon.cjs" : DAEMON_EXE_NAME}"`)
        .send(admission.bytes)
    } catch (error) {
      admission.release()
      throw error
    }
  })
}
