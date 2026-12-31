import { join } from "node:path"
import { readdirSync, statSync } from "node:fs"
import { setImmediate as yieldTurn } from "node:timers/promises"
import {
  alerts,
  automation,
  batch,
  budget,
  due,
  enrolled,
  failureCode,
  failureMessage,
  mergeItems,
} from "./automatic.js"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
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
  auto: automation.optional(),
  unread: z.array(key).max(2).default([]),
})
const command = z.strictObject({
  username: z.string(),
  revision,
  modelKey: key,
  selection: z.array(key).min(1).max(80),
})

type Snapshot = z.infer<typeof snapshot>
type Choice = ReturnType<typeof choices>[number]
const identity = (m: Choice) => fingerprint([m.p.id, m.p.endpoint, m.p.protocol, m.m.name, m.m.apiMode])
const setting = z.strictObject({
  action: z.literal("auto"),
  username: z.string(),
  revision,
  modelKey: key,
  model: key.nullable(),
})
const seen = z.strictObject({ action: z.literal("seen"), username: z.string(), revision })

function assistantMessages(dir: string, id: number, owner: string) {
  const doc = storedSpace.optional().parse(new ModelStorage(dir).read(id))
  if (!doc) return { rows: [], baseline: [], active: false }
  if (doc.version !== 2 || doc.owner !== owner) return
  const baseline = (doc.completed ?? []).map(fingerprint)
  if (doc.run) baseline.push(fingerprint(doc.run.id))
  const history = new History(dir, id)
  const rows: Sample[] = []
  const rooms = [...doc.rooms.slice(0, 12), ...(doc.archive ?? []).slice(0, 2).map((r) => history.archived(r))]
  let pages = 4
  for (const room of rooms) {
    const add = (messages: typeof room.messages) => {
      for (let i = messages.length - 1; i >= 0 && rows.length < 120; i--) {
        const m = messages[i]!
        if (m.role !== "user" || m.preference) continue
        const request = messages[i + 1]?.requestId
        rows.push({
          source: "超级助理",
          room: room.id,
          text: m.text,
          id: fingerprint(["assistant", room.id, m.text]),
          request: request && doc.completed?.includes(request) ? fingerprint(request) : undefined,
        })
      }
    }
    add(room.messages)
    if (room.pages && pages > 0 && rows.length < 120) {
      pages--
      add(history.page(room, room.pages))
    }
    if (rows.length >= 120) break
  }
  return { rows, baseline, active: !!doc.run }
}

