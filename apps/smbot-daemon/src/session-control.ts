import { isDeepStrictEqual } from "node:util"
import { desktopPair, type CodexInputs, type SessionCheck } from "../../smbot/src/agent/acp/turn-protocol.js"
import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { AcpError, appendUserDigest } from "../../smbot/src/agent/acp/stdio.js"

export interface SessionHead {
  digest: string
  client: string | null
  chain?: string
  event?: string
}

export const digestText = (text: string) => createHash("sha256").update(text).digest("hex")
const hash = /^[a-f0-9]{64}$/
export const changed = () => new AcpError("desktop_history_changed")

export type DesktopDelta = { question: string; answer: string; additions?: CodexInputs; outcome?: "failed" | "interrupted"; next: SessionHead }
type Cursor = NonNullable<SessionCheck["mirror"]>

// Accept only the first complete pair after a verified prefix. Always re-read
// from the beginning so edits or deletions cannot shift a positional cursor.
export function following(
  previous: SessionHead,
  turns: { question: string; answer?: string; client?: string | null }[],
): DesktopDelta | undefined {
  if (!previous.chain || previous.event) throw changed()
  let chain = ""
  for (const [i, turn] of turns.entries()) {
    const head = nextHead(turn.question, chain, turn.client ?? null)
    chain = head.chain!
    if (chain !== previous.chain) continue
    if (head.digest !== previous.digest || (previous.client && head.client !== previous.client)) throw changed()
    const next = turns[i + 1]
    if (!next) return
    if (!next.answer) throw changed()
    return { question: next.question, answer: next.answer, next: nextHead(next.question, chain, next.client ?? null) }
  }
  throw changed()
}

