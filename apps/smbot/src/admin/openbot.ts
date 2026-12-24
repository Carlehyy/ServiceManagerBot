import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { OpenBotRequest } from "../agent/acp/daemon-protocol.js"
import type { ManagedAgent } from "../agent/acp/registry.js"
import type { AdminDeps } from "./routes.js"
import type { DigitalEmployeeStore } from "./digital-employee-store.js"
import { recordAdminAudit } from "./audit.js"

const externalId = z.string().min(1).max(200).regex(/^[\w:-][\w.:-]*$/)
const bot = z.object({ id: externalId, name: z.string().trim().min(1).max(512) })
const directory = z.object({ connectionId: z.uuid(), bots: z.array(bot).max(1000) })
const stateSchema = z.object({
  connectionId: z.uuid().optional(), detected: z.boolean(), port: z.number().int(), organization: externalId,
  bots: z.array(bot.extend({ enabled: z.boolean(), hidden: z.boolean(), missing: z.boolean() })),
})
type State = z.infer<typeof stateSchema>
const base = { revision: z.string().length(64), hostId: externalId }
const input = z.discriminatedUnion("op", [
  z.strictObject({ ...base, op: z.literal("sync") }),
  z.strictObject({ ...base, op: z.literal("connect"), port: z.number().int().min(1024).max(65535), organization: externalId, key: z.string().max(4096) }),
  z.strictObject({ ...base, op: z.literal("test"), id: z.string() }),
  z.strictObject({ ...base, op: z.enum(["toggle", "hide"]), id: z.string(), value: z.boolean() }),
])
const hash = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex")
type Target = { connectionId: string; botId: string }
type OpenBotAgent = Omit<ManagedAgent, "profile"> & { openbot: Target; profile?: never }
export type EmployeeAgent = (ManagedAgent & { openbot?: never }) | OpenBotAgent

const progress = z.object({
  done: z.boolean(), text: z.string().max(512_000).optional(),
  question: z.object({ id: externalId, text: z.string().max(16000) }).optional(),
})
export class StopUnconfirmed extends Error {}
const locks = new WeakMap<DigitalEmployeeStore, Set<number>>()

