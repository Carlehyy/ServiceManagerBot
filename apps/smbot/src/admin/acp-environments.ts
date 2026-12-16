/**
 * 远端 ACP 环境检测与安装。
 * 只按登记的 hostId 选择主机，且必须是操作人自己名下的主机（管理员可操作全部）；
 * 目标、端口、包名与启动命令一律不由请求指定。SSH 身份材料与真实启动使用同一份（按主机归属与地址解析）。
 */
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { acpEnvironments } from "../agent/acp/environments.js"
import { acpPreset } from "../agent/acp/launch.js"
import { sshIdentityPaths } from "../agent/acp/ssh-identity.js"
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

/** 只按登记 ID 选择主机。目标、端口、包名与启动命令一律不由请求指定。 */
export function registerAcpEnvironmentRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const registry = deps.loader.acpRegistry
  const workspace = registry.workspace
  const service = deps.acpEnvironments ?? (deps.hostDiagnostics === false ? null : acpEnvironments)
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
      const reject = (status: number, error: string) => {
        audit(status)
        return reply.code(status).send({ ok: false, error })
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
      scope = `ssh/${host.id} ${preset?.id ?? ""}`.trim()
      const key = JSON.stringify([host.target, host.port])
      if (busy.has(key) || busy.size >= 3) return reject(429, "主机正在执行环境操作，请稍后重新检测")
      let identity
      try {
        identity = sshIdentityPaths(registry.configDir, host)
      } catch {
        return reject(400, "主机缺少有效的归属账号，请先修正主机登记")
      }
      busy.add(key)
      let installingNow = false
      try {
        let result = await service.inspect(host, identity)
        if (workspace.read().revision !== revision) return reject(409, CHANGED)
        if (preset) {
          const entry = result.environments.find((item) => item.id === preset.id)
          if (!entry || (!entry.installed && !entry.installPackages.length)) {
            return reject(400, "此环境需要手动安装，请按主机管理中的说明操作")
          }
          if (!entry.installed) {
            installingNow = true
            await service.install(preset.id, host, identity)
            if (workspace.read().revision !== revision) return reject(409, "安装期间主机登记已变化，请核对原主机并重新检测")
            result = await service.inspect(host, identity)
            if (workspace.read().revision !== revision) return reject(409, CHANGED)
            const after = result.environments.find((item) => item.id === preset.id)
            if (!after?.installed) {
              // 当前 Windows 不支持在线安装、Linux 检测暂无缺失原因，所以原因分支暂不可达；
              // 保留分支，待检测将来补充原因时优先展示具体说明。
              return reject(502, after?.missing ? `安装后仍未检测到：${after.missing}` : "安装后仍未检测到运行入口，请检查目标主机的 PATH 并重新检测")
            }
          }
        }
        audit(200)
        return { ok: true, environments: result.environments }
      } catch {
        // 子进程异常可能含远程地址、路径或日志，只返回操作建议。
        if (installingNow) return reject(502, "安装或复检失败，请检查目标主机的 Node.js、npm、网络和安装权限后重新检测")
        return reject(502, "检测失败，请检查主机指纹是否已信任、公钥是否已加入远端，以及非交互登录是否可用")
      } finally {
        busy.delete(key)
      }
    })
  }
}
