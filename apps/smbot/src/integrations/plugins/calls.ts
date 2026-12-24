import { releases } from "./octop.js"
import { hash } from "./http-targets.js"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { AccountStorage } from "../../config/account-storage.js"
import { TurnError, type Provider, type Scope } from "../../personal-assistant/registry.js"
import { PluginError } from "./archive.js"
import type { Identity, Installation } from "./service.js"

const session = randomUUID()
const duration = 7 * 86400000
const state = z.enum(["running", "pending", "ok", "failed", "unknown", "cancelled", "revoked", "expired"])
const event = z.strictObject({
  id: z.uuid(),
  installation: z.uuid(),
  version: z.string().max(32),
  tool: z.string().max(64),
  source: z.enum(["assistant", "debug", "check"]),
  effect: z.enum(["read", "write"]),
  status: state,
  time: z.int(),
  ms: z.int(),
  code: z.string().max(48).optional(),
  count: z.int().optional(),
  truncated: z.boolean().optional(),
  room: z.uuid().optional(),
  requestId: z.uuid().optional(),
  fields: z.array(z.string().max(50)).max(16),
  process: z.uuid(),
  grant: z.string().optional(),
})
export type Call = z.infer<typeof event>
const journal = z.strictObject({ owner: z.string(), revision: z.int(), rows: z.array(event) })
const claims = z.strictObject({
  owner: z.string(),
  entries: z.array(
    z.strictObject({
      id: z.uuid(),
      expires: z.int(),
      binding: z.string(),
      process: z.uuid(),
      status: z.enum(["claimed", "ok", "failed", "unknown"]),
    }),
  ),
})
const terminal = (e: Call) => e.status !== "running" && e.status !== "pending"
const trim = (rows: Call[]) => {
  let ended = 0
  return rows.filter((e) => !terminal(e) || (Date.now() - e.time < duration && ++ended <= 300))
}
export function publicCall(e: Call) {
  const { process, grant, ...summary } = e
  return summary
}
export type CallSummary = ReturnType<typeof publicCall>
export class CallJournal {
  private records: AccountStorage
  private locks: AccountStorage
  constructor(dir: string) {
    this.records = new AccountStorage(dir + "-calls", "personal-plugin-calls")
    this.locks = new AccountStorage(dir + "-claims", "personal-plugin-claims")
  }
  // Reservations are never deleted by the history clear command. A process
  // restart cannot make an accepted plan valid again, even if delivery failed.
  claim(m: Identity, id: string, expires: number, binding: string) {
    const prior = claims.parse(this.locks.read(m.id) ?? { owner: m.owner, entries: [] })
    const now = Date.now()
    for (const entry of prior.entries)
      if (entry.process !== session && entry.status === "claimed") entry.status = "unknown"
    prior.entries = prior.entries.filter((x) => x.expires >= now)
    if (
      prior.owner !== m.owner ||
      expires < now ||
      prior.entries.length >= 1024 ||
      prior.entries.some((x) => x.id === id)
    )
      throw new TurnError("确认已失效或已处理，请勿重复提交。")
    prior.entries.push({ id, expires, binding, process: session, status: "claimed" })
    this.locks.write(m.id, claims.parse(prior))
  }
  private finish(m: Identity, id: string, status: "ok" | "failed" | "unknown") {
    const d = claims.parse(this.locks.read(m.id))
    const entry = d.entries.find((e) => e.id === id)
    if (d.owner === m.owner && entry) {
      entry.status = status
      this.locks.write(m.id, d)
    }
  }
  private persist(m: Identity, d: z.infer<typeof journal>) {
    d.revision++
    d.rows = trim(d.rows)
    while (Buffer.byteLength(JSON.stringify(d)) > 1048576) {
      let last = d.rows.length - 1
      while (last >= 0 && !terminal(d.rows[last]!)) last--
      if (last < 0) break
      d.rows.splice(last, 1)
    }
    if (Buffer.byteLength(JSON.stringify(d)) > 1048576) throw new PluginError("调用记录空间不足", 503)
    this.records.write(m.id, journal.parse(d))
  }
  read(m: Identity) {
    const d = journal.parse(this.records.read(m.id) ?? { owner: m.owner, revision: 0, rows: [] })
    if (d.owner !== m.owner) throw new PluginError("账号已变化", 403)
    let changed = false
    for (const e of d.rows) {
      if (e.status === "running" && e.process !== session) {
        e.status = e.effect === "write" ? "unknown" : "failed"
        changed = true
      }
      if (
        e.status === "pending" &&
        (Date.now() - e.time >= 600000 || (e.source === "debug" && e.process !== session))
      ) {
        e.status = "expired"
        changed = true
      }
    }
    const kept = trim(d.rows)
    if (changed || kept.length !== d.rows.length) {
      d.rows = kept
      this.persist(m, d)
    }
    return d
  }
  clear(m: Identity, revision: number, id?: string) {
    const d = this.read(m)
    if (d.revision !== revision) throw new PluginError("调用记录已更新，请刷新", 409)
    d.rows = d.rows.filter((e) => !terminal(e) || (id && e.installation !== id))
    this.persist(m, d)
  }
  revoke(m: Identity, id: string, remove = false) {
    const d = this.read(m)
    if (!d.rows.some((e) => e.installation === id)) return
    if (remove) d.rows = d.rows.filter((e) => e.installation !== id)
    else
      for (const e of d.rows)
        if (e.installation === id && e.source !== "check" && !terminal(e))
          e.status = e.status === "running" && e.effect === "write" ? "unknown" : "revoked"
    this.persist(m, d)
  }
  forget(m: Identity, room: string) {
    const d = this.read(m)
    for (const e of d.rows)
      if (e.room === room) {
        delete e.room
        delete e.requestId
        if (e.status === "pending") e.status = "cancelled"
      }
    this.persist(m, d)
  }
  begin(
    m: Identity,
    item: Installation,
    tool: string,
    source: Call["source"],
    effect: Call["effect"],
    opts: { scope?: Scope; args?: Record<string, unknown>; pending?: string } = {},
  ) {
    const id = opts.pending ?? randomUUID()
    const d = this.read(m)
    if (d.rows.filter((r) => !terminal(r)).length >= 80) throw new TurnError("待处理的插件操作过多。")
    const version =
      typeof item.manifest === "string"
        ? (releases.find((r) => r.manifest.id === item.manifest)?.manifest.version ?? "builtin")
        : item.manifest.version
    d.rows.unshift({
      id,
      tool,
      version,
      source,
      effect,
      installation: item.id,
      time: Date.now(),
      ms: 0,
      status: opts.pending ? "pending" : "running",
      process: session,
      grant: item.grant?.version,
      room: opts.scope?.room,
      requestId: opts.scope?.requestId,
      fields: Object.keys(opts.args ?? {})
        .filter((k) => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k) && !/token|key|secret|password/i.test(k))
        .slice(0, 16),
    })
    this.persist(m, d)
    return id
  }
  change(m: Identity, id: string, status: Call["status"], code?: string, result?: string) {
    const d = this.read(m),
      e = d.rows.find((x) => x.id === id)
    if (!e || terminal(e)) return
    e.status = status
    e.code = code
    if (status === "running") {
      e.process = session
      e.time = Date.now()
    }
    e.ms = Math.max(0, Date.now() - e.time)
    if (result && e.effect === "read")
      try {
        const data = JSON.parse(result)
        if (Array.isArray(data?.items)) {
          e.count = data.items.length
          e.truncated = !!(data.truncated || data.hasNext)
        }
      } catch {
        /* no result text is retained */
      }
    this.persist(m, d)
  }
  safely(action: () => void) {
    try {
      action()
    } catch {
      /* Never fall back to shared logs or retry a business operation. */
    }
  }
  wrap(m: Identity, item: Installation, scope: Scope, provider: Provider): Provider {
    const source = scope.source ?? "assistant"
    const local = (key: string) => key.slice(provider.id.length + 2)
    return {
      ...provider,
      tools: provider.tools.map((t) =>
        t.effect === "write"
          ? t
          : {
              ...t,
              execute: async (args, prior) => {
                let id: string | undefined
                this.safely(() => {
                  id = this.begin(m, item, local(t.name), source, "read", { scope, args })
                })
                if (id) scope.onCall?.(id)
                try {
                  const result = await t.execute(args, prior)
                  scope.check()
                  if (id) this.safely(() => this.change(m, id!, "ok", undefined, result))
                  return result
                } catch (e) {
                  if (id) this.safely(() => this.change(m, id!, "failed", errorCode(e)))
                  throw e
                }
              },
            },
      ),
      prepared: (id, tool, args) => this.begin(m, item, local(tool), source, "write", { scope, args, pending: id }),
      commit:
        provider.commit &&
        (async (plan, checkpoint) => {
          scope.check()
          this.claim(m, plan.id, plan.expires, hash([source, plan.steps.map((s) => s.binding)]))
          this.safely(() => this.change(m, plan.id, "running"))
          try {
            const result = await provider.commit!(plan, checkpoint)
            const status = result.includes("待核实") ? "unknown" : result.includes("未受理") ? "failed" : "ok"
            this.safely(() => this.finish(m, plan.id, status))
            this.safely(() => this.change(m, plan.id, status))
            return result
          } catch (e) {
            this.safely(() => this.finish(m, plan.id, e instanceof TurnError ? "failed" : "unknown"))
            this.safely(() => this.change(m, plan.id, e instanceof TurnError ? "failed" : "unknown", errorCode(e)))
            throw e
          }
        }),
    }
  }
}
export function errorCode(e: unknown) {
  return e instanceof TurnError && "code" in e && typeof e.code === "string" && /^[a-z_]{1,48}$/.test(e.code)
    ? e.code
    : "operation_failed"
}
