import { createHmac, randomBytes } from "node:crypto"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService } from "../../admin/auth.js"
import { PluginError } from "./archive.js"
import { configSchema, details, instance, type Plugins } from "./service.js"

import { common } from "./http-contract.js"
import { PluginDebug } from "./debug.js"
import { publicCall } from "./calls.js"
const filters = z.strictObject({
  installation: z.uuid().optional(),
  callId: z.uuid().optional(),
  source: z.enum(["debug", "assistant", "check"]).optional(),
  tool: z.string().max(64).optional(),
  status: z.string().max(32).optional(),
  since: z.coerce.number().int().optional(),
  cursor: z.string().max(100).optional(),
})
const root = "/api/admin/integrations/plugins"
const archive = z.string().min(1).max(349528)
const upload = z.strictObject({ archive, digest: z.string().length(64) })
const install = z.union([
  z.strictObject({ market: common.id, digest: z.string().length(64) }),
  upload,
  z.strictObject({ builtin: z.literal("xiaoluban") }),
])
const mutation = z.strictObject({ revision: z.int().nonnegative(), page: z.string(), data: z.unknown().optional() })

export function registerPlugins(app: FastifyInstance, auth: AuthService, baseDir: string, plugins: Plugins) {
  const debug = new PluginDebug(plugins)
  const key = randomBytes(32)
  // Only visit accounts already used in this process. No cross-user search.
  const seen = new Set<number>()
  const prune = setInterval(() => {
    for (const id of seen) plugins.calls.safely(() => plugins.calls.read(plugins.member(id)))
  }, 3600000).unref()
  app.addHook("onClose", async () => {
    clearInterval(prune)
  })

  function session(req: FastifyRequest, role: "user" | "admin") {
    const token = req.sessionToken
    const user = token && auth.userBySession(token)
    if (
      !token ||
      !user ||
      user.role !== role ||
      user.mustChangePassword ||
      req.adminBearer ||
      req.headers.authorization ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      req.headers["sec-fetch-site"] === "same-site" ||
      !isSameOriginRequest(req)
    )
      throw new PluginError("请使用本人账号登录", 403)
    return { user, page: createHmac("sha256", key).update(token).digest("hex") }
  }
  function requireMember(req: FastifyRequest) {
    const { user, page } = session(req, "user")
    seen.add(user.id)
    return { member: plugins.member(user.id), page }
  }
  function manageMarket(req: FastifyRequest, action: string) {
    const { page } = session(req, "admin")
    if (action !== "catalog") {
      const { page: expected, revision, data } = mutation.parse(req.body)
      if (page !== expected) throw new PluginError("请重新打开市场管理页", 403)
      if (action === "inspect") {
        const preview = plugins.inspect(archive.parse(data))
        if (preview.manifest.kind === "octop") throw new PluginError("请直接管理已有的 Octop 工具")
        return preview
      }
      if (action === "publish") {
        const input = upload.parse(data)
        plugins.publish(revision, input.archive, input.digest)
      } else if (action === "listing") {
        const { id, listed } = z.strictObject({ id: common.id, listed: z.boolean() }).parse(data)
        plugins.market.setListed(revision, id, listed)
      } else throw new PluginError("操作不可用")
    }
    return { page, ...plugins.market.management() }
  }
  function route(method: "GET" | "POST" | "PUT" | "DELETE", path: string, action: string) {
    app.route({
      method,
      url: root + path,
      bodyLimit: 360000,
      errorHandler(error, _req, reply) {
        reply.header("cache-control", "no-store")
        if (error instanceof PluginError)
          return reply.code(error.status).send({ error: error.message, code: error.code, path: error.path })
        const status = (error as { statusCode?: number }).statusCode
        if (error instanceof z.ZodError)
          return reply.code(400).send({
            error: "请检查插件文件大小和输入格式",
            code: "invalid_input",
            path:
              error.issues[0]?.path
                .filter(
                  (k) =>
                    typeof k === "number" ||
                    ["revision", "page", "data", "selected", "credentials", "values"].includes(String(k)),
                )
                .join(".") || "data",
          })
        if (status === 400 || status === 413 || status === 415)
          return reply.code(status ?? 400).send({ error: "请检查插件文件大小和输入格式" })
        return reply.code(503).send({ error: "插件暂时不可用，请刷新重试" })
      },
      async handler(req, reply) {
        reply.header("cache-control", "no-store")
        if (action === "download") {
          const admin = path.startsWith("/management/")
          const user = admin ? session(req, "admin").user : session(req, "user").user
          const { version } = z.strictObject({ version: common.version }).parse(req.query)
          const { id } = z.strictObject({ id: z.string() }).parse(req.params)
          let bytes: Buffer, name: string
          if (admin || path.startsWith("/market/")) {
            name = common.id.parse(id)
            bytes = plugins.market.download(name, version, admin ? "admin" : "member")
          } else {
            const item = instance(plugins.read(plugins.member(user.id)), z.uuid().parse(id))
            name = details(item).id
            bytes = plugins.download(item, version)
          }
          return reply
            .type("application/zip")
            .header("content-disposition", `attachment; filename="${name}-${version}.zip"`)
            .header("x-content-type-options", "nosniff")
            .send(bytes)
        }
        if (path.startsWith("/management")) return manageMarket(req, action)
        const { member, page } = requireMember(req)
        const { id } = req.params as { id?: string }
        if (
          (!plugins.visible.debug && ["preview", "query", "decision", "tools"].includes(action)) ||
          (!plugins.visible.history && ["calls", "call", "clear"].includes(action))
        )
          throw new PluginError("功能未开放", 404)
        const doc = plugins.read(member)
        // Look up listing status once per response. A broken catalog should
        // hide market downloads without blocking local management or export.
        let listed: Set<string> | undefined
        function downloadable(source: string, id: string) {
          if (source !== "market") return source === "personal"
          if (!listed) {
            try {
              listed = new Set(plugins.market.list().map((entry) => entry.id))
            } catch {
              listed = new Set()
            }
          }
          return listed.has(id)
        }
        const list = () => ({
          visible: plugins.visible,
          username: req.authUser!.username,
          revision: doc.revision,
          page,
          items: doc.items.map((i) => {
            const v = plugins.view(member, i)
            const canDownload = downloadable(v.source, v.manifest.id)
            if (!("target" in v.manifest)) return { ...v, canDownload }
            const { name, version, kind, description, id, group } = v.manifest
            return {
              id: v.id,
              canDownload,
              source: v.source,
              status: v.status,
              enabled: v.enabled,
              canEnable: v.canEnable,
              manifest: { name, version, kind, description, id, group },
            }
          }),
        })
        if (action === "calls" || action === "call") {
          const { cursor, ...filter } = filters.parse(req.query)
          const callId = (req.params as { callId?: string }).callId ?? filter.callId
          if (filter.installation) instance(doc, filter.installation)
          const record = plugins.calls.read(member)
          const rows = record.rows.filter(
            (e) =>
              doc.items.some((i) => i.id === e.installation) &&
              (!callId || e.id === callId) &&
              (!filter.installation || e.installation === filter.installation) &&
              (!filter.status || e.status === filter.status) &&
              (!filter.tool || e.tool === filter.tool) &&
              (!filter.source || e.source === filter.source) &&
              (!filter.since || e.time >= filter.since),
          )
          if (callId && !rows.length) throw new PluginError("调用记录不存在", 404)
          if (action === "call") return { item: publicCall(rows[0]!) }
          const sign = (offset: number) =>
            offset +
            "." +
            createHmac("sha256", key)
              .update(JSON.stringify([page, member.owner, filter, record.revision, offset]))
              .digest("hex")
          const offset = cursor ? Number(cursor.split(".")[0]) : 0
          if (cursor && sign(offset) !== cursor) throw new PluginError("记录已变化，请刷新", 409)
          return {
            page,
            rows: rows.slice(offset, offset + 20).map(publicCall),
            callRevision: record.revision,
            next: offset + 20 < rows.length ? sign(offset + 20) : undefined,
          }
        }
        if (action === "market")
          return {
            page,
            revision: doc.revision,
            entries: plugins.market.list(),
          }
        if (action === "tools") {
          const item = plugins.view(member, instance(doc, id!))
          if (!("target" in item.manifest)) throw new PluginError("仅 HTTP 插件支持调试")
          return {
            tools: item.manifest.tools
              .filter((t) => item.selected.includes(t.name))
              .map(({ name, inputs, effect, description }) => ({ name, inputs, effect, description })),
            enabled: item.enabled,
            status: item.status,
          }
        }
        const detail = (item: ReturnType<typeof instance>) => ({
          ...plugins.view(member, item),
          versions: plugins.versions(item),
        })
        if (method === "GET") return id ? { page, revision: doc.revision, item: detail(instance(doc, id)) } : list()
        const { page: expected, revision, data } = mutation.parse(req.body)
        const valid = () => {
          if (requireMember(req).page !== expected) throw new PluginError("登录账号已变化，请重新打开页面", 403)
        }
        valid()
        if (id) instance(doc, id)
        if (doc.revision !== revision) throw new PluginError("插件已更新，请刷新后重试", 409)
        if (action === "clear") {
          const value = z.strictObject({ installation: z.uuid().optional(), callRevision: z.int() }).parse(data)
          if (value.installation) instance(doc, value.installation)
          plugins.calls.clear(member, value.callRevision, value.installation)
          return { ok: true }
        }
        if (["query", "preview", "decision"].includes(action)) {
          const controller = new AbortController()
          const close = () => controller.abort()
          reply.raw.once("close", close)
          try {
            return await debug.run(action, member, instance(doc, id!), revision, page, data, valid, controller.signal)
          } finally {
            reply.raw.off("close", close)
          }
        }
        if (action === "inspect") return plugins.inspect(archive.parse(data))
        let notice: string | undefined, installed: string | undefined
        if (!id) installed = plugins.install(member, doc, install.parse(data))
        else {
          const item = instance(doc, id)
          switch (action) {
            case "addVersion":
              plugins.addVersion(member, doc, item, upload.parse(data))
              installed = item.id
              break
            case "switchVersion":
              plugins.switchVersion(member, doc, item, common.version.parse(data))
              break
            case "check":
              notice = await plugins.check(member, doc, item, valid)
              break
            case "config":
              plugins.config(member, doc, item, configSchema.parse(data))
              break
            case "enabled":
              plugins.toggle(member, doc, item, z.boolean().parse(data))
              break
            case "remove":
              plugins.remove(member, doc, item)
              break
            default:
              throw new PluginError("操作不可用")
          }
        }
        const current = doc.items.find((i) => i.id === (installed ?? id))
        return { ...list(), notice, installed, item: current ? detail(current) : undefined }
      },
    })
  }
  route("GET", "/management/:id/download", "download")
  route("GET", "/market/:id/download", "download")
  route("GET", "/:id/download", "download")
  route("GET", "/management", "catalog")
  route("POST", "/management/inspect", "inspect")
  route("POST", "/management", "publish")
  route("PUT", "/management", "listing")
  route("PUT", "/:id/versions", "addVersion")
  route("PUT", "/:id/version", "switchVersion")
  route("GET", "/market", "market")
  route("GET", "/calls", "calls")
  route("GET", "/calls/:callId", "call")
  route("DELETE", "/calls", "clear")
  route("GET", "/:id/tools", "tools")
  for (const name of ["preview", "query", "decision"]) route("POST", "/:id/debug/" + name, name)
  route("GET", "", "list")
  route("GET", "/:id", "detail")
  route("POST", "/inspect", "inspect")
  route("POST", "", "install")
  route("POST", "/:id/check", "check")
  route("PUT", "/:id/config", "config")
  route("PUT", "/:id/enabled", "enabled")
  route("DELETE", "/:id", "remove")
}
