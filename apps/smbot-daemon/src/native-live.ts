import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { codexSteer, desktopPair, liveTurn, type SessionCheck } from "../../smbot/src/agent/acp/turn-protocol.js"
import type { NativeOperation } from "./live/channel.js"
import { changed, digestText, type SessionHead } from "./session-control.js"

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const cursor = z.strictObject({ digest: hash, event: hash, client: z.null() })
const inputs = desktopPair.shape.additions
const snapshot = z
  .strictObject({
    request: z.string().max(512).optional(),
    settled: inputs,
    delta: z.strictObject(desktopPair.shape).omit({ id: true }).extend({ next: cursor }).optional(),
    live: z
      .strictObject({
        id: hash,
        inputs: liveTurn.shape.inputs,
        pending: inputs,
        preview: liveTurn.shape.preview,
        paused: z.literal(true).optional(),
        reason: z.enum(["approval", "input"]).optional(),
      })
      .optional(),
  })
  .refine((v) => !(v.delta && v.live))
export type Sample = z.infer<typeof snapshot>
export type NativeSend = (op: NativeOperation) => Promise<unknown>
export const admission = (result: unknown) => z.strictObject({ accepted: z.boolean() }).safeParse(result).data?.accepted
export async function sample(send: NativeSend, head?: SessionHead) {
  const value = z.strictObject({ view: snapshot }).safeParse(await send({ action: "read", head })).data?.view
  if (!value || (value.delta && digestText(value.delta.question) !== value.delta.next.digest)) throw changed()
  return value
}
type Lease = {
  generation?: number
  paused?: true
  q: SessionCheck
  send: NativeSend
  key: string
  id: string
  head?: SessionHead
  until: number
}

// Leases contain only local identities and digests. A reconnect, stop or
// pairing change cannot transfer a command to a different writer or turn.
export class NativeLive {
  private leases = new Map<string, Lease>()
  constructor(
    private db: DatabaseSync,
    private generation: () => number | undefined,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS desktop_requests(scope TEXT,request TEXT,digest TEXT,accepted INTEGER,PRIMARY KEY(scope,request))",
    )
  }
  drop(scope: string) {
    this.leases.delete(scope)
  }
  clear() {
    this.leases.clear()
  }
  observe(
    q: SessionCheck,
    send: NativeSend | undefined,
    head: SessionHead | undefined,
    live: NonNullable<Sample["live"]>,
    replyId?: string,
  ) {
    const { scope } = q
    const key = digestText(JSON.stringify([scope, q.mirror!.revision, live.id]))
    this.drop(scope)
    const now = Date.now()
    for (const [id, lease] of this.leases) if (lease.until <= now) this.drop(id)
    const result = liveTurn.parse({
      turn: key,
      replyId,
      inputs: replyId ? live.inputs.slice(1) : live.inputs,
      pending: live.pending,
      preview: live.preview,
      paused: live.paused,
      steer: !!send && !live.reason && !live.paused && this.leases.size < 64,
    })
    if (send && (result.steer || (result.paused && this.leases.size < 64)))
      this.leases.set(scope, {
        q,
        send,
        key,
        id: live.id,
        head,
        until: now + 6000,
        generation: this.generation(),
        paused: result.paused,
      })
    return result
  }
  async steer(value: unknown) {
    const no = { state: "unavailable" } as const,
      unknown = { state: "unknown" } as const,
      yes = { state: "accepted" } as const
    const input = codexSteer.safeParse(value).data
    if (!input?.preset || input.generation !== this.generation()) return no
    const { scope, preset, request, revision, turn, text, action = "steer", item } = input
    const lease = this.leases.get(scope)
    if (
      !lease ||
      lease.generation !== input.generation ||
      (lease.paused && action !== "remove") ||
      lease.q.preset !== preset ||
      lease.key !== turn ||
      lease.q.mirror?.revision !== revision ||
      Date.now() >= lease.until ||
      (action === "remove") !== !!item
    )
      return no
    const digest = digestText(JSON.stringify([turn, action, item, text]))
    if (
      !this.db.prepare("INSERT OR IGNORE INTO desktop_requests VALUES(?,?,?,0)").run(scope, request, digest).changes
    ) {
      const prior = this.db
        .prepare("SELECT digest,accepted FROM desktop_requests WHERE scope=? AND request=?")
        .get(scope, request)
      return prior?.digest !== digest ? no : prior.accepted ? yes : unknown
    }
    try {
      const ok = admission(
        await lease.send({ action, request: randomUUID(), turn: lease.id, head: lease.head, item, text }),
      )
      if (!ok) return ok === false ? no : unknown
      this.db.prepare("UPDATE desktop_requests SET accepted=1 WHERE scope=? AND request=?").run(scope, request)
      return yes
    } catch {
      return unknown
    }
  }
}
