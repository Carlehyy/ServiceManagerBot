import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { resolveModelId, safeModelProvider } from "../agent/acp/presets.js"
import { ACP_MODEL_ID } from "../agent/acp/launch.js"
import type { ManagedAgent } from "../agent/acp/registry.js"
import { AcpError, ACP_ERROR, type AcpConnection } from "../agent/acp/stdio.js"

const INTERVAL = 10 * 60_000
const identifier = z.string().regex(ACP_MODEL_ID)
const level = z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/)
const snapshot = z.object({
  fetchedAt: z.int().positive(),
  defaultModel: identifier.optional(),
  compact: z.boolean().optional(),
  skills: z.array(z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,99}$/u)).max(512),
  choices: z.array(z.object({
    id: identifier,
    provider: z.string().refine(safeModelProvider).optional(),
    verifiedAt: z.int().positive().optional(),
    thought: z.object({ current: level, values: z.array(level).min(1).max(32) }).optional(),
  })).max(2048),
})
type Snapshot = z.infer<typeof snapshot>
export type ModelCatalog = {
  ids: string[]
  defaultModel?: string
  providers?: Readonly<Record<string, string>>
  skills: readonly string[]
  compact?: boolean
  thought?: AcpConnection["thought"]
}
type Source = {
  agents: () => ReadonlyMap<string, ManagedAgent>
  online: (agent: ManagedAgent) => number | undefined
  busy: (agent: ManagedAgent) => boolean
  probe: (agent: ManagedAgent, model: string | undefined, signal: AbortSignal) => Promise<ModelCatalog>
}

export function hasDirectory(agent: ManagedAgent) {
  return ["codex", "zcode", "deepseek"].includes(agent.profile.preset)
}

// The registry fingerprint includes a process-local epoch. Store only a stable digest,
// never the working directory, host configuration or raw ACP options.
function identity(agent: ManagedAgent) {
  const { ownerId, id, host, nodeGeneration, profile } = agent
  return createHash("sha256").update(JSON.stringify([ownerId, id, host.id, host.os, nodeGeneration,
    profile.preset, profile.cwd, profile.model])).digest("hex")
}

export class EmployeeModelDirectory {
  private readonly running = new Map<string, { key: string; work: Promise<Snapshot> }>()
  private readonly stop = new AbortController()
  private readonly retry = new Map<string, number>()
  private readonly connections = new Map<string, number>()
  private readonly lastAgent = new Map<string, string>()
  private readonly timer: NodeJS.Timeout

  constructor(private readonly db: DatabaseSync, private readonly source: Source) {
    db.exec("CREATE TABLE IF NOT EXISTS employee_model_directory(agent TEXT PRIMARY KEY, scope TEXT NOT NULL, body TEXT NOT NULL)")
    this.timer = setInterval(() => this.tick(), 10_000)
    this.timer.unref()
  }

  async close() {
    clearInterval(this.timer)
    this.stop.abort()
    await Promise.allSettled([...this.running.values()].map(job => job.work))
  }

  read(agent: ManagedAgent) {
    const row = this.db.prepare("SELECT body FROM employee_model_directory WHERE agent=? AND scope=?").get(agent.id, identity(agent))
    if (typeof row?.body !== "string") return
    try {
      const data = snapshot.parse(JSON.parse(row.body))
      if (data.fetchedAt > Date.now() || data.choices.some(c => (c.verifiedAt ?? 0) > Date.now() ||
        (c.thought && (!c.verifiedAt || !c.thought.values.includes(c.thought.current))))) return
      return data
    } catch { return }
  }

  // One temporary stream per host, shared by cold page reads and idle prefetch.
  async sync(agent: ManagedAgent, model?: string) {
    const host = agent.host.id
    const key = JSON.stringify([agent.id, agent.fingerprint, model])
    const pending = this.running.get(host)
    if (pending?.key === key) return pending.work
    if (pending || this.source.busy(agent)) throw new AcpError(ACP_ERROR.HOST_BUSY)
    const work = this.fetch(agent, model)
    this.running.set(host, { key, work })
    try { return await work }
    finally { this.running.delete(host) }
  }

