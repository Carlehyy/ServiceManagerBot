import type { FastifyInstance } from "fastify"
import { ACCESS_POLICY_KEY, emptyAccessPolicy, previewLegacyAccess, type AccessPolicy } from "../acl/access-policy.js"
import { accessPolicyRevision } from "../config/loader.js"
import { gateTask, loadTaskFile } from "../features/scheduler.js"
import { dataMode, runtimeDataPath } from "../paths.js"
import type { AuthService } from "./auth.js"
import { recordAdminAudit } from "./audit.js"
import type { AdminDeps } from "./routes.js"

function previewTasks(deps: AdminDeps, policy: AccessPolicy | null): Array<{ id: string; label: string; reason: string }> {
  const mode = deps.dataMode ?? dataMode(deps.env ?? process.env)
  const file = runtimeDataPath(deps.baseDir, "tasks_user", mode)
  try {
    const [, tasks] = loadTaskFile(file)
    return tasks.flatMap((task) => {
      if (!task.enabled) return []
      const gate = gateTask(policy, task)
      return gate.allowed ? [] : [{ id: task.id, label: (task.label || task.id).slice(0, 100), reason: gate.note }]
    })
  } catch { return [] }
}

export async function registerAccessPolicyRoutes(app: FastifyInstance, deps: AdminDeps, auth: AuthService): Promise<void> {
  const snapshot = (requestingUserId?: number) => {
    deps.loader.checkReload()
    const config = deps.loader.readFileConfig()
    const current = deps.loader.accessPolicy()
    const migration = { ...previewLegacyAccess(config), tasks: previewTasks(deps, current), note: "旧名单仅作迁移预览；候选不自动入白名单或获得推送权限。" }
    const policy = current ?? { ...emptyAccessPolicy(), blocked: migration.blocked }
    return {
      ok: true,
      policy,
      revision: accessPolicyRevision(config),
      candidates: current ? Object.keys(current.people).sort() : [],
      migration,
      operators: auth.listUsers().map(({ id, username }) => ({ id, username })),
      configured: Boolean(current),
      invalid: !current && Object.hasOwn(config, ACCESS_POLICY_KEY),
      requestingUserId,
    }
  }
  app.get("/api/admin/access-policy", async (req) => snapshot(req.authUser?.id))
  app.put("/api/admin/access-policy", async (req, reply) => {
    const body = req.body as { policy?: unknown; revision?: unknown } | null
    const operator = req.authUser?.username ?? "bearer-token"
    const audit = (allowed: boolean, scope: string) => recordAdminAudit({
      baseDir: deps.baseDir, operator, category: "名单与策略", action: "access-policy-update", target: ACCESS_POLICY_KEY, scope, allowed,
    })
    if (!body || typeof body.revision !== "string") {
      audit(false, "缺少权限策略版本")
      return reply.code(400).send({ ok: false, error: "缺少权限策略版本" })
    }
    const before = deps.loader.accessPolicy()
    const saved = deps.loader.writeAccessPolicy(body.policy, body.revision, new Set(auth.listUsers().map(({ id }) => String(id))))
    if (!saved.ok) {
      audit(false, saved.status === 409 ? "配置版本已更新，拒绝旧表单" : "配置校验失败")
      return reply.code(saved.status).send({ ok: false, error: saved.errors[0], errors: saved.errors })
    }
    const removed = Object.keys(before?.people ?? {}).filter((id) => !Object.hasOwn(saved.policy.people, id)).length
    audit(true, `白名单 ${Object.keys(saved.policy.people).length} 人、黑名单 ${saved.policy.blocked.length} 人、角色 ${Object.keys(saved.policy.roles).length} 个、本次撤销 ${removed} 人`)
    return snapshot(req.authUser?.id)
  })
}