/** 目录与会话映射只属于数字员工。ACP 配置、共享、文件操作和消息侧角色均不接受这些 ID。 */
export function registerOpenBot(app: FastifyInstance, deps: AdminDeps, store: DigitalEmployeeStore) {
  const registry = deps.loader.acpRegistry
  const daemon = deps.acpDaemon
  const db = store.db
  db.exec(`
    CREATE TABLE IF NOT EXISTS openbot_hosts (
      owner INTEGER NOT NULL, host TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(owner,host)
    );
    CREATE TABLE IF NOT EXISTS openbot_sessions (
      local TEXT PRIMARY KEY REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
      connection TEXT NOT NULL, remote TEXT NOT NULL, UNIQUE(connection,remote)
    );
  `)
  const busy = locks.get(store) ?? new Set<number>()
  locks.set(store, busy)

  function hosts(owner: number) {
    if (!daemon) return []
    return registry.workspace.read().hosts.filter(h => h.ownerId === owner).map(host => {
      const generation = daemon.generation(host.id)
      const row = db.prepare("SELECT state FROM openbot_hosts WHERE owner=? AND host=? AND generation=?")
        .get(host.ownerId, host.id, generation)
      const state: State = row ? stateSchema.parse(JSON.parse(String(row.state))) :
        { port: 3001, organization: "default", detected: false, bots: [] }
      // 冒号不属于 ACP 助手 ID 字符集，避免通过手工保存 ACP 工作区接管已有会话。
      const idFor = (id: string) => "ob:" + hash(host.id, host.ownerId, generation, state.connectionId, id).slice(0, 32)
      return { host, generation, state, idFor }
    })
  }
  function view(owner: number) {
    const rows = hosts(owner)
    return {
      revision: hash(rows),
      connections: rows.map(({ host, state }) => ({
        hostId: host.id, port: state.port, organization: state.organization, detected: state.detected, connected: !!state.connectionId,
      })),
      bots: rows.flatMap(({ host, state, idFor }) => state.bots.map(item => ({ ...item, id: idFor(item.id), hostId: host.id }))),
    }
  }
  function catalog(owner: number) {
    const agents = new Map<string, EmployeeAgent>(registry.catalog().agents)
    for (const { host, state, generation, idFor } of hosts(owner)) {
      if (!state.connectionId) continue
      for (const item of state.bots) {
        if (item.hidden) continue
        const id = idFor(item.id)
        const offline = !item.enabled || item.missing
        agents.set(id, {
          id, name: item.name, ownerId: host.ownerId, host, offline, nodeGeneration: generation,
          fingerprint: hash(id, offline), openbot: { connectionId: state.connectionId, botId: item.id },
        })
      }
    }
    return { agents }
  }

  function find(owner: number, id: string): EmployeeAgent | undefined {
    return id.startsWith("ob:") ? catalog(owner).agents.get(id) : registry.catalog().agents.get(id)
  }

  const path = "/api/admin/acp/openbot"
  app.get(path, async (req, reply) => {
    if (!req.authUser || req.authUser.mustChangePassword) return reply.code(403).send({ error: "请使用个人账号登录" })
    return view(req.authUser.id)
  })
  app.post(path, { bodyLimit: 8192 }, async (req, reply) => {
    if (!req.authUser || req.authUser.mustChangePassword) return reply.code(403).send({ error: "请使用个人账号登录" })
    const owner = req.authUser.id
    const parsed = input.safeParse(req.body)
    if (!parsed.success || !daemon) return reply.code(400).send({ error: "请检查 OpenBot 连接参数和 Daemon 状态" })
    const p = parsed.data
    const entry = hosts(owner).find(h => h.host.id === p.hostId)
    const absent = () => reply.code(404).send({ error: "电脑或助手不可用" })
    const changed = () => reply.code(409).send({ error: "助手状态已变化，请刷新后重试" })
    if (!entry) return absent()
    if (busy.has(owner) || p.revision !== view(owner).revision) return changed()
    busy.add(owner)
    try {
      const { state, idFor, generation } = entry
      const item = "id" in p ? state.bots.find(b => idFor(b.id) === p.id) : undefined
      if ("id" in p && !item) return absent()
      if (p.op === "toggle" && item) {
        if (p.value && (item.missing || item.hidden)) return absent()
        item.enabled = p.value
      } else if (p.op === "hide" && item) {
        item.hidden = p.value
        if (p.value) item.enabled = false
      } else if (p.op === "sync" && !state.connectionId) {
        const result = await daemon.openbot(p.hostId, { op: "probe" })
        if (result.error || typeof result.detected !== "boolean") throw Error()
        state.detected = result.detected
        state.port = result.port ?? 3001
      } else {
        const result = await daemon.openbot(p.hostId, p.op === "connect"
          ? { op: "connect", key: p.key, organization: p.organization, port: p.port } : { op: "list" })
        if (result.error) throw Error()
        const page = directory.parse(result)
        if (p.op !== "connect" && state.connectionId !== page.connectionId) throw Error()
        if (p.op === "test" && !page.bots.some(b => b.id === item?.id)) return absent()
        if (p.op === "connect") {
          state.port = p.port
          state.organization = p.organization
          if (state.connectionId !== page.connectionId) state.bots = []
          state.connectionId = page.connectionId
        }
        state.detected = true
        const remaining = new Map(page.bots.map(b => [b.id, b.name]))
        for (const b of state.bots) {
          b.missing = !remaining.has(b.id)
          if (b.missing) b.enabled = false
          b.name = remaining.get(b.id) ?? b.name
          remaining.delete(b.id)
        }
        for (const [id, name] of remaining) state.bots.push({ id, name, hidden: false, enabled: false, missing: false })
      }
      if (view(owner).revision !== p.revision) return changed()
      const serialized = JSON.stringify(stateSchema.parse(state))
      db.prepare(`INSERT INTO openbot_hosts(owner,host,generation,state) VALUES(?,?,?,?)
        ON CONFLICT(owner,host) DO UPDATE SET generation=excluded.generation,state=excluded.state
        WHERE generation<>excluded.generation OR state<>excluded.state`)
        .run(owner, p.hostId, generation, serialized)
      if (p.op !== "sync") recordAdminAudit({ baseDir: deps.baseDir, operator: req.authUser.username, category: "本机执行",
        action: "openbot-" + p.op, target: "OpenBot", scope: p.hostId, allowed: true })
      return view(owner)
    } catch {
      return reply.code(502).send({ error: "无法连接 OpenBot，请检查 Daemon 版本、端口、组织和授权后重试" })
    } finally { busy.delete(owner) }
  })

  async function run(agent: OpenBotAgent, local: string, requestId: string, text: string, signal: AbortSignal,
    partial: (value: string) => void, ask: (id: string, question: string, answer: (value: string) => Promise<void>) => void, guard?: () => void, history?: () => string) {
    const { connectionId, botId } = agent.openbot
    async function rpc(params: OpenBotRequest) {
      if (params.op !== "stop") {
        signal.throwIfAborted()
        guard?.()
        const current = find(agent.ownerId, agent.id)
        if (!current || current.offline || current.fingerprint !== agent.fingerprint) throw Error()
      }
      const result = await daemon!.openbot(agent.host.id, params)
      if (result.error) throw Error()
      return result
    }
    const row = guard ? undefined : db.prepare("SELECT remote FROM openbot_sessions WHERE local=? AND connection=?").get(local, connectionId)
    const conversationId = row ? String(row.remote) : externalId.parse(
      (await rpc({ op: "create", connectionId, botId, requestId: local })).conversationId)
    if (!row && !guard) db.prepare("INSERT INTO openbot_sessions(local,connection,remote) VALUES(?,?,?)").run(local, connectionId, conversationId)
    const target = { connectionId, conversationId }
    let previous = ""
    let questionId = ""
    signal.throwIfAborted()
    try {
      const prefix = !row && !guard ? history?.() ?? "" : ""
      await rpc({ op: "send", ...target, botId, requestId, text: prefix + text })
      for (;;) {
        const result = progress.parse(await rpc({ op: "poll", ...target, botId, requestId }))
        signal.throwIfAborted()
        if (result.done) {
          if (!result.text?.trim()) throw Error()
          return result.text
        }
        if (result.text && result.text !== previous) {
          previous = result.text
          partial(previous)
        }
        if (result.question && result.question.id !== questionId) {
          const id = result.question.id
          questionId = id
          ask(id, result.question.text, async value => { await rpc({ op: "answer", ...target, questionId: id, text: value }) })
        }
        await delay(600, undefined, { signal })
      }
    } catch (error) {
      if (signal.aborted || guard) {
        const stopped = await rpc({ op: "stop", ...target }).catch(() => null)
        if (!stopped?.done) throw new StopUnconfirmed()
      }
      throw error
    }
  }
  return { catalog, find, run }
}
