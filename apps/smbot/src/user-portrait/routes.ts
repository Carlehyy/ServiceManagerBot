import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService } from "../admin/auth.js"
import type { DigitalEmployeeRuntime } from "../admin/digital-employee.js"
import { AccountStorage } from "../config/account-storage.js"
import { documentSchema } from "../model-config/contract.js"
import { ModelStorage } from "../model-config/storage.js"
import { runtimeDataPath, type DataMode } from "../paths.js"
import { choices, extractMethod } from "../personal-assistant/agent.js"
import { History } from "../personal-assistant/history.js"
import type { AssistantAccess } from "../personal-assistant/routing.js"
import { storedSpace } from "../personal-assistant/workspace.js"
import { entry, fingerprint, generate, key, sample, type Sample } from "./insights.js"

const revision = z.int().nonnegative()
const snapshot = z.strictObject({
  owner: z.string(),
  revision,
  generatedAt: z.int(),
  items: z.array(entry).max(14),
  selection: z.array(key).max(80),
})
const command = z.strictObject({
  username: z.string(),
  revision,
  modelKey: key,
  selection: z.array(key).min(1).max(80),
})

function assistantMessages(dir: string, id: number, owner: string): Sample[] {
  const doc = storedSpace.optional().parse(new ModelStorage(dir).read(id))
  if (!doc || doc.version !== 2 || doc.owner !== owner) return []
  const history = new History(dir, id)
  const rows: Sample[] = []
  const rooms = [...doc.rooms.slice(0, 12), ...(doc.archive ?? []).slice(0, 2).map((r) => history.archived(r))]
  let pages = 4
  for (const room of rooms) {
    const add = (messages: typeof room.messages) => {
      for (let i = messages.length - 1; i >= 0 && rows.length < 120; i--) {
        const m = messages[i]!
        if (m.role !== "user" || m.preference) continue
        rows.push({ source: "超级助理", room: room.id, text: m.text, id: fingerprint(["assistant", room.id, m.text]) })
      }
    }
    add(room.messages)
    if (room.pages && pages > 0 && rows.length < 120) {
      pages--
      add(history.page(room, room.pages))
    }
    if (rows.length >= 120) break
  }
  return rows
}

export function registerPortrait(
  app: FastifyInstance,
  base: string,
  auth: AuthService,
  mode: DataMode,
  digital: Pick<DigitalEmployeeRuntime, "portraitMessages">,
  access?: AssistantAccess,
  previewFetch?: typeof fetch,
) {
  const storage = new AccountStorage(runtimeDataPath(base, "userPortrait", mode), "user-portrait")
  const models = new ModelStorage(runtimeDataPath(base, "modelConfig", mode))
  const dir = runtimeDataPath(base, "personalAssistant", mode)
  const busy = new Set<number>()
  app.route({
    method: ["GET", "POST"],
    url: "/api/user-portrait",
    bodyLimit: 8192,
    async handler(req, reply) {
      reply.header("cache-control", "no-store")
      const deny = (status: number, error: string) => reply.code(status).send({ error })
      const user = req.authUser,
        token = req.sessionToken
      if (
        !token ||
        !user ||
        user.role !== "user" ||
        user.mustChangePassword ||
        req.headers.authorization ||
        req.adminBearer ||
        !isSameOriginRequest(req)
      )
        return deny(403, "请使用个人账号登录")
      const { id, username } = user
      try {
        const owner = auth.pluginIdentity(id)?.owner
        if (!owner) return deny(403, "请重新登录")
        const read = () =>
          snapshot.parse(storage.read(id) ?? { owner, revision: 0, generatedAt: 0, items: [], selection: [] })
        const doc = read()
        if (doc.owner !== owner) return deny(403, "账号归属已变化")
        const config = () => documentSchema.parse(models.read(id) ?? { version: 1, revision: 0, providers: [] })
        const settings = config()
        const available = choices(settings)
        const model = available.find((m) => m.preferred) ?? available[0]
        const modelKey = fingerprint([owner, settings.revision, model?.id])
        const sources = () =>
          sample(
            (digital.portraitMessages?.(id) ?? []).map((m) => ({
              ...m,
              source: "数字员工",
              id: fingerprint(["employee", m.id, m.text]),
            })),
            access?.allows(id) ? assistantMessages(dir, id, owner) : [],
          )
        const rows = sources()
        const view = (saved: z.infer<typeof snapshot>, current: Sample[]) => {
          const ids = new Set(current.map((s) => s.id))
          const items = saved.items.filter((item) => item.refs.every((ref) => ids.has(ref)))
          return {
            username,
            revision: saved.revision,
            generatedAt: saved.generatedAt,
            selection: saved.selection,
            model: model?.label,
            modelKey,
            items,
            hidden: saved.items.length - items.length,
            sources: current.map(({ id, text, source }) => ({ id, text, source })),
          }
        }
        if (req.method === "GET") return view(doc, rows)
        const input = command.safeParse(req.body).data
        if (!input || input.username !== username || input.modelKey !== modelKey || input.revision !== doc.revision)
          return deny(409, "账号、模型或画像已变化，请刷新后重试")
        if (!model) return deny(400, "请先配置可用的对话模型")
        const selected = rows.filter((s) => input.selection.includes(s.id))
        const changed = () => deny(409, "发言或账号配置已变化，请刷新后重新选择")
        if (selected.length !== input.selection.length) return changed()
        if (busy.has(id) || busy.size >= 3) return deny(429, "正在生成画像，请稍后再试")
        busy.add(id)
        try {
          const valid = () =>
            auth.userBySession(token)?.id === id &&
            auth.pluginIdentity(id)?.owner === owner &&
            config().revision === settings.revision &&
            read().revision === doc.revision
          const signal = AbortSignal.timeout(90000)
          const items = await generate(selected, async (system, data, task) => {
            if (!valid()) throw Error("stale")
            if (task === "复核用户画像") {
              const visible = new Set(sources().map((s) => s.id))
              if (selected.some((s) => !visible.has(s.id))) throw Error("stale")
            }
            return extractMethod(model, system, data, signal, previewFetch, task)
          })
          if (!valid()) return changed()
          const current = sources()
          if (!selected.every((s) => current.some((row) => row.id === s.id))) return changed()
          if (!items.length) return deny(422, "没有找到依据充分的内容，画像未更新。请尝试选择更多相关发言。")
          const next = snapshot.parse({
            owner,
            revision: doc.revision + 1,
            generatedAt: Date.now(),
            items,
            selection: input.selection,
          })
          storage.write(id, next)
          return view(next, current)
        } finally {
          busy.delete(id)
        }
      } catch {
        return deny(
          503,
          req.method === "GET"
            ? "暂时无法读取画像，请稍后重试"
            : "生成或复核未完成，画像未更新。请检查模型配置或稍后重试。",
        )
      }
    },
  })
}
