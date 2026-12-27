/**
 * 远端 ACP 环境检测与安装。
 * 只按登记的 hostId 选择主机，且必须是操作人自己名下的主机（管理员可操作全部）；
 * 目标、包名与启动命令一律不由请求指定：检测与安装都经 Daemon 在这台电脑上执行。
 * 目录浏览是另一条只读接口（`acp-directories.ts`）：请求可以指定要列出的目标路径，
 * 但只列文件夹名与路径，不执行命令，也不读文件内容。
 */
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { ACP_ENV_ERROR, AcpEnvironmentError, createAcpEnvironments } from "../agent/acp/environments.js"
import { acpPreset } from "../agent/acp/launch.js"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { recordAdminAudit } from "./audit.js"
import { acpAccess, canAccess, type AcpOperator } from "./acp-access.js"
import type { AdminDeps } from "./routes.js"

const inspectBody = z.object({
  revision: z.string().min(1),
  hostId: z.string().regex(ACP_AGENT_ID),
}).strict()
const installBody = inspectBody.extend({ preset: z.string().regex(ACP_AGENT_ID) }).strict()
const CHANGED = "主机或助手登记已变化，请刷新后重新检测"
/** 不区分“未登记”和“无权访问”，避免借接口探测他人主机。 */
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const OFFLINE = "这台电脑未连接，请确认 Daemon 正在运行后重新检测"

/** 只按登记 ID 选择主机。目标、包名与启动命令一律不由请求指定。 */
export function registerAcpEnvironmentRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const registry = deps.loader.acpRegistry
  const workspace = registry.workspace
  const service = deps.acpEnvironments ?? (deps.acpDaemon ? createAcpEnvironments(deps.acpDaemon) : null)
  const busy = new Set<string>()

  for (const installing of [false, true]) {
    const url = `/api/admin/acp/environments${installing ? "/install" : ""}`
    app.post(url, { bodyLimit: 2048 }, async (req, reply) => {
      let scope = ""
      let operator: AcpOperator | null = null
      const audit = (status: number) => recordAdminAudit({
        baseDir: deps.baseDir, operator: operator?.label ?? "bearer-token", category: "本机执行",
        action: installing ? "acp-environment-install" : "acp-environment-inspect",
        target: "ACP", scope: `${scope} ${status}`.trim(), allowed: status === 200,
      })
      const reject = (status: number, error: string, code?: string) => {
        audit(status)
        return reply.code(status).send({ ok: false, error, ...(code ? { code } : {}) })
      }
      const access = acpAccess(req)
      if (!access.ok) return reject(access.status, access.error)
      operator = access.operator
      if (!service) return reject(503, "当前实例未启用主机环境操作")
      const body = (installing ? installBody : inspectBody).safeParse(req.body)
      if (!body.success) return reject(400, "请选择已登记的主机和有效的助手预设")
      const { hostId, revision } = body.data
      const preset = "preset" in body.data && typeof body.data.preset === "string" ? acpPreset(body.data.preset) : null
      const current = workspace.read()
      if (current.status === "invalid") return reject(400, "主机登记无效或仍是旧版本，请先运行助手工作区迁移")
      if (current.revision !== revision) return reject(409, CHANGED)
      const host = current.hosts.find((item) => item.id === hostId)
      if (!host || !canAccess(operator, host.ownerId)) return reject(400, NO_HOST)
      if (installing && !preset) return reject(400, "所选 Agent 预设无效")
      scope = `daemon/${host.id} ${preset?.id ?? ""}`.trim()
      const key = host.id
      if (busy.has(key) || busy.size >= 3) return reject(429, "这台电脑正在执行环境操作，请稍后重新检测")
      busy.add(key)
      let installingNow = false
      try {
        let result = await service.inspect(host.id, host.os)
        if (workspace.read().revision !== revision) return reject(409, CHANGED)
        if (preset) {
          const entry = result.environments.find((item) => item.id === preset.id)
          if (!entry || (!entry.installed && !entry.installPackages.length)) {
            return reject(400, "此环境需要手动安装，请在这台电脑上按「安装说明」手动安装")
          }
          if (!entry.installed) {
            installingNow = true
            await service.install(host.id, preset.id)
            if (workspace.read().revision !== revision) return reject(409, "安装期间主机登记已变化，请核对原主机并重新检测")
            result = await service.inspect(host.id, host.os)
            if (workspace.read().revision !== revision) return reject(409, CHANGED)
            const after = result.environments.find((item) => item.id === preset.id)
            if (!after?.installed) {
              return reject(502, after?.missing ? `安装后仍未检测到：${after.missing}` : "安装后仍未检测到运行入口，请检查目标主机的 PATH 并重新检测")
            }
          }
        }
        audit(200)
        // Suggest only a fresh managed child for an owner on a capable daemon.
        const root = result.defaultCwd
        const suggested = root && host.ownerId === operator.userId && result.environments.some(e => e.runtime)
          ? root + (host.os === "windows" ? "\\ServiceManagerBot-Workspaces\\" : "/ServiceManagerBot-Workspaces/")
          : undefined
        return { ok: true, environments: result.environments, ...(suggested ? { workspace: suggested } : {}) }
      } catch (error) {
        // 电脑未连接按冲突返回，页面据此提示先启动 Daemon；其余失败只返回操作建议，不透出 Daemon 的异常细节。
        if (error instanceof AcpEnvironmentError && error.code === ACP_ENV_ERROR.HOST_OFFLINE) return reject(409, OFFLINE, "daemon_host_offline")
        // 同一节点的 RPC 槽位被其它请求占用（例如正在浏览目录）：明确按「正忙」返回，不误报成检测/安装失败。
        if (error instanceof AcpEnvironmentError && error.code === ACP_ENV_ERROR.BUSY) return reject(429, error.message, ACP_ENV_ERROR.BUSY)
        if (installingNow) return reject(502, "安装或复检失败，请检查目标主机的 Node.js、npm、网络和安装权限后重新检测")
        return reject(502, "检测失败，请确认这台电脑上的 Daemon 正在运行，并查看 Daemon 日志后重试")
      } finally {
        busy.delete(key)
      }
    })
  }
}
