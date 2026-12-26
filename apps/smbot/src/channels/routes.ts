import { randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { recordAdminAudit } from "../admin/audit.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { ChannelError, draftSchema, invalid, kindSchema } from "./catalog.js"
import { beginWechat, pollWechat } from "./wechat.js"
import type { Channels } from "./runtime.js"

const route = "/api/admin/channels"
const wechatLoginTtl = 5 * 60_000
const options = { bodyLimit: 16 * 1024 }
const change = z.strictObject({ revision: z.uuid(), enabled: z.boolean() })
const poll = z.strictObject({ loginId: z.uuid(), pin: z.string().regex(/^\d{4,10}$/).optional() })

function failure(reply: FastifyReply, error?: unknown) {
  const e = error instanceof ChannelError ? error : new ChannelError(503, "unavailable", "消息通道暂不可用，请稍后重试")
  return reply.code(e.status).send({ code: e.code, error: e.message })
}

type Login = { id: string; ticket: string; expires: number; pending: boolean; config?: Record<string, string> }
export function registerChannels(app: FastifyInstance, baseDir: string, runtime: Channels | null) {
  const logins = new Map<number, Login>()
  const pollLimiter = new McpRateLimiter(60, 60_000, Date.now, 1024)
  const probes = new McpRateLimiter(8, 60_000, Date.now, 1024)
  const prune = setInterval(() => {
    for (const [key, login] of logins) if (login.expires <= Date.now()) logins.delete(key)
  }, 60_000).unref()
  app.addHook("onClose", async () => { clearInterval(prune); logins.clear() })

  async function handle(req: FastifyRequest, reply: FastifyReply, action: (service: Channels, owner: number) => unknown) {
    const user = req.authUser
    if (!user || user.role !== "user" || user.mustChangePassword || req.headers.authorization) {
      return failure(reply, new ChannelError(403, "session_required", "请使用平台成员账号登录"))
    }
    if (!runtime) return failure(reply)
    try {
      return await action(runtime, user.id)
    } catch (err) { return failure(reply, err) }
  }
  function audit(req: FastifyRequest, kind: string, op: string) {
    recordAdminAudit({ baseDir, operator: req.authUser!.username, category: "外部集成", action: "channel-" + op, target: kind, scope: "消息通道", allowed: true })
  }
  function limit(owner: number) {
    if (probes.hit(String(owner))) throw new ChannelError(429, "busy", "操作频繁，请稍后再试")
  }
  function findLogin(owner: number, id: string) {
    const login = logins.get(owner)
    if (!login || login.id !== id || login.expires <= Date.now()) throw new ChannelError(409, "expired", "请重新扫码")
    return login
  }
  function kindOf(req: FastifyRequest) {
    const kind = kindSchema.safeParse((req.params as { kind: string }).kind)
    return kind.success ? kind.data : invalid()
  }

  app.get(route, (req, reply) => handle(req, reply, (r, owner) => r.view(owner)))
  app.get(route + "/history", (req, reply) => handle(req, reply, (r, owner) => r.history(owner)))
  app.put(route + "/:kind", options, (req, reply) => handle(req, reply, (r, owner) => {
    const kind = kindOf(req)
    const parsed = draftSchema.safeParse(req.body)
    if (!parsed.success) invalid()
    const draft = parsed.data
    const result = r.save(owner, kind, draft, draft.loginId ? findLogin(owner, draft.loginId).config : undefined)
    if (draft.loginId) logins.delete(owner)
    audit(req, kind, "save")
    return result
  }))
  app.patch(route + "/:kind", options, (req, reply) => handle(req, reply, (r, owner) => {
    const parsed = change.safeParse(req.body)
    if (!parsed.success) invalid()
    const kind = kindOf(req)
    const result = r.change(owner, kind, parsed.data.revision, parsed.data.enabled)
    audit(req, kind, parsed.data.enabled ? "enable" : "disable")
    return result
  }))
  app.delete(route + "/:kind", options, (req, reply) => handle(req, reply, (r, owner) => {
    const parsed = change.omit({ enabled: true }).safeParse(req.body)
    if (!parsed.success) invalid()
    const kind = kindOf(req)
    const result = r.change(owner, kind, parsed.data.revision)
    audit(req, kind, "delete")
    return result
  }))
  app.post(route + "/:kind/probe", options, (req, reply) => handle(req, reply, (r, owner) => {
    const parsed = draftSchema.safeParse(req.body)
    if (!parsed.success) invalid()
    limit(owner)
    const draft = parsed.data
    return r.probe(owner, kindOf(req), draft, draft.loginId ? findLogin(owner, draft.loginId).config : undefined)
  }))
  app.post(route + "/wechat/login", options, (req, reply) => handle(req, reply, async (_, owner) => {
    limit(owner)
    const { ticket, url } = await beginWechat()
    const id = randomUUID()
    logins.set(owner, { id, ticket, pending: false, expires: Date.now() + wechatLoginTtl })
    return { loginId: id, url }
  }))
  app.post(route + "/wechat/poll", options, (req, reply) => handle(req, reply, async (_, owner) => {
    const parsed = poll.safeParse(req.body)
    if (!parsed.success) invalid()
    const { loginId, pin } = parsed.data
    const login = findLogin(owner, loginId)
    if (login.pending || login.config) invalid()
    if (pollLimiter.hit(String(owner))) throw new ChannelError(429, "busy", "请稍后重试")
    login.pending = true
    try {
      const response = await pollWechat(login.ticket, pin)
      findLogin(owner, loginId)
      if (response.status === "confirmed") {
        const { status, ...config } = response
        login.config = config
        login.expires = Date.now() + wechatLoginTtl
        login.ticket = ""
        return { status, appId: config.appId }
      }
      if (response.ticket) login.ticket = response.ticket
      if (response.status === "expired") logins.delete(owner)
      return { status: response.status }
    } finally { login.pending = false }
  }))
}

export function registerWebhook(app: FastifyInstance, runtime: Channels | null) {
  const limiter = new McpRateLimiter(240, 60_000, Date.now, 2048)
  app.post<{ Params: { id: string } }>("/api/channel-hooks/:id", {
    bodyLimit: 80 * 1024,
    errorHandler(err, _req, reply) {
      return reply.code(err.statusCode === 413 ? 413 : 400).send({ code: "invalid_message" })
    },
  }, async (req, reply) => {
    reply.header("cache-control", "no-store")
    if (limiter.hit(req.ip)) return reply.code(429).send({ code: "busy" })
    const token = /^Bearer (ch_[\w-]{43})$/.exec(req.headers.authorization ?? "")?.[1]
    if (!token || !runtime) return reply.code(401).send({ code: "unauthorized" })
    try { return await runtime.webhook(req.params.id, token, req.body) }
    catch (err) { return failure(reply, err) }
  })
}
