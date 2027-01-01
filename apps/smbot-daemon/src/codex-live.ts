import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { codexSteer, liveTurn, type CodexInputs, type SessionCheck } from "../../smbot/src/agent/acp/turn-protocol.js"
import { checkCodexOwner } from "./codex-session.js"
import { liveSettings, openSharedDesktop, type DesktopClient } from "./codex-desktop.js"
import { changed, digestText } from "./session-control.js"

const queued = z.object({
  data: z.array(z.object({ id: z.uuid(), input: z.unknown() })).max(20),
  nextCursor: z.string().nullish(),
})
const queueText = z.tuple([z.object({ type: z.literal("text"), text: z.string().min(1).max(13000) })])
async function pendingInputs(client: DesktopClient, threadId: string) {
  const page = queued.parse(await client.call("thread/queue/list", { threadId, limit: 20 }))
  if (page.nextCursor) throw Error("queue limit")
  return page.data.map(({ id, input }) => ({
    id,
    key: digestText(JSON.stringify([threadId, id])),
    text: queueText.safeParse(input).data?.[0].text,
  }))
}

interface Watch {
  q: SessionCheck
  thread: string
  turn: string
  key: string
  until: number
  canSend: boolean
  client?: DesktopClient
  item?: string
  preview?: string
  timer?: NodeJS.Timeout
}
const event = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string().optional(),
  delta: z.string().optional(),
  item: z
    .object({
      type: z.string(),
      id: z.string(),
      phase: z.string().nullish(),
      delivery: z.string().nullish(),
      text: z.string().optional(),
    })
    .optional(),
})
type State = { state: "accepted" | "unknown" | "unavailable" }
type Options = Parameters<typeof checkCodexOwner>[1] & {
  desktop?: (id: string) => Promise<DesktopClient>
  watching?: () => boolean
}
type Current = { native: string; inputs: CodexInputs; preview?: string; replyId?: string }

