import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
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

// 0.33 also refuses 'external'. A rollback must not clear an in-flight send.
// The task id distinguishes an unresolved submission from a local edit.
export class SessionControl {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS desktop_proofs(
      scope TEXT PRIMARY KEY REFERENCES bindings(scope), native TEXT NOT NULL,
      digest TEXT NOT NULL, chain TEXT, event TEXT
    )`)
  }

  invalidate(scope: string) {
    this.db.prepare("INSERT OR REPLACE INTO desktop_heads VALUES(?,'external',NULL)").run(scope)
  }

  read(scope: string): SessionHead | undefined {
    const row = this.db.prepare(`SELECT h.digest,h.client,p.native,p.digest AS previous,p.chain,p.event,b.native AS bound
      FROM bindings b LEFT JOIN desktop_heads h USING(scope) LEFT JOIN desktop_proofs p USING(scope) WHERE scope=?`).get(scope)
    if (!row || (row.digest === null && row.native === null)) return
    if (row.digest === "external" && row.client) throw new AcpError("desktop_unconfirmed")
    if (typeof row.digest !== "string" || !hash.test(row.digest)) throw changed()
    const head: SessionHead = { digest: row.digest, client: row.client as string | null }
    if (row.native === null) return head // pre-0.34
    if (row.native !== row.bound || row.previous !== row.digest) throw changed()
    if (typeof row.chain === "string" && hash.test(row.chain) && row.event === null) return { ...head, chain: row.chain }
    if (typeof row.event === "string" && hash.test(row.event) && row.chain === null) return { ...head, event: row.event }
    throw changed()
  }

  // Compare the exact snapshot used for native preflight under the write lock.
  submit(scope: string, native: string, id: string, expected?: SessionHead) {
    this.transaction(() => {
      if (this.db.prepare("SELECT native FROM bindings WHERE scope=?").get(scope)?.native !== native ||
          !isDeepStrictEqual(this.read(scope), expected)) throw changed()
      this.db.prepare("INSERT OR REPLACE INTO desktop_heads VALUES(?,'external',?)").run(scope, id)
    })
  }

  confirm(scope: string, native: string, id: string, head: SessionHead, save: () => boolean) {
    this.transaction(() => {
      const current = this.db.prepare(`SELECT 1 FROM desktop_heads JOIN bindings USING(scope)
        WHERE scope=? AND native=? AND digest='external' AND client=?`).get(scope, native, id)
      if (!current) throw changed()
      if (!save()) return
      this.db.prepare("UPDATE desktop_heads SET digest=?,client=? WHERE scope=?").run(head.digest, head.client, scope)
      this.db.prepare("INSERT OR REPLACE INTO desktop_proofs VALUES(?,?,?,?,?)")
        .run(scope, native, head.digest, head.chain ?? null, head.event ?? null)
    })
  }

  private transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE")
    try { fn(); this.db.exec("COMMIT") }
    catch (err) { this.db.exec("ROLLBACK"); throw err }
  }
}

export function nextHead(text: string, prefix: string, client: string | null = null): SessionHead {
  const digest = digestText(text)
  return { digest, client, chain: appendUserDigest(prefix, digest) }
}