// 0.33 also refuses 'external'. A rollback must not clear an in-flight send.
// The task id distinguishes an unresolved submission from a local edit.
export class SessionControl {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS desktop_proofs(
      scope TEXT PRIMARY KEY REFERENCES bindings(scope), native TEXT NOT NULL,
      digest TEXT NOT NULL, chain TEXT, event TEXT
    );
    CREATE TABLE IF NOT EXISTS desktop_sync(
      scope TEXT PRIMARY KEY REFERENCES bindings(scope), native TEXT NOT NULL, ack TEXT,
      frozen TEXT, pending TEXT, target TEXT, payload TEXT
    )`)
  }

  invalidate(scope: string) {
    this.transaction(() => {
      const native = this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native
      if (typeof native !== "string") throw changed()
      // Never turn an unconfirmed submission into a recoverable local edit.
      let prior
      try {
        prior = this.read(scope)
      } catch {
        return
      }
      if (prior) this.freeze(scope, native, prior)
      else this.db.prepare("INSERT OR REPLACE INTO desktop_heads VALUES(?,'external',NULL)").run(scope)
    })
  }

  private freeze(scope: string, native: string, prior: SessionHead) {
    this.db.prepare("INSERT OR IGNORE INTO desktop_sync(scope,native) VALUES(?,?)").run(scope, native)
    if (
      !this.db
        .prepare("UPDATE desktop_sync SET frozen=? WHERE scope=? AND native=?")
        .run(JSON.stringify(prior), scope, native).changes
    )
      throw changed()
    this.db.prepare("UPDATE desktop_heads SET digest='external',client=NULL WHERE scope=?").run(scope)
  }

  // Only a frozen, previously confirmed ACP head is eligible. Never consume
  // a pending desktop import, an unresolved send, or a legacy digest alone.
  frozenCodexHead(scope: string, native: string): SessionHead | undefined {
    const row = this.db.prepare(`
      SELECT s.frozen,p.digest,p.chain FROM bindings b
      JOIN desktop_heads h USING(scope) JOIN desktop_sync s USING(scope) JOIN desktop_proofs p USING(scope)
      WHERE b.scope=? AND b.native=? AND p.native=b.native AND s.native=b.native
        AND h.digest='external' AND h.client IS NULL AND p.event IS NULL
        AND s.frozen IS NOT NULL AND s.pending IS NULL AND s.target IS NULL AND s.payload IS NULL
    `).get(scope, native)
    if (!row || typeof row.digest !== "string" || !hash.test(row.digest) ||
        typeof row.chain !== "string" || !hash.test(row.chain)) return
    const head = { digest: row.digest, client: null, chain: row.chain }
    if (row.frozen === JSON.stringify(head)) return head
  }

  restoreCodexHead(scope: string, native: string, expected: SessionHead) {
    this.transaction(() => {
      if (!isDeepStrictEqual(this.frozenCodexHead(scope, native), expected)) throw changed()
      this.writeHead(scope, native, expected)
      this.db.prepare("UPDATE desktop_sync SET frozen=NULL WHERE scope=?").run(scope)
    })
  }

  // The platform commits both messages and its ack together. Store only
  // digests locally. After a restart reproduce the offer from native history.
  resume(scope: string, native: string, cursor: Cursor) {
    let result: SessionHead | undefined
    this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM desktop_sync WHERE scope=?").get(scope)
      if (
        this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native !== native ||
        (row && row.native !== native)
      )
        throw changed()
      if (!row?.frozen) {
        if ((row?.ack ?? undefined) !== cursor.ack) throw changed()
        result = this.read(scope)
        return
      }
      const locked = this.db
        .prepare("SELECT 1 FROM desktop_heads WHERE scope=? AND digest='external' AND client IS NULL")
        .get(scope)
      if (!locked) throw changed()
      if (cursor.ack && cursor.ack === row.pending) {
        result = JSON.parse(String(row.target)) as SessionHead
        this.writeHead(scope, native, result)
        this.db
          .prepare(
            "UPDATE desktop_sync SET ack=pending,frozen=NULL,pending=NULL,target=NULL,payload=NULL WHERE scope=?",
          )
          .run(scope)
        result = this.read(scope)
      } else {
        if ((row.ack ?? undefined) !== cursor.ack) throw changed()
        result = JSON.parse(String(row.frozen)) as SessionHead
      }
    })
    if (!result || !hash.test(result.digest) || !(result.chain || result.event)) throw changed()
    return result
  }

  offer(scope: string, native: string, prior: SessionHead, delta: DesktopDelta) {
    const { question, answer, next } = delta
    const { additions, outcome } = delta
    const payload = digestText(JSON.stringify(additions || outcome ? [question,answer,next,additions,outcome] : [question,answer,next]))
    let pair = desktopPair.parse({ id: randomUUID(), question, answer, ...(additions ? { additions } : {}), ...(outcome ? { outcome } : {}) })
    this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM desktop_sync WHERE scope=?").get(scope)
      if (
        this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native !== native ||
        (row && row.native !== native)
      )
        throw changed()
      if (!row?.frozen) {
        if (!isDeepStrictEqual(this.read(scope), prior)) throw changed()
        this.freeze(scope, native, prior)
      } else if (row.frozen !== JSON.stringify(prior)) throw changed()
      if (row?.pending) {
        if (row.payload !== payload) throw changed()
        pair = desktopPair.parse({ ...pair, id: row.pending })
      } else {
        this.db
          .prepare("UPDATE desktop_sync SET pending=?,target=?,payload=? WHERE scope=?")
          .run(pair.id, JSON.stringify(next), payload, scope)
      }
    })
    return pair
  }

  private writeHead(scope: string, native: string, head: SessionHead) {
    this.db.prepare("UPDATE desktop_heads SET digest=?,client=? WHERE scope=?").run(head.digest, head.client, scope)
    this.db
      .prepare("INSERT OR REPLACE INTO desktop_proofs VALUES(?,?,?,?,?)")
      .run(scope, native, head.digest, head.chain ?? null, head.event ?? null)
  }

  read(scope: string): SessionHead | undefined {
    const row = this.db
      .prepare(
        `SELECT h.digest,h.client,p.native,p.digest AS previous,p.chain,p.event,b.native AS bound
      FROM bindings b LEFT JOIN desktop_heads h USING(scope) LEFT JOIN desktop_proofs p USING(scope) WHERE scope=?`,
      )
      .get(scope)
    if (!row || (row.digest === null && row.native === null)) return
    if (row.digest === "external" && row.client) throw new AcpError("desktop_unconfirmed")
    if (typeof row.digest !== "string" || !hash.test(row.digest)) throw changed()
    const head: SessionHead = { digest: row.digest, client: row.client as string | null }
    if (row.native === null) return head // pre-0.34
    if (row.native !== row.bound || row.previous !== row.digest) throw changed()
    if (typeof row.chain === "string" && hash.test(row.chain) && row.event === null)
      return { ...head, chain: row.chain }
    if (typeof row.event === "string" && hash.test(row.event) && row.chain === null)
      return { ...head, event: row.event }
    throw changed()
  }

  // Compare the exact snapshot used for native preflight under the write lock.
  submit(scope: string, native: string, id: string, expected?: SessionHead) {
    this.transaction(() => {
      if (
        this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native !== native ||
        !isDeepStrictEqual(this.read(scope), expected)
      )
        throw changed()
      this.db.prepare("INSERT OR REPLACE INTO desktop_heads VALUES(?,'external',?)").run(scope, id)
    })
  }

  confirm(scope: string, native: string, id: string, head: SessionHead | null, save: () => boolean) {
    this.transaction(() => {
      const current = this.db
        .prepare(
          `SELECT 1 FROM desktop_heads JOIN bindings USING(scope)
        WHERE scope=? AND native=? AND digest='external' AND client=?`,
        )
        .get(scope, native, id)
      if (!current) throw changed()
      if (head === null && this.db.prepare("SELECT 1 FROM desktop_proofs WHERE scope=?").get(scope)) throw changed()
      if (!save()) return
      if (head === null) this.db.prepare("DELETE FROM desktop_heads WHERE scope=?").run(scope)
      else this.writeHead(scope, native, head)
    })
  }

  private transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      fn()
      this.db.exec("COMMIT")
    } catch (err) {
      this.db.exec("ROLLBACK")
      throw err
    }
  }
}

export function nextHead(text: string, prefix: string, client: string | null = null): SessionHead {
  const digest = digestText(text)
  return { digest, client, chain: appendUserDigest(prefix, digest) }
}
