import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { isSameOriginRequest } from "../admin/auth.js"
import { Conflict } from "./settings.js"
import { TopicError, mediaType } from "./transport.js"
import type { NewsService } from "./service.js"
import { NEWS_SEARCH_LIMIT } from "./types.js"

const admin = "/api/admin/team/hot-topics",
  reader = "/api/community/hot-topics"
const revision = z.int().nonnegative()
const page = z.coerce.number().int().min(1).max(100000).default(1)
const id = z.string().regex(/^[a-f0-9]{64}$/)
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["run", "preview", "trial"]), source: z.uuid(), revision }),
  z.strictObject({ action: z.literal("probe"), revision }),
  z.strictObject({
    action: z.enum(["feature", "withdraw", "publish", "split", "merge", "retry", "enrich"]),
    id,
    revision,
    target: id.optional(),
    title: z.string().trim().max(300).optional(),
    summary: z.string().trim().max(1000).optional(),
    teamValue: z.string().trim().max(300).optional(),
  }),
])
export async function registerNews(app: FastifyInstance, svc?: NewsService) {
  app.addHook("preHandler", async (req, reply) => {
    reply.header("cache-control", "private, no-store")
    const role = req.routeOptions.url?.startsWith(admin) ? "admin" : "user"
    if (
      req.authUser?.role !== role ||
      req.authUser.mustChangePassword ||
      req.adminBearer ||
      req.headers.authorization ||
      !isSameOriginRequest(req)
    ) {
      return reply.code(403).send({ error: "当前账号无权访问" })
    }
    if (!svc) return reply.code(503).send({ error: "热点服务暂不可用" })
  })
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof TopicError) return reply.code(err instanceof Conflict ? 409 : 400).send({ error: err.message })
    if (err instanceof z.ZodError || [400, 413].includes((err as { statusCode: number }).statusCode))
      return reply.code(400).send({ error: "请求内容不正确" })
    return reply.code(503).send({ error: "处理失败，请检查信源或模型配置后重试" })
  })
  app.get(admin, async (req) => {
    const q = z.strictObject({ page, q: z.string().max(100).default("") }).parse(req.query)
    return svc!.dashboard(q.page, q.q)
  })
  app.put(admin, { bodyLimit: 256 * 1024 }, async (req) => {
    svc!.save(req.body)
    return { ok: true }
  })
  app.post(admin, { bodyLimit: 8192 }, async (req) => {
    const a = action.parse(req.body)
    if (a.action === "probe") await svc!.probe(a.revision)
    else if (a.action === "preview" || a.action === "trial")
      return svc!.preview(a.source, a.revision, a.action === "trial")
    else if (a.action === "run") {
      svc!.launch(a.source, a.revision)
    } else if ("id" in a) await svc!.moderate(a)
    return { ok: true }
  })
  app.get(reader, async (req) => {
    const q = z
      .strictObject({
        page,
        view: z.enum(["selected", "hot", "latest"]).default("selected"),
        source: z.string().max(80).default(""),
        topic: z.string().max(40).default(""),
        q: z.string().trim().max(NEWS_SEARCH_LIMIT).default(""),
      })
      .parse(req.query)
    return svc!.list(q.view, q.source, q.topic, q.page, q.q)
  })
  app.get(reader + "/:event", async (req, reply) => {
    const item = svc!.detail(z.object({ event: z.uuid() }).parse(req.params).event)
    return item ?? reply.code(404).send({ error: "该事件已撤回或不存在" })
  })
  app.get(reader + "/media/:id/:version/:index", async (req, reply) => {
    const p = z.object({ id, version: id, index: z.coerce.number().int().min(0).max(19) }).parse(req.params)
    const range = req.headers.range
    if (range && !/^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range)) return reply.code(416).send()
    const data = await svc!.media(p.id, p.version, p.index, range)
    if (!data) return reply.code(404).send()
    const { res, kind } = data
    reply.type(mediaType(kind, res)).code(res.statusCode!)
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Cross-Origin-Resource-Policy", "same-origin")
    for (const header of ["content-length", "content-range", "accept-ranges"] as const) {
      if (res.headers[header]) reply.header(header, res.headers[header])
    }
    return reply.send(res)
  })
}