  private async fetch(agent: ManagedAgent, model?: string) {
    const revision = this.source.online(agent)
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(25_000)])
    const result = await this.source.probe(agent, model, signal)
    signal.throwIfAborted()
    const current = this.source.agents().get(agent.id)
    if (revision !== this.source.online(agent)) throw new AcpError(ACP_ERROR.HOST_BUSY)
    if (!current || current.offline || current.fingerprint !== agent.fingerprint || identity(current) !== identity(agent))
      throw new Error("assistant_changed")
    const previous = this.read(agent)
    const changed = !model && this.connections.has(agent.id) && this.connections.get(agent.id) !== revision
    const old = new Map((changed ? [] : previous?.choices)?.map(c => [c.id, c]))
    const now = Date.now()
    const selected = model ?? result.defaultModel
    const data = snapshot.parse({
      fetchedAt: model && previous ? previous.fetchedAt : now,
      defaultModel: result.defaultModel, skills: result.skills, compact: result.compact,
      choices: result.ids.map(id => {
        const provider = result.providers && Object.hasOwn(result.providers, id) ? result.providers[id] : undefined
        if (id === selected) return { id, provider, verifiedAt: now, thought: result.thought }
        const cached = old.get(id)
        return cached && cached.provider === provider ? cached : { id, provider }
      }),
    })
    this.db.prepare("INSERT OR REPLACE INTO employee_model_directory(agent,scope,body) VALUES(?,?,?)")
      .run(agent.id, identity(agent), JSON.stringify(data))
    if (!model && revision !== undefined) this.connections.set(agent.id, revision)
    return data
  }

  // Old entries remain browseable. Only a recently verified selection can be saved without a probe.
  selection(agent: ManagedAgent, model: string | undefined) {
    const data = this.read(agent)
    if (!data || data.fetchedAt + INTERVAL <= Date.now()) return
    const ids = data.choices.map(c => c.id)
    const resolved = model && resolveModelId(agent.profile.preset, ids, model)
    const choice = data.choices.find(c => c.id === (resolved || model || data.defaultModel))
    if (choice && (!choice.verifiedAt || choice.verifiedAt + INTERVAL <= Date.now())) return
    if (model && resolved && resolved !== model) ids[ids.indexOf(resolved)] = model
    return { ids, selected: choice?.id, thought: choice?.thought }
  }

  async confirm(agent: ManagedAgent, model?: string) {
    const cached = this.selection(agent, model)
    const change = this.connections.get(agent.id)
    if (cached && (change === undefined || change === this.source.online(agent))) return cached
    const refreshed = await this.sync(agent, model)
    const selected = model ?? refreshed.defaultModel
    return { ids: refreshed.choices.map(c => c.id), thought: refreshed.choices.find(c => c.id === selected)?.thought }
  }

  private tick() {
    if (this.stop.signal.aborted) return
    try {
      const agents = this.source.agents()
      const now = Date.now()
      const hosts = new Map<string, ManagedAgent[]>()
      for (const agent of agents.values()) {
        if (agent.offline || !hasDirectory(agent)) { this.connections.delete(agent.id); continue }
        const group = hosts.get(agent.host.id) ?? []
        group.push(agent)
        hosts.set(agent.host.id, group)
      }
      for (const host of this.lastAgent.keys()) if (!hosts.has(host)) this.lastAgent.delete(host)
      for (const [host, group] of hosts) {
        if (this.running.has(host) || this.source.busy(group[0]!)) continue
        // New registrations and changes take precedence over per-model warmup.
        // Rotate siblings, otherwise a large provider can starve the other assistants.
        const start = group.findIndex(a => a.id === this.lastAgent.get(host)) + 1
        let job: { agent: ManagedAgent; id?: string } | undefined
        for (const agent of [...group.slice(start), ...group.slice(0, start)]) {
          const connected = this.source.online(agent)
          if (connected === undefined) { this.connections.delete(agent.id); continue }
          const data = this.read(agent)
          const available = (id: string) => (this.retry.get(JSON.stringify([agent.id, id])) ?? 0) <= now
          if (!data || data.fetchedAt + INTERVAL <= now || this.connections.get(agent.id) !== connected) {
            if (!available("")) continue
            job = { agent }
            break
          }
          if (job) continue
          const next = data.choices.filter(c => available(c.id) && (c.verifiedAt ?? 0) + INTERVAL <= now)
            .sort((a, b) => (a.verifiedAt ?? 0) - (b.verifiedAt ?? 0))[0]
          if (next) job = { agent, id: next.id }
        }
        if (!job) continue
        const { agent, id } = job
        this.lastAgent.set(host, agent.id)
        void this.sync(agent, id).catch(() => {
          this.retry.set(JSON.stringify([agent.id, id ?? ""]), Date.now() + 60_000)
        })
      }
      for (const [key, until] of this.retry) if (until <= now) this.retry.delete(key)
      for (const id of this.connections.keys()) if (!agents.has(id)) this.connections.delete(id)
    } catch { /* A failed registry or presence read must not start a probe. Retry on the next tick. */ }
  }
}
