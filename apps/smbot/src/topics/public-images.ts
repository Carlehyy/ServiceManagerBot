import { createHash } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { Readable } from "node:stream"
import { ImageHealth } from "./image-health.js"

const maxImage = 4 * 1024 * 1024
const key = (url: string, scope?: string) =>
  createHash("sha256")
    .update(scope ? scope + "\0" + url : url)
    .digest("hex")
const shareable = (res: IncomingMessage) => /(?:^|,)\s*public\s*(?:,|$)/i.test(res.headers["cache-control"] ?? "")

function lifetime(url: string, res: IncomingMessage, scope?: string) {
  const policy = res.headers["cache-control"] ?? ""
  if (
    res.url !== url ||
    res.headers["set-cookie"] ||
    res.headers.vary?.includes("*") ||
    (!scope && !shareable(res)) ||
    /no-store|no-cache|private/i.test(policy)
  )
    return 0
  const age = Number(res.headers.age ?? 0)
  const ttl = policy.match(/(?:^|,)\s*s-maxage=(\d+)/i) ?? policy.match(/(?:^|,)\s*max-age=(\d+)/i)
  const seconds = Number(ttl?.[1]) - age
  return seconds > 0 && age >= 0 ? Math.min(86400, seconds) * 1000 : 0
}

function stream(bytes: Buffer, mime: string) {
  return Object.assign(Readable.from([bytes], { objectMode: false }), {
    statusCode: 200,
    headers: { "content-type": mime, "content-length": String(bytes.length) },
  })
}

// Requests still pass the service's publication, version and source checks.
// Cache keys include the complete URL, but signed links aren't stored here.
export class PublicImages {
  private db: DatabaseSync
  private limit: number
  readonly health: ImageHealth
  constructor(db?: DatabaseSync) {
    this.db = db ?? new DatabaseSync(":memory:")
    this.health = new ImageHealth(this.db)
    this.limit = db ? 128 : 32
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS public_images(id TEXT PRIMARY KEY, until INTEGER NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL)",
    )
  }
  available(url: string, scope?: string) {
    return !this.health.paused(url) || this.has(url, scope)
  }
  has(url: string, scope?: string) {
    return !!this.db
      .prepare("SELECT 1 FROM public_images WHERE id IN (?,?) AND until>?")
      .get(key(url), key(url, scope), Date.now())
  }
  lookup(url: string, scope?: string) {
    const row = this.db
      .prepare("SELECT mime,bytes FROM public_images WHERE id=? AND until>?")
      .get(key(url, scope), Date.now())
    if (row && row.bytes instanceof Uint8Array && row.bytes.length <= maxImage)
      return { bytes: Buffer.from(row.bytes), mime: String(row.mime) }
  }
  get(url: string, scope?: string) {
    const row = this.lookup(url) ?? (scope ? this.lookup(url, scope) : undefined)
    if (row) return stream(row.bytes, row.mime)
  }
  remember(url: string, res: IncomingMessage, bytes: Buffer, mime: string, scope?: string) {
    if (this.db.isOpen === false) return
    const id = key(url, shareable(res) ? undefined : scope)
    const ttl = lifetime(url, res, scope)
    const now = Date.now()
    this.db.prepare("DELETE FROM public_images WHERE until<=? OR id=?").run(now, id)
    if (!ttl || !bytes.length || bytes.length > maxImage) return
    this.db.prepare("INSERT INTO public_images VALUES(?,?,?,?)").run(id, now + ttl, mime, bytes)
    this.db
      .prepare(
        `DELETE FROM public_images WHERE rowid IN (
          SELECT rowid FROM (
            SELECT rowid, row_number() OVER recent AS n, sum(length(bytes)) OVER recent AS size
            FROM public_images WINDOW recent AS (ORDER BY rowid DESC)
          ) WHERE n>? OR size>?
        )`,
      )
      .run(this.limit * 4, this.limit * 1024 * 1024)
  }
  async serve(url: string, res: IncomingMessage, mime: string, scope?: string) {
    const size = Number(res.headers["content-length"])
    if (!(size > 0 && size <= maxImage) || !lifetime(url, res, scope)) return res
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of res) {
      total += chunk.length
      if (total > size) throw Error("Invalid image size")
      chunks.push(chunk)
    }
    if (total !== size) throw Object.assign(new Error("Incomplete image"), { code: "ERR_STREAM_PREMATURE_CLOSE" })
    const bytes = Buffer.concat(chunks)
    this.remember(url, res, bytes, mime, scope)
    return stream(bytes, mime)
  }
}
