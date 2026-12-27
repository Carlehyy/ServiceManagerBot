import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import { eligibleMemories, items } from "./memory.js"

export const indexState = z.strictObject({
  bank: z.uuid(),
  generation: z.uuid(),
  enabled: z.boolean(),
})
type State = z.infer<typeof indexState>
type Store = Parameters<typeof items>[0] & { index?: State }
type Config = { origin: string; key?: string; mode: "shadow" | "recall" }
export function configuration(env: NodeJS.ProcessEnv = process.env): Config | undefined {
  try {
    const url = new URL(env.SMBOT_HINDSIGHT_URL ?? "")
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return
    const loopback = ["127.0.0.1", "[::1]"].includes(url.hostname)
    const key = env.SMBOT_HINDSIGHT_API_KEY?.trim()
    if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return
    if (!loopback && !key) return
    const mode = env.SMBOT_HINDSIGHT_MODE ?? "shadow"
    if (mode === "shadow" || mode === "recall") return { origin: url.origin, key, mode }
  } catch {
    /* No usable service. Local memory remains authoritative. */
  }
}

export function configureIndex(store: Store, enabled: boolean) {
  if (store.index?.enabled === enabled || (!enabled && !store.index)) return
  store.index = { enabled, bank: store.index?.bank ?? randomUUID(), generation: randomUUID() }
}

// An index generation contains at most 64 short records. A new generation
// invalidates all old IDs immediately, including late writes from a failed sync.
export function projection(store: Store) {
  const index = store.index
  if (!index) return
  const records = new Map<string, string>()
  if (index.enabled) {
    for (const item of items(store)) {
      if (item.paused) continue
      const digest = createHash("sha256").update(index.generation).update(item.text).digest("hex")
      records.set("pref-" + digest, item.text)
    }
  }
  return { ...index, records }
}
type Projection = NonNullable<ReturnType<typeof projection>>
const list = z.object({
  items: z.array(z.object({ id: z.string(), memory_unit_count: z.number().optional() })).max(128),
})
const recalled = z.object({ results: z.array(z.object({ document_id: z.string().nullish() })).max(256) })
const retained = z.object({ success: z.literal(true), items_count: z.number() })

export class Hindsight {
  private running = new Map<
    string,
    { latest: Projection; retry?: NodeJS.Timeout; busy: boolean; synced?: string; at?: number }
  >()
  private stop = new AbortController()
  constructor(
    readonly config: Config | undefined,
    private fetcher: typeof fetch = fetch,
  ) {}

  close() {
    this.stop.abort()
    for (const job of this.running.values()) clearTimeout(job.retry)
    this.running.clear()
  }
  status(index?: State) {
    if (!index) return this.config ? "available" : "off"
    if (!this.config) return "offline"
    const job = this.running.get(index.bank)
    if (job?.synced !== index.generation) return job?.retry ? "offline" : "syncing"
    return index.enabled ? this.config.mode : "available"
  }
  private async call(bank: string, path: string, method: string, data?: unknown, signal?: AbortSignal) {
    const config = this.config!
    const response = await this.fetcher(config.origin + "/v1/default/banks/smb-" + bank + path, {
      method,
      redirect: "error",
      headers: {
        "content-type": "application/json",
        ...(config.key ? { authorization: "Bearer " + config.key } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.any([this.stop.signal, signal ?? AbortSignal.timeout(10000)]),
    })
    if (method === "DELETE" && response.status === 404) {
      await response.body?.cancel()
      return
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error("index_unavailable")
    }
    const parts: Buffer[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 512 * 1024) throw Error("index_response_limit")
      parts.push(Buffer.from(chunk))
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown
  }

  // Reconcile only our dedicated bank. The persisted projection is the outbox:
  // after restart, opening the workspace reconciles it even if no new edits arrive.
  async reconcile(p: Projection, current: () => boolean = () => true) {
    await this.call(p.bank, "", "PUT", {
      retain_extraction_mode: "chunks",
      enable_observations: false,
      enable_graph_retrieval: false,
      enable_temporal_retrieval: false,
    })
    const existing = list.parse(await this.call(p.bank, "/documents?limit=128", "GET")).items
    const indexed = new Set<string>()
    for (const doc of existing) {
      if (!current()) return
      if (p.records.has(doc.id) && doc.memory_unit_count !== 0) indexed.add(doc.id)
      else if (/^pref-[a-f0-9]{64}$/.test(doc.id)) await this.call(p.bank, "/documents/" + doc.id, "DELETE")
    }
    const pending = [...p.records]
      .filter(([id]) => !indexed.has(id))
      .map(([document_id, content]) => ({
        document_id,
        content,
        tags: ["preference"],
        update_mode: "replace",
        resolve_entities: false,
      }))
    if (pending.length && current()) {
      const result = retained.parse(await this.call(p.bank, "/memories", "POST", { items: pending, async: false }))
      if (result.items_count !== pending.length) throw Error("partial_index")
    }
    if (existing.length >= 128) throw Error("index_cleanup_pending")
  }
  sync(store: Store) {
    if (!this.config || !store.index || this.stop.signal.aborted) return
    const p = projection(store)!
    const job: NonNullable<ReturnType<typeof this.running.get>> = this.running.get(p.bank) ?? { latest: p, busy: false }
    const changed = p.generation !== job.latest.generation
    if (!changed && (job.busy || job.retry || (job.synced === p.generation && Date.now() - (job.at ?? 0) < 60000)))
      return
    job.latest = p
    this.running.set(p.bank, job)
    if (job.busy) return
    const run = async () => {
      clearTimeout(job.retry)
      job.retry = undefined
      job.busy = true
      const target = job.latest
      try {
        await this.reconcile(target, () => job.latest === target)
        job.synced = target.generation
        job.at = Date.now()
      } catch {
        job.synced = undefined
        if (!this.stop.signal.aborted && job.latest === target) job.retry = setTimeout(() => void run(), 30000).unref()
      } finally {
        job.busy = false
        if (!this.stop.signal.aborted && job.latest !== target) void run()
        else if (!job.retry) target.records.clear()
      }
    }
    void run()
  }

  async recall(store: Store, input: string, signal: AbortSignal, task?: string) {
    const local = { source: "local" as const, hits: [] as string[] }
    if (!this.config || !store.index?.enabled) return local
    // Evaluate scope and overrides locally on the full request. Only the
    // short question prefix can leave this process, never the follow-up.
    const context = [input, task].filter(Boolean).join(" ")
    if (!eligibleMemories(store, context).length) return local
    const query = input.split(/[：:\n]/u, 1)[0]!.trim()
    if (!query || /口令|密码|密钥|令牌|token|password|secret|https?:|@/iu.test(query)) return local
    const p = projection(store)!
    try {
      const data = recalled.parse(
        await this.call(
          p.bank,
          "/memories/recall",
          "POST",
          {
            query: query.slice(0, 256),
            budget: "low",
            max_tokens: 1024,
            types: ["world", "experience"],
            tags: ["preference"],
            tags_match: "all_strict",
          },
          AbortSignal.any([signal, AbortSignal.timeout(300)]),
        ),
      )
      const hits = [
        ...new Set(
          data.results.flatMap((row) => {
            const text = row.document_id && p.records.get(row.document_id)
            return text ? [text] : []
          }),
        ),
      ].slice(0, 5)
      return { source: this.config.mode, hits }
    } catch {
      return { source: "fallback" as const, hits: [] as string[] }
    }
  }
}