export function registerPortrait(
  app: FastifyInstance,
  base: string,
  auth: AuthService,
  mode: DataMode,
  digital: Pick<DigitalEmployeeRuntime, "portraitMessages"> & {
    store?: Pick<DigitalEmployeeRuntime["store"], "portraitActivity">
  },
  access?: AssistantAccess,
  previewFetch?: typeof fetch,
) {
  const directory = runtimeDataPath(base, "userPortrait", mode)
  const storage = new AccountStorage(directory, "user-portrait")
  const models = new ModelStorage(runtimeDataPath(base, "modelConfig", mode))
  const dir = runtimeDataPath(base, "personalAssistant", mode)
  const busy = new Map<number, AbortController>()
  // Skip opening chat files when neither source changed. A hint is never used
  // to grant access or as an enrollment boundary. Periodically recheck anyway.
  const idle = new Map<number, { hint: string; until: number }>()
  const hint = (id: number) => {
    const info = statSync(join(dir, String(id) + ".enc"), { throwIfNoEntry: false })
    return fingerprint([digital.store?.portraitActivity(id), info?.mtimeMs, info?.size])
  }
  const read = (id: number, owner: string) => {
    const doc = snapshot.parse(storage.read(id) ?? { owner, revision: 0, generatedAt: 0, items: [], selection: [] })
    if (doc.owner !== owner) throw Error("owner_changed")
    return doc
  }
  const save = (id: number, doc: Snapshot) => storage.write(id, snapshot.parse(doc))
  const config = (id: number) => documentSchema.parse(models.read(id) ?? { version: 1, revision: 0, providers: [] })
  const sources = (id: number, owner: string) => {
    const assistant = access?.allows(id) ? assistantMessages(dir, id, owner) : undefined
    const employees = (digital.portraitMessages?.(id) ?? []).map((m) => ({
      ...m,
      source: "数字员工" as const,
      id: fingerprint(["employee", m.id, m.text]),
    }))
    return { rows: sample(employees, assistant?.rows ?? []), baseline: assistant?.baseline, active: assistant?.active }
  }
  const visible = (doc: Snapshot, rows: Sample[]) => {
    const ids = new Set(rows.map((s) => s.id))
    return doc.items.filter((item) => item.refs.every((ref) => ids.has(ref)))
  }

  async function analyze(
    id: number,
    doc: Snapshot,
    model: Choice,
    version: number,
    selected: Sample[],
    mode: { token: string } | { fresh: Set<string> },
  ) {
    const controller = new AbortController()
    busy.set(id, controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90000)])
    const manual = "token" in mode
    const check = () => {
      signal.throwIfAborted()
      if (
        (manual && auth.userBySession(mode.token)?.id !== id) ||
        auth.pluginIdentity(id)?.owner !== doc.owner ||
        config(id).revision !== version
      )
        throw Error("stale")
      const saved = read(id, doc.owner)
      if (saved.revision !== doc.revision || (!manual && saved.auto?.model !== identity(model))) throw Error("stale")
      const { rows } = sources(id, doc.owner)
      if (!selected.every((s) => rows.some((r) => s.id === r.id))) throw Error("stale")
      return { saved, rows }
    }
    try {
      const items = await generate(
        selected,
        async (system, data, task) => {
          check()
          const choice = manual
            ? model
            : { ...model, m: { ...model.m, maxTokens: Math.min(3072, model.m.maxTokens ?? 3072) } }
          return extractMethod(choice, system, data, signal, previewFetch, task)
        },
        manual ? undefined : mode.fresh,
      )
      const { saved, rows } = check()
      if (manual && saved.auto?.model && items.length) {
        // A successful manual pass also covers selected post-enrollment messages.
        const covered = enrolled(selected, saved.auto).map((s) => s.id)
        saved.auto.processed = [...new Set([...saved.auto.processed, ...covered])].slice(-512)
        if (!batch(rows, saved.auto).fresh.size) delete saved.auto.pending
      }
      if (!manual && saved.auto) {
        saved.auto.processed = [...new Set([...saved.auto.processed, ...mode.fresh])].slice(-512)
        delete saved.auto.pending
        delete saved.auto.failed
        delete saved.auto.reason
      }
      if (!items.length) {
        if (!manual) save(id, saved)
        return
      }
      const update = manual ? { items, unread: [] } : mergeItems(visible(saved, rows), items, saved.unread)
      const next = {
        ...saved,
        ...update,
        revision: saved.revision + 1,
        generatedAt: Date.now(),
        selection: selected.map((s) => s.id),
      }
      save(id, next)
      return { next, rows }
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      busy.delete(id)
    }
  }

  // Persist the budget before any network request. Neither retries, changing the
  // chosen model nor a process restart may bypass the rolling per-member limit.
  async function inspect(id: number, now: number) {
    if (busy.has(id) || busy.size >= 3) return
    const owner = auth.pluginIdentity(id)?.owner
    if (!owner) return
    const doc = read(id, owner)
    const auto = doc.auto
    if (!auto?.model || budget(auto, now).next > now) return
    const stamp = hint(id)
    const last = idle.get(id)
    if (last && last.until > now && last.hint === stamp) return
    const settings = config(id)
    const model = choices(settings).find((m) => identity(m) === auto.model)
    if (!model) return
    const { rows, baseline, active } = sources(id, owner)
    if (active) return
    if (!auto.baseline && baseline) {
      auto.baseline = baseline
      save(id, doc)
    }
    const { selected, fresh } = batch(rows, auto)
    if (!fresh.size) {
      idle.set(id, { hint: stamp, until: now + 600000 })
      if (auto.pending !== undefined) {
        delete auto.pending
        save(id, doc)
      }
      return
    }
    if (fresh.size === 1)
      idle.set(id, { hint: stamp, until: Math.min(now + 600000, (auto.pending ?? now) + 6 * 3600000) })
    if (auto.pending === undefined) {
      auto.pending = now
      save(id, doc)
      return
    }
    if (!due(auto, fresh.size, now)) return
    auto.attempts = [...budget(auto, now).attempts, now]
    save(id, doc)
    try {
      await analyze(id, doc, model, settings.revision, selected, { fresh })
    } catch (error) {
      if (closed) return
      const latest = read(id, owner)
      if (latest.revision === doc.revision && latest.auto?.model === auto.model) {
        latest.auto!.failed = true
        latest.auto!.reason = failureCode(error)
        latest.revision++
        save(id, latest)
      }
    }
  }

  // One low-priority sweep at a time. Chat has no dependency on this timer.
  let running = false,
    closed = false
  async function sweep(now = Date.now()) {
    if (running || closed) return
    running = true
    try {
      for (const file of readdirSync(directory)) {
        if (!/^[1-9]\d*\.enc$/.test(file)) continue
        await yieldTurn()
        if (closed) return
        try {
          await inspect(Number.parseInt(file, 10), Math.max(now, Date.now()))
        } catch {
          /* A missing key or damaged account must not block another member. */
        }
      }
    } catch {
      /* No portrait directory until the first member opts in or generates. */
    } finally {
      running = false
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  const stop = () => {
    closed = true
    idle.clear()
    clearInterval(timer)
    for (const controller of busy.values()) controller.abort()
  }
  app.addHook("onClose", async () => stop())

  app.route({
    method: ["GET", "POST"],
    url: "/api/user-portrait",
    bodyLimit: 8192,
    handler: handle,
  })
  app.get("/api/user-portrait/status", handle)
  async function handle(req: FastifyRequest, reply: FastifyReply) {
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
      const doc = read(id, owner)
      if (req.routeOptions.url === "/api/user-portrait/status") {
        const unread = !!doc.unread.length && alerts(visible(doc, sources(id, owner).rows), doc.unread).length > 0
        return { username, unread, revision: doc.revision }
      }
      const stale = () => deny(409, "发言、模型或画像已变化，请刷新后重试")
      if (req.method === "POST") {
        const ack = seen.safeParse(req.body).data
        if (ack) {
          if (ack.username !== username || ack.revision !== doc.revision) return stale()
          if (doc.unread.length) save(id, { ...doc, unread: [] })
          return { username, unread: false, revision: doc.revision }
        }
      }
      const settings = config(id)
      const available = choices(settings)
      const selectedModel = (saved: Snapshot) => available.find((m) => identity(m) === saved.auto?.model)
      const manualModel = (saved: Snapshot) =>
        saved.auto?.model ? selectedModel(saved) : (available.find((m) => m.preferred) ?? available[0])
      const binding = (saved: Snapshot) => fingerprint([owner, settings.revision, manualModel(saved)?.id])
      const { rows, baseline } = sources(id, owner)
      const view = (saved: Snapshot, current: Sample[]) => {
        const items = visible(saved, current)
        const auto = saved.auto
        const now = Date.now()
        const next = auto ? budget(auto, now).next : 0
        return {
          username,
          revision: saved.revision,
          generatedAt: saved.generatedAt,
          selection: saved.selection,
          model: manualModel(saved)?.label,
          modelKey: binding(saved),
          items,
          hidden: saved.items.length - items.length,
          choices: available.map((m) => ({ id: identity(m), label: m.label.startsWith(m.p.name + " · ") ? m.label : m.p.name + " · " + m.label })),
          auto: {
            enabled: !!auto?.model,
            model: selectedModel(saved)?.label,
            id: auto?.model,
            failed: auto?.failed,
            reason: auto?.failed ? failureMessage(auto.reason) : undefined,
            pending: !!auto?.pending,
            next: next > now ? next : 0,
          },
          unread: alerts(items, saved.unread).length > 0,
          sources: current.map(({ id, text, source }) => ({ id, text, source })),
        }
      }
      if (req.method === "GET") return view(doc, rows)
      const change = setting.safeParse(req.body).data
      const input = change ?? command.safeParse(req.body).data
      if (!input || input.username !== username || input.revision !== doc.revision || input.modelKey !== binding(doc))
        return stale()
      if ("action" in input) {
        if (input.model && !available.some((m) => identity(m) === input.model)) return stale()
        if (input.model === (doc.auto?.model ?? null)) return view(doc, rows)
        idle.delete(id)
        busy.get(id)?.abort()
        doc.auto = {
          model: input.model ?? undefined,
          since: Date.now(),
          baseline: input.model ? baseline : undefined,
          processed: [],
          attempts: doc.auto?.attempts ?? [],
        }
        doc.revision++
        save(id, doc)
        return view(doc, rows)
      }
      const model = manualModel(doc)
      if (!model) return deny(400, "请先配置可用的对话模型")
      const selected = rows.filter((s) => input.selection.includes(s.id))
      if (selected.length !== input.selection.length) return stale()
      if (busy.has(id) || busy.size >= 3) return deny(429, "正在生成画像，请稍后再试")
      const result = await analyze(id, doc, model, settings.revision, selected, { token })
      if (!result) return deny(422, "没有找到依据充分的内容，画像未更新。请尝试选择更多相关发言。")
      return view(result.next, result.rows)
    } catch (error) {
      if (req.method === "GET") return deny(503, "暂时无法读取画像，请稍后重试")
      return deny(503, "操作未完成，原画像已保留。" + failureMessage(failureCode(error)) + "。")
    }
  }
  return {
    sweep,
    stop,
    start() {
      if (!timer && !closed) timer = setInterval(() => void sweep(), 30000).unref()
    },
  }
}
