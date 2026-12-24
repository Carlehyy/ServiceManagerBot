import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { EmployeeAgent } from "./openbot.js"
import type { DigitalEmployeeStore } from "./digital-employee-store.js"

const avatar = z.strictObject({
  revision: z.uuid().optional(),
  shape: z.enum(["bot", "cat", "sprout"]),
  tone: z.enum(["ocean", "iris", "rose", "leaf", "amber"]),
  // Missing keeps the existing photo, null switches back to a built-in shape.
  image: z.string().max(1400000).nullable().optional(),
})

function photo(value: string) {
  const match = /^data:image\/(png|gif|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match) return
  const data = Buffer.from(match[2]!, "base64")
  if (data.length < 12 || data.length > 1024 * 1024) return
  const type = data.subarray(0,8).toString("hex") === "89504e470d0a1a0a" ? "png"
    : data.subarray(0,3).toString("hex") === "ffd8ff" ? "jpeg"
    : /^GIF8[79]a/.test(data.toString("latin1",0,6)) ? "gif"
    : data.toString("latin1",0,4) === "RIFF" && data.toString("latin1",8,12) === "WEBP" ? "webp" : ""
  if (match[1] === type) return { type, data }
}

export function registerRoster(app: FastifyInstance, store: DigitalEmployeeStore,
  operator: (req: FastifyRequest, reply: FastifyReply) => { userId: number } | null,
  hasTitleModel: (owner: number) => boolean,
  find: (owner: number, id: string) => EmployeeAgent | undefined) {
  const base = "/api/admin/digital-employee/agents/:id"
  type Params = { id: string }
  app.patch<{ Params: Params }>(base, { bodyLimit: 1500000 }, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const agent = find(who.userId, req.params.id)
    if (!agent) return reply.code(404).send({ error: "助手不可用" })
    const body = (req.body ?? {}) as Record<string, unknown>
    if (body.smartTitle !== undefined) {
      if (typeof body.smartTitle !== "boolean" || req.authUser?.role !== "user") return reply.code(403).send({ error: "请使用成员账号" })
      if (body.smartTitle && !hasTitleModel(who.userId)) return reply.code(409).send({ error: "请先在模型配置中选择首选对话模型" })
      store.smartTitles(who.userId, agent.id, body.smartTitle)
      return { ok: true }
    }
    if (body.group !== undefined) {
      const group = z.string().max(24).regex(/^[^\x00-\x1f\x7f]*$/).safeParse(body.group)
      if (!group.success) return reply.code(400).send({ error: "分组名最多 24 个字符" })
      store.groupAgent(who.userId, agent.id, group.data.trim())
      return { ok: true }
    }
    if (typeof body.pinned === "boolean") {
      store.pinAgent(who.userId, agent.id, body.pinned)
      return { ok: true }
    }
    if (agent.ownerId !== who.userId) return reply.code(403).send({ error: "仅所有者可设置头像" })
    const parsed = avatar.safeParse(body.avatar)
    if (!parsed.success || (typeof parsed.data.image === "string" && !photo(parsed.data.image)))
      return reply.code(400).send({ error: "请选择有效头像，图片不能超过 1 MiB" })
    const { shape, tone, revision, image } = parsed.data
    const old = store.db.prepare("SELECT revision,image FROM employee_roster WHERE owner_id=? AND agent_id=?").get(who.userId, agent.id)
    if ((old?.revision ?? undefined) !== revision) return reply.code(409).send({ error: "头像已更新，请重新打开后再编辑" })
    const next = randomUUID()
    store.db.prepare(`INSERT INTO employee_roster(owner_id,agent_id,shape,tone,revision,image) VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner_id,agent_id) DO UPDATE SET shape=excluded.shape,tone=excluded.tone,revision=excluded.revision,image=excluded.image`)
      .run(who.userId, agent.id, shape, tone, next, image === undefined ? old?.image ?? null : image)
    return { revision: next }
  })
  app.get<{ Params: Params }>(base + "/avatar", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const agent = find(who.userId, req.params.id)
    const row = agent && store.db.prepare("SELECT image FROM employee_roster WHERE owner_id=? AND agent_id=?").get(agent.ownerId, agent.id)
    const image = row?.image && photo(String(row.image))
    if (!image || typeof image !== "object") return reply.code(404).send()
    return reply.header("Cache-Control","private, no-store").header("X-Content-Type-Options","nosniff").type("image/" + image.type).send(image.data)
  })
}