// A short lease on an already active writer, scoped to one authorized view.
// Never subscribe by reopening an idle, archived or unloaded thread.
export class CodexLive {
  private readonly watches = new Map<string, Watch>()
  constructor(
    private db: DatabaseSync,
    private options: Options,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS codex_steers(
      scope TEXT NOT NULL, request TEXT NOT NULL, payload TEXT NOT NULL, accepted INTEGER NOT NULL,
      PRIMARY KEY(scope,request));
      CREATE TABLE IF NOT EXISTS codex_input_proofs(
        scope TEXT NOT NULL, turn TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(scope,turn))`)
  }
  // Only retain digests of verified supplements. A later ACP load must
  // reproduce the same item identities, order and bodies exactly.
  known(scope: string, turn: string, digest: string) {
    const row = this.db.prepare("SELECT digest FROM codex_input_proofs WHERE scope=? AND turn=?").get(scope, turn)
    return row ? row.digest === digest : digest === digestText("[]")
  }
  record(scope: string, proofs: { turn: string; digest: string }[]) {
    for (const { turn, digest } of proofs) {
      if (digest !== digestText("[]"))
        this.db.prepare("INSERT OR IGNORE INTO codex_input_proofs VALUES(?,?,?)").run(scope, turn, digest)
      if (!this.known(scope, turn, digest)) throw changed()
    }
  }
  drop(scope: string) {
    const old = this.watches.get(scope)
    this.watches.delete(scope)
    clearTimeout(old?.timer)
    old?.client?.close()
  }
  clear() {
    for (const scope of this.watches.keys()) this.drop(scope)
  }
  private authorizes(w: Watch) {
    return (
      this.watches.get(w.q.scope) === w &&
      w.until > Date.now() &&
      this.options.watching?.() !== false &&
      this.db
        .prepare(
          "SELECT 1 FROM bindings b WHERE b.scope=? AND b.native=? AND NOT EXISTS (SELECT 1 FROM background_scopes WHERE scope=b.scope)",
        )
        .get(w.q.scope, w.thread)
    )
  }
  private async attach(w: Watch, client: DesktopClient) {
    if (!client.shared || !this.authorizes(w)) return false
    const read = liveSettings.safeParse(await client.call("thread/resume", { threadId: w.thread, excludeTurns: true }))
    if (!read.success || !this.authorizes(w)) return false
    const { thread, cwd, model, reasoningEffort, collaborationMode } = read.data
    return (
      thread.id === w.thread &&
      cwd === w.q.cwd &&
      thread.cwd === cwd &&
      !thread.path?.includes("/archived_sessions/") &&
      thread.status?.type === "active" &&
      !thread.status.activeFlags?.length &&
      thread.model === model &&
      thread.reasoningEffort === reasoningEffort &&
      collaborationMode.settings.model === model &&
      collaborationMode.settings.reasoning_effort === reasoningEffort
    )
  }
  async observe(q: SessionCheck, thread: string, current: Current, running: boolean) {
    const key = digestText(JSON.stringify([q.scope, q.mirror!.revision, thread, current.native]))
    let watch = this.watches.get(q.scope)
    if (watch?.key !== key) {
      this.drop(q.scope)
      if (this.watches.size >= 64) throw Error("watch limit")
      watch = { q, thread, turn: current.native, key, until: Date.now() + 6000, canSend: false }
      this.watches.set(q.scope, watch)
    }
    const w = watch
    w.until = Date.now() + 6000
    clearTimeout(w.timer)
    w.timer = setTimeout(() => this.drop(q.scope), 6000).unref()
    if (running && !w.client) {
      try {
        const client = await (this.options.desktop ?? openSharedDesktop)(thread)
        if (!this.authorizes(w)) client.close()
        else {
          w.client = client
          client.listen?.((method, params) => {
            if (method !== "item/started" && method !== "item/agentMessage/delta" && method !== "item/completed") return
            const e = event.safeParse(params).data
            if (!e || e.threadId !== thread || e.turnId !== current.native) return
            if (e.item?.type === "agentMessage" && !e.item.delivery && e.item.phase === "final_answer") {
              w.item = e.item.id
              w.preview = e.item.text?.slice(0, 65536) ?? ""
            } else if (method === "item/agentMessage/delta" && w.item && w.item === e.itemId && e.delta)
              w.preview = ((w.preview ?? "") + e.delta).slice(0, 65536)
          })
          w.canSend = await this.attach(w, client)
        }
      } catch {
        w.client?.close()
        w.client = undefined
        w.canSend = false
      }
    }
    if (!running) {
      w.client?.close()
      w.client = undefined
      w.canSend = false
    }
    let pending: CodexInputs | undefined
    if (w.canSend && w.client) {
      try {
        const rows = await pendingInputs(w.client, thread)
        pending = rows.flatMap(({ key, text }) => (text ? [{ key, text }] : []))
      } catch {
        // Reattach after a broken subscription. Never retry a submitted write.
        w.client?.close()
        w.client = undefined
      }
    }
    return liveTurn.parse({
      turn: key,
      pending,
      replyId: current.replyId,
      inputs: current.inputs,
      steer: running && w.canSend,
      preview: w.preview?.trim() ? w.preview : current.preview,
    })
  }

  async steer(value: unknown): Promise<State> {
    const input = codexSteer.safeParse(value).data
    const no = { state: "unavailable" } as const
    if (!input || input.generation !== this.options.pairingGeneration?.()) return no
    const { scope, request, revision, turn, text, action = "steer", item } = input
    if ((action === "remove") !== !!item) return no
    const w = this.watches.get(scope)
    if (!w || !w.canSend || w.key !== turn || w.q.mirror?.revision !== revision || !this.authorizes(w)) return no
    let client: DesktopClient | undefined
    let submitted = false
    try {
      client = await (this.options.desktop ?? openSharedDesktop)(w.thread)
      if (
        !(await this.attach(w, client)) ||
        !w.canSend ||
        !this.authorizes(w) ||
        input.generation !== this.options.pairingGeneration?.()
      )
        return no
      let queuedSubmissionId: string | undefined
      if (action === "queue" || action === "remove") {
        const entries = await pendingInputs(client, w.thread)
        if (action === "remove") {
          queuedSubmissionId = entries.find((v) => v.key === item && v.text === text)?.id
          if (!queuedSubmissionId) return no
        } else if (entries.length >= 20) return no
        const recent = z
          .object({ data: z.array(z.object({ id: z.string(), status: z.string() })) })
          .parse(
            await client.call("thread/turns/list", {
              threadId: w.thread,
              limit: 1,
              itemsView: "summary",
              deferImages: true,
            }),
          )
        if (
          recent.data[0]?.id !== w.turn ||
          recent.data[0].status !== "inProgress" ||
          !this.authorizes(w) ||
          !w.canSend ||
          input.generation !== this.options.pairingGeneration?.()
        )
          return no
      }
      const pinned = this.db.prepare("SELECT 1 FROM codex_owner_scopes WHERE scope=?").get(scope)
      if (pinned)
        checkCodexOwner(this.db, this.options, {
          scope,
          preset: "codex",
          cwd: w.q.cwd,
          codexOwner: { conversationId: w.q.conversationId, agentName: input.agentName },
        })
      else if (!this.db.prepare("SELECT 1 FROM codex_personal_scopes WHERE scope=?").get(scope)) return no
      const payload = digestText(JSON.stringify([turn, action, item, text]))
      // Commit the intent before sending. A lost response cannot permit replay.
      if (!this.db.prepare("INSERT OR IGNORE INTO codex_steers VALUES(?,?,?,0)").run(scope, request, payload).changes) {
        const prior = this.db
          .prepare("SELECT payload,accepted FROM codex_steers WHERE scope=? AND request=?")
          .get(scope, request)
        return prior?.payload !== payload ? no : { state: prior.accepted ? "accepted" : "unknown" }
      }
      submitted = true
      const message = { threadId: w.thread, clientUserMessageId: randomUUID(), input: [{ type: "text", text }] }
      if (action === "interrupt") {
        await client.call("turn/interrupt", { threadId: w.thread, turnId: w.turn })
      } else if (action === "remove") {
        const result = await client.call("thread/queue/delete", { threadId: w.thread, queuedSubmissionId })
        // The queue may have advanced since we verified the entry. Never
        // offer an already running message for editing as a fresh draft.
        if (!z.object({ deleted: z.boolean() }).parse(result).deleted) return no
      } else if (action === "queue") {
        const result = await client.call("thread/queue/add", message)
        const receipt = z
          .object({ queuedSubmission: z.object({ id: z.uuid(), clientUserMessageId: z.string() }) })
          .parse(result)
        if (receipt.queuedSubmission.clientUserMessageId !== message.clientUserMessageId) return { state: "unknown" }
      } else {
        const result = await client.call("turn/steer", { ...message, expectedTurnId: w.turn })
        if (z.object({ turnId: z.string() }).parse(result).turnId !== w.turn) return { state: "unknown" }
      }
      this.db.prepare("UPDATE codex_steers SET accepted=1 WHERE scope=? AND request=?").run(scope, request)
      return { state: "accepted" }
    } catch {
      return submitted ? { state: "unknown" } : no
    } finally {
      client?.close()
    }
  }
}
