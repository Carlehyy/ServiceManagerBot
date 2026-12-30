import { randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import type { DigitalEmployeeStore } from "./digital-employee-store.js"
import {
  EMPLOYEE_QUICK_INPUTS_PATH, QUICK_INPUT_CONTENT_LIMIT, QUICK_INPUT_TITLE_LIMIT,
} from "./employee-quick-input-contract.js"

const quickInputFields = {
  title: z.string().trim().min(1).max(QUICK_INPUT_TITLE_LIMIT).refine(value => !value.includes("\0")),
  content: z.string().trim().min(1).max(QUICK_INPUT_CONTENT_LIMIT).refine(value => !value.includes("\0")),
}
const storedItems = z.array(z.strictObject({ id: z.uuid(), ...quickInputFields }))
const replacement = z.strictObject({
  username: z.string(),
  revision: z.int().nonnegative(),
  items: z.array(z.strictObject({ id: z.uuid().optional(), ...quickInputFields })).refine(items => {
    const ids = items.flatMap(item => item.id ? [item.id] : [])
    return ids.length === new Set(ids).size
  }),
})

export function registerEmployeeQuickInputs(app: FastifyInstance, store: DigitalEmployeeStore,
  operator: (req: FastifyRequest, reply: FastifyReply) => { userId: number } | null) {
  const accountChanged = (reply: FastifyReply) =>
    reply.code(403).send({ error: "登录账号已切换，请刷新页面", code: "quick_inputs_account_changed" })

  app.get<{ Querystring: { username?: unknown } }>(EMPLOYEE_QUICK_INPUTS_PATH, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    if (req.query.username !== req.authUser?.username) return accountChanged(reply)

    reply.header("Cache-Control", "private, no-store")
    const row = store.db.prepare("SELECT revision, items FROM employee_quick_inputs WHERE owner_id=?").get(who.userId)
    if (!row) return { revision: 0, items: [] }
    try {
      return { revision: Number(row.revision), items: storedItems.parse(JSON.parse(String(row.items))) }
    } catch {
      return reply.code(503).send({ error: "快捷内容暂时无法读取，请稍后重试" })
    }
  })

  app.put(EMPLOYEE_QUICK_INPUTS_PATH, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const parsed = replacement.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: "快捷内容保存失败，请检查标题和正文" })
    const { username, revision } = parsed.data
    if (username !== req.authUser?.username) return accountChanged(reply)

    const items = parsed.data.items.map(item => ({ ...item, id: item.id ?? randomUUID() }))
    const data = JSON.stringify(items)
    // 整份有序清单只写一次，同一版本的两个窗口只能有一个保存成功。
    const written = revision === 0
      ? store.db.prepare("INSERT INTO employee_quick_inputs(owner_id,revision,items) VALUES(?,1,?) ON CONFLICT(owner_id) DO NOTHING").run(who.userId, data)
      : store.db.prepare("UPDATE employee_quick_inputs SET revision=revision+1,items=? WHERE owner_id=? AND revision=?").run(data, who.userId, revision)
    if (!written.changes)
      return reply.code(409).send({ error: "快捷内容已在另一处更新，请重新打开设置后再试", code: "quick_inputs_revision_conflict" })
    return reply.header("Cache-Control", "private, no-store").send({ revision: revision + 1, items })
  })
}
