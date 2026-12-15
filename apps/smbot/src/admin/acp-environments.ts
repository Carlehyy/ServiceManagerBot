import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { acpEnvironments } from "../agent/acp/environments.js"
import { acpPreset } from "../agent/acp/launch.js"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { recordAdminAudit } from "./audit.js"
import type { AdminDeps } from "./routes.js"

const inspectBody = z.object({
  revision: z.string().min(1),
  hostId: z.string().regex(ACP_AGENT_ID).optional(),
}).strict()
const installBody = inspectBody.extend({ preset: z.string().regex(ACP_AGENT_ID) }).strict()
const CHANGED = "主机或助手登记已变化，请刷新后重新检测"

/** 只按登记 ID 选择主机。目标、端口、包名与启动命令一律不由请求指定。 */
export function registerAcpEnvironmentRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const workspace = deps.loader.acpRegistry.workspace
  const service = deps.acpEnvironments ?? (deps.hostDiagnostics === false ? null : acpEnvironments)
  const busy = new Set<string>()

  for (const installing of [false, true]) {
    const url = `/api/admin/acp/environments${installing ? "/install" : ""}`
    app.post(url, { bodyLimit: 2048 }, async (req, reply) => {
      let scope = ""
      const audit = (status: number) => recordAdminAudit({
        baseDir: deps.baseDir, operator: req.authUser?.username ?? "bearer-token", category: "本机执行",
        action: installing ? "acp-environment-install" : "acp-environment-inspect",
        target: "ACP", scope: `${scope} ${status}`.trim(), allowed: status === 200,
      })
      const reject = (status: number, error: string) => {
        audit(status)
        return reply.code(status).send({ ok: false, error })
      }
      if (!service) return reject(503, "当前实例未启用主机环境操作")
      const body = (installing ? installBody : inspectBody).safeParse(req.body)
      if (!body.success) return reject(400, "请选择已登记的主机和有效的助手预设")
      const { hostId, revision } = body.data
      const preset = "preset" in body.data && typeof body.data.preset === "string" ? acpPreset(body.data.preset) : null
      const current = workspace.read()
      if (current.status === "invalid") return reject(400, "主机登记无效，请先修复配置")
      if (current.revision !== revision) return reject(409, CHANGED)
      const host = current.hosts.find(item => item.id === hostId)
      if (hostId && !host) return reject(400, "主机未登记，请先添加主机")
      if (installing && (!preset || (host && !preset.remote))) return reject(400, "所选主机不支持该预设")
      scope = `${host ? `${host.kind}/${host.id}` : "本地"} ${preset?.id ?? ""}`.trim()
      const key = host ? JSON.stringify([host.kind, host.target, host.port]) : "local"
      if (busy.has(key) || busy.size >= 3) return reject(429, "主机正在执行环境操作，请稍后重新检测")
      busy.add(key)
      let installingNow = false
      try {
        let result = await service.inspect(host)
        if (workspace.read().revision !== revision) return reject(409, CHANGED)
        if (preset) {
          const entry = result.environments.find(item => item.id === preset.id)
          if (!entry || (!entry.installed && !entry.installPackages.length)) {
            return reject(400, "此环境需要手动安装，请按主机管理中的说明操作")
          }
          if (!entry.installed) {
            installingNow = true
            await service.install(preset.id, host)
            if (workspace.read().revision !== revision) return reject(409, "安装期间主机登记已变化，请核对原主机并重新检测")
            result = await service.inspect(host)
            if (workspace.read().revision !== revision) return reject(409, CHANGED)
            if (!result.environments.some(item => item.id === preset.id && item.installed)) {
              return reject(502, "安装后仍未检测到运行入口，请检查目标主机的 PATH 并重新检测")
            }
          }
        }
        audit(200)
        return { ok: true, environments: result.environments, defaultCwd: host ? result.defaultCwd : workspace.defaultCwd }
      } catch {
        // 子进程异常可能含远程地址、路径或日志，只返回操作建议。
        if (installingNow) return reject(502, "安装或复检失败，请检查目标主机的 Node.js、npm、网络和安装权限后重新检测")
        return reject(502, host?.kind === "ssh" ? "检测失败，请检查 SSH 已知主机、连接目标和非交互登录"
          : host ? "检测失败，请检查 WSL 和发行版名称" : "本机检测失败，请检查服务运行账号的 PATH")
      } finally {
        busy.delete(key)
      }
    })
  }
}
