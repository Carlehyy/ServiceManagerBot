import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

export class ImageUnavailable extends Error {
  constructor() {
    super("图片服务器暂不可用")
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex")

// Recent successes prevent one slow object on a working CDN from hiding its siblings.
class Recent {
  private entries = new Map<string, number>()
  add(id: string) {
    this.entries.delete(id)
    if (this.entries.size >= 512) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(id, Date.now() + 60000)
  }
  has(id: string) {
    return (this.entries.get(id) ?? 0) > Date.now()
  }
}

interface Failure {
  count: number
  until: number
  probe?: Promise<void>
}

// One short-lived strike absorbs a connection reset. Two strikes open the circuit.
// Keep only origin digests, never signed URLs. Normal image reads don't write to disk.
export class ImageHealth {
  private readonly reachable = new Recent()
  private readonly slowImages = new Recent()
  private readonly failures = new Map<string, Failure>()
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS image_health(id TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL)",
    )
    for (const row of db
      .prepare("SELECT * FROM image_health WHERE until>? ORDER BY rowid LIMIT 512")
      .all(Date.now() - 3600000)) {
      this.failures.set(String(row.id), { count: Number(row.count), until: Number(row.until) })
    }
  }

  private id(url: string) {
    return digest(new URL(url).origin)
  }

  due(url?: string) {
    const now = Date.now()
    const ready = (state?: Failure) =>
      !!state && state.count >= 2 && !state.probe && state.until <= now && state.until > now - 3600000
    return url ? ready(this.failures.get(this.id(url))) : [...this.failures.values()].some(ready)
  }

  paused(url: string) {
    const state = this.failures.get(this.id(url))
    return (
      (!!state && state.count >= 2 && (!!state.probe || state.until > Date.now())) || this.slowImages.has(digest(url))
    )
  }

  private clear(id: string) {
    if (this.failures.delete(id) && this.db.isOpen) this.db.prepare("DELETE FROM image_health WHERE id=?").run(id)
  }

  // Only the first failed request in a burst starts a cooldown; concurrent failures
  // from the same article cannot lengthen it. One real read tests recovery.
  async load<T>(url: string, read: () => Promise<T>, failureDelay: (err: unknown) => number | undefined): Promise<T> {
    const id = this.id(url)
    const state = this.failures.get(id)
    if (state?.probe) {
      await state.probe
      return this.load(url, read, failureDelay)
    }
    if (this.slowImages.has(digest(url))) throw new ImageUnavailable()
    const probing = state && state.count >= 2
    if (probing && state.until > Date.now()) throw new ImageUnavailable()
    let release: (() => void) | undefined
    if (probing)
      state.probe = new Promise<void>((resolve) => {
        release = resolve
      })
    const start = Date.now()
    try {
      const result = await read()
      this.reachable.add(id)
      this.clear(id)
      return result
    } catch (err) {
      const wait = failureDelay(err)
      const current = this.failures.get(id)
      if (wait === undefined) {
        if (probing) this.clear(id)
        throw err
      }
      if (current && current.count >= 2 && !probing) throw new ImageUnavailable()
      const prior = current && (probing || current.until > Date.now()) ? current.count : 0
      // A slow timeout has already consumed the member's wait budget.
      const slow = Date.now() - start >= 2000
      const sharedOutage = wait > 0 || (slow && !this.reachable.has(id))
      const count = Math.min(4, Math.max(prior + 1, sharedOutage ? 2 : 1))
      if (slow && count === 1) this.slowImages.add(digest(url))
      const minutes = Math.max(wait, [0, 1, 5, 15, 60][count]!)
      const until = Date.now() + minutes * 60000
      if (!current && this.failures.size >= 512) this.clear(this.failures.keys().next().value!)
      this.failures.set(id, { count, until })
      if (this.db.isOpen) {
        this.db.prepare("INSERT OR REPLACE INTO image_health VALUES(?,?,?)").run(id, count, until)
        this.db
          .prepare(
            "DELETE FROM image_health WHERE rowid IN (SELECT rowid FROM image_health ORDER BY rowid DESC LIMIT -1 OFFSET 512)",
          )
          .run()
      }
      if (slow || count >= 2) throw new ImageUnavailable()
      throw err
    } finally {
      release?.()
    }
  }
}
