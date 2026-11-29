/**
 * 后台「定时任务」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 * GET 只读返回系统/用户任务与调度运行状态；PUT 仅接受 { system } 和/或 { user }，
 * 语义与审计（schedule-write）保持原 routes.ts 内联版本不变。
 */
import type { FastifyInstance, FastifyRequest } from "fastify"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/loader.js"
import { DATA_FILE_DEFAULTS, DATA_DIR_NAME, assertInside, dataFilePath } from "../paths.js"
import type { AdminDeps } from "./routes.js"
import { recordAdminAudit } from "./audit.js"

function dataRel(deps: AdminDeps, key: string): string {
  const files = (deps.loader.get("data_files", {}) ?? {}) as Record<string, string>
  return files[key] || (DATA_FILE_DEFAULTS as Record<string, string>)[key] || path.join(DATA_DIR_NAME, key)
}

function dataPath(deps: AdminDeps, key: string): string {
  const p = dataFilePath(deps.baseDir, dataRel(deps, key))
  assertInside(deps.baseDir, p)
  return p
}

function loadJson(file: string, fallback: unknown): unknown {
  if (!existsSync(file)) return fallback
  return JSON.parse(readFileSync(file, "utf8"))
}

/** 审计操作人：登录会话用用户名；Bearer 令牌方式只记固定标识（绝不记录令牌值本身）。 */
function operatorOf(req: FastifyRequest): string {
  return req.authUser?.username || "bearer-token"
}

export async function registerScheduleRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  app.get("/api/admin/schedule", async () => {
    const p = dataPath(deps, "tasks_system")
    const user = dataPath(deps, "tasks_user")
    const schedulerState = dataPath(deps, "scheduler_state")
    let state: unknown = {}
    try { state = loadJson(schedulerState, {}) } catch { state = {} }
    return {
      ok: true,
      system: loadJson(p, { tasks: [] }),
      user: existsSync(user) ? loadJson(user, { tasks: [] }) : { tasks: [] },
      state,
      paths: { system: p, user, schedulerState },
      userTasksPresent: existsSync(user),
    }
  })
  app.put("/api/admin/schedule", async (req, reply) => {
    const body = (req.body ?? {}) as { system?: unknown; user?: unknown }
    if (!body.system && !body.user) {
      recordAdminAudit({
        baseDir: deps.baseDir, operator: operatorOf(req), category: "定时任务", action: "schedule-write",
        target: "-", scope: "缺少 system/user，被拒绝", allowed: false,
      })
      return reply.code(400).send({ ok: false, error: "需要 system 或 user" })
    }
    const count = (v: unknown): number => {
      const t = (v && typeof v === "object" && !Array.isArray(v) ? (v as { tasks?: unknown }).tasks : null)
      return Array.isArray(t) ? t.length : -1
    }
    const before = { system: count(loadJson(dataPath(deps, "tasks_system"), { tasks: [] })), user: count(loadJson(dataPath(deps, "tasks_user"), { tasks: [] })) }
    if (body.system) atomicWriteText(dataPath(deps, "tasks_system"), JSON.stringify(body.system, null, 2) + "\n")
    if (body.user) atomicWriteText(dataPath(deps, "tasks_user"), JSON.stringify(body.user, null, 2) + "\n")
    const after = { system: count(body.system), user: count(body.user) }
    recordAdminAudit({
      baseDir: deps.baseDir, operator: operatorOf(req), category: "定时任务", action: "schedule-write",
      target: "tasks",
      scope: `系统任务 ${before.system}→${after.system} 条，用户任务 ${before.user}→${after.user} 条`,
      allowed: true,
    })
    return { ok: true }
  })
}
