import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import type { CodexSettingsRequest, CodexSettingsResult } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { ACP_MODEL_ID } from "../../smbot/src/agent/acp/launch.js"
import { personalIdentity } from "../../smbot/src/agent/acp/turn-protocol.js"
import { checkCodexOwner, personalBinding } from "./codex-session.js"
import { models, openSharedDesktop, queue, threadInfo, type DesktopClient } from "./codex-desktop.js"

const modelId = z.string().regex(ACP_MODEL_ID)
const level = z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/)
const request = z.strictObject({
  scope: z.string().regex(/^[a-f0-9]{64}$/), preset: z.literal("codex"), cwd: z.string().min(1).max(4096),
  personal: personalIdentity.optional(),
  codexOwner: z.strictObject({ conversationId: z.uuid(), agentName: z.string().min(1).max(512) }),
  at: z.int().nonnegative(), model: modelId.optional(), thought: level.optional(),
})
type Value = { at: number; model: string; thought: string }
type Watch = {
  client: DesktopClient
  threadId: string
  auth: CodexSettingsRequest
  dirty: boolean
  next: number
}
type Options = Parameters<typeof checkCodexOwner>[1] & {
  desktop?: (id: string) => Promise<DesktopClient>
  beforeUpdate?: (scope: string, client: DesktopClient, threadId: string) => Promise<void>
  serverNow?: () => number
  background?: (scope: string) => boolean
  watching?: () => boolean
  changed?: (scope: string) => void
}
const same = (a: Value, b: Value) => a.model === b.model && a.thought === b.thought

// A change hint carries only a binding hash. The platform must re-authorize the scope
// and ask for a fresh read. Never transmit native IDs, paths or thread contents.
export class CodexSettings {
  private readonly watches = new Map<string, Watch>()
  private readonly retry = new Map<string, number>()
  private readonly busy = new Set<string>()
  private readonly timer?: NodeJS.Timeout
  private stopped = false
  private readonly now: () => number
  private scanAt = 0

  constructor(private db: DatabaseSync, private options: Options) {
    this.now = options.serverNow ?? Date.now
    db.exec("CREATE TABLE IF NOT EXISTS codex_personal_scopes(scope TEXT PRIMARY KEY REFERENCES bindings(scope))")
    db.exec("CREATE TABLE IF NOT EXISTS codex_settings(scope TEXT PRIMARY KEY REFERENCES bindings(scope), model TEXT, thought TEXT, at INTEGER)")
    if (options.watching && process.platform === "darwin") {
      this.timer = setInterval(() => this.tick(), 350)
      this.timer.unref()
    }
  }

  private drop(scope: string) {
    this.watches.get(scope)?.client.close()
    this.watches.delete(scope)
  }

  close() {
    this.stopped = true
    clearInterval(this.timer)
    for (const scope of this.watches.keys()) this.drop(scope)
  }

  private tick() {
    const now = Date.now()
    const home = process.env.CODEX_HOME || join(homedir(), ".codex")
    if (!this.options.watching?.() || !existsSync(join(home, "app-server-control/app-server-control.sock"))) {
      for (const key of this.watches.keys()) this.drop(key)
      return
    }
    if (now >= this.scanAt) {
      this.scanAt = now + 1500
      try {
        const pinned = this.db.prepare("SELECT scope FROM bindings WHERE native=? AND (scope IN codex_owner_scopes OR scope IN codex_personal_scopes)")
        for (const [key, time] of this.retry) if (time <= now) this.retry.delete(key)
        for (const file of readdirSync(join(home, "thread-writer-locks"))) {
          if (!file.endsWith(".lock")) continue
          const key = pinned.get(file.slice(0,-5))?.scope
          if (typeof key !== "string" || this.options.background?.(key) || this.watches.has(key) || this.retry.has(key) || this.busy.has(key)) continue
          this.retry.set(key, now + 8000)
          this.options.changed?.(key)
        }
      } catch { /* No writer directory yet. */ }
    }
    for (const [scope, watch] of this.watches) {
      if (this.busy.has(scope)) continue
      this.busy.add(scope)
      void this.observe(watch).then(() => {
        if (watch.dirty && now >= watch.next && this.watches.get(scope) === watch) {
          watch.next = now + 2000
          this.options.changed?.(scope)
        }
      }).catch(() => this.drop(scope)).finally(() => this.busy.delete(scope))
    }
  }

