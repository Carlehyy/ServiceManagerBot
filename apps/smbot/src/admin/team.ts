import { readFileSync, statSync } from "node:fs"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { displayTeamName } from "../branding.js"
import { atomicWriteJson } from "../config/loader.js"
import { dataMode, runtimeDataPath } from "../paths.js"
import { isAdminUser, isSameOriginRequest } from "./auth.js"
import { recordAdminAudit } from "./audit.js"
import { denyAccess } from "./platform-users.js"
import type { AdminDeps } from "./routes.js"
import { DEFAULT_TEAM_NAME, MAP_BYTES, settingsSchema, type TeamSettings } from "./team-contract.js"

const change = z.union([settingsSchema.pick({ revision: true, name: true }), settingsSchema.pick({ revision: true, map: true })])
const FILE_BYTES = MAP_BYTES * 3

function read(file: string, stat = statSync(file, { throwIfNoEntry: false })): TeamSettings {
  if (!stat) return { revision: 0, name: DEFAULT_TEAM_NAME, map: null }
  if (stat.size > FILE_BYTES) throw new Error("team settings too large")
  return settingsSchema.parse(JSON.parse(readFileSync(file, "utf8")))
}

function settingsView(settings: TeamSettings): TeamSettings {
  return { ...settings, name: displayTeamName(settings.name) }
}

function guard(req: FastifyRequest, reply: FastifyReply, admin: boolean) {
  if (!req.authUser || req.headers.authorization !== undefined) return denyAccess(reply, "session_required")
  if (req.authUser.mustChangePassword) return denyAccess(reply, "password_change_required")
  if (!isSameOriginRequest(req)) return denyAccess(reply, "origin_rejected")
  if (admin && !isAdminUser(req.authUser)) return denyAccess(reply, "admin_required")
}

export function registerTeamRoutes(app: FastifyInstance, deps: AdminDeps) {
  const file = runtimeDataPath(deps.baseDir, "team", deps.dataMode ?? dataMode(deps.env ?? process.env))
  // 公开名称会在登录及切回窗口时读取。文件未替换时，不为每次请求解析整张地图。
  let branding: { stamp: string; name: string } | undefined
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: "团队配置暂不可用，请稍后重试" })
  app.get("/api/auth/team-name", async (_req, reply) => {
    reply.header("cache-control", "no-store")
    try {
      const stat = statSync(file, { throwIfNoEntry: false })
      if (!stat) return { name: DEFAULT_TEAM_NAME }
      const stamp = [stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join("-")
      if (branding?.stamp !== stamp) branding = { stamp, name: displayTeamName(read(file, stat).name) }
      return { name: branding.name }
    } catch { return unavailable(reply) }
  })
  app.get("/api/team/map", async (req, reply) => {
    guard(req, reply, false)
    if (reply.sent) return
    try { return { map: read(file).map } }
    catch { return unavailable(reply) }
  })
  app.get("/api/admin/team", async (req, reply) => {
    guard(req, reply, true)
    if (reply.sent) return
    try { return settingsView(read(file)) }
    catch { return unavailable(reply) }
  })
  app.patch("/api/admin/team", { bodyLimit: MAP_BYTES + 1024 }, async (req, reply) => {
    guard(req, reply, true)
    if (reply.sent) return
    const result = change.safeParse(req.body)
    if (!result.success) return reply.code(400).send({ error: "请检查团队名称、地图结构和链接" })
    // 两个监听共用同一进程。读取、比较和原子替换之间不让出事件循环。
    try {
      const current = read(file)
      if (current.revision !== result.data.revision) {
        return reply.code(409).send({ error: "配置已更新，请重新加载后再编辑" })
      }
      const next = { ...current, ...result.data, revision: current.revision + 1 }
      atomicWriteJson(file, next, FILE_BYTES)
      branding = undefined
      recordAdminAudit({ baseDir: deps.baseDir, operator: req.authUser!.username, category: "名单与策略",
        action: "name" in result.data ? "team-name-update" : "team-map-publish", target: String(next.revision) })
      return settingsView(next)
    } catch { return unavailable(reply) }
  })
}