  private authorize(auth: CodexSettingsRequest) {
    if (this.options.background?.(auth.scope) || this.stopped || (this.options.watching && !this.options.watching())) throw Error()
    const row = this.db.prepare("SELECT native, scope IN codex_owner_scopes AS elevated FROM bindings WHERE scope=?").get(auth.scope)
    if (!row || typeof row.native !== "string" || !z.uuid().safeParse(row.native).success) throw Error()
    if (row.elevated ? !checkCodexOwner(this.db, this.options, auth) : !personalBinding(this.options, auth)) throw Error()
    return row.native
  }

  // Only a discovery hint. Authorization is rechecked for every RPC and observation.
  remember(scope: string) {
    this.db.prepare("INSERT OR IGNORE INTO codex_personal_scopes VALUES(?)").run(scope)
  }

  private save(scope: string, value: Value) {
    this.db.prepare("INSERT OR REPLACE INTO codex_settings(scope,model,thought,at) VALUES(?,?,?,?)")
      .run(scope, value.model, value.thought, value.at)
  }

  private async read(w: Watch) {
    if (this.authorize(w.auth) !== w.threadId) throw Error()
    const { thread } = threadInfo.parse(await w.client.call("thread/read", { threadId: w.threadId }))
    if (thread.id !== w.threadId || thread.cwd !== w.auth.cwd || thread.path?.includes("/archived_sessions/") ||
        !["idle","active"].includes(thread.status?.type ?? "") || this.authorize(w.auth) !== w.threadId) throw Error()
    return { idle: thread.status?.type === "idle", model: modelId.parse(thread.model), thought: level.parse(thread.reasoningEffort) }
  }

  private async observe(w: Watch) {
    const { idle, ...pair } = await this.read(w)
    const { scope } = w.auth
    const saved = this.db.prepare("SELECT model,thought,at FROM codex_settings WHERE scope=?").get(scope) as Value | undefined
    const current = { ...pair, at: saved?.at ?? 0 }
    // An initial snapshot is a baseline, never a newer edit than an explicit Web choice.
    if (!saved || !same(saved, current)) {
      current.at = saved ? Math.max(this.now(), saved.at + 1) : 0
      this.save(scope, current)
      w.dirty = true
    }
    return { idle, current }
  }

  async sync(raw: unknown): Promise<CodexSettingsResult> {
    const decoded = request.safeParse(raw)
    if (!decoded.success || decoded.data.at > this.now() + 5000) return { state: "unavailable" }
    const auth = decoded.data
    const { scope, at } = auth
    // Wait for an in-flight observation; never race two requests on the same RPC socket.
    for (let i = 0; i < 20 && this.busy.has(scope); i++) await delay(10)
    if (this.busy.has(scope)) return { state: "pending" }
    this.busy.add(scope)
    const deadline = Date.now() + 9000
    let loaded = false
    try {
      const threadId = this.authorize(auth)
      if (auth.personal) this.remember(scope)
      let w = this.watches.get(scope)
      if (!w) {
        const client = await (this.options.desktop ?? openSharedDesktop)(threadId)
        if (!client.shared || this.stopped || this.watches.size >= 32) { client.close(); throw Error() }
        w = { client, threadId, auth, dirty: true, next: 0 }
        this.watches.set(scope, w)
      }
      w.auth = auth
      const { idle, current } = await this.observe(w)
      loaded = true
      const target = { at, model: auth.model ?? current.model, thought: auth.thought ?? current.thought }
      if (at < current.at || (at === 0 && !auth.thought && !auth.model)) {
        // Retry the notification until the platform acknowledges this revision.
        w.dirty = at < current.at
        return { state: "ready", ...current }
      }
      w.dirty = true
      if (!same(current, target)) {
        if (!idle) return { state: "pending" }
        const { data } = models.parse(await w.client.call("model/list", { limit: 100, includeHidden: true }))
        if (!data.some(m => m.model === target.model && m.supportedReasoningEfforts.some(e => e.reasoningEffort === target.thought)))
          return { state: "pending" }
        await this.options.beforeUpdate?.(scope, w.client, threadId)
        queue.parse(await w.client.call("thread/queue/list", { threadId, limit: 1 }))
        const before = await this.observe(w)
        if (!before.idle || !same(before.current, current) || Date.now() >= deadline) return { state: "pending" }
        await w.client.call("thread/settings/update", { threadId, model: target.model, effort: target.thought })
        const after = await this.read(w)
        if (after.model !== target.model || after.thought !== target.thought) return { state: "pending" }
      }
      // Persist the Web timestamp, not the later read-back time. This suppresses echoes.
      if (at !== current.at || !same(current, target)) this.save(scope, target)
      w.dirty = false
      return { state: "ready", ...target }
    } catch {
      this.drop(scope)
      return { state: loaded ? "pending" : "unavailable" }
    } finally { this.busy.delete(scope) }
  }
}
