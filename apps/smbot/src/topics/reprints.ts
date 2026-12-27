import { hash, type RecordRow } from "./editor.js"
import type { Material, Source } from "./types.js"

function articleUrl(raw: string) {
  if (!raw.includes("?") || !URL.canParse(raw)) return raw
  const url = new URL(raw)
  for (const name of [...url.searchParams.keys()])
    if (/^(utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i.test(name)) url.searchParams.delete(name)
  return url.href
}

const sampleSize = 96
const fragmentSize = 18

// Bottom-k sample of overlapping text fragments. A new byline or table of contents
// changes only local fragments. Store bounded metadata, never scan every saved body.
export function sketch(text: string) {
  const body = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
  if (body.length < 320) return null
  const hashes = new Set<number>()
  for (let i = 0; i <= body.length - fragmentSize; i++) {
    let h = 2166136261
    for (let j = i; j < i + fragmentSize; j++) h = Math.imul(h ^ body.charCodeAt(j), 16777619)
    hashes.add(h >>> 0)
  }
  if (hashes.size < sampleSize) return null
  return { length: body.length, sample: [...hashes].sort((a, b) => a - b).slice(0, sampleSize) }
}

function sameBody(a: NonNullable<RecordRow["sketch"]>, b: NonNullable<RecordRow["sketch"]>) {
  if (a.sample.length !== sampleSize || b.sample.length !== sampleSize) return false
  if (Math.min(a.length, b.length) < Math.max(a.length, b.length) * 0.8) return false
  // Compare the first k distinct hashes in the union, not the two samples by position.
  let i = 0,
    j = 0,
    common = 0
  for (let n = 0; n < sampleSize; n++) {
    const left = a.sample[i]!,
      right = b.sample[j]!
    if (left === right) common++
    if (left <= right) i++
    if (right <= left) j++
  }
  return common >= sampleSize * 0.75
}

const numbers = (s: string) =>
  s
    .normalize("NFKC")
    .match(/\d+(?:\.\d+)*/g)
    ?.join(",") ?? ""
type Identity = Pick<RecordRow, "id" | "sourceId" | "role" | "original" | "url" | "contentHash" | "sketch">

export function identity(source: Source, m: Material): Identity {
  return {
    id: hash(source.id, m.external),
    sourceId: source.id,
    role: source.mode,
    original: m.title,
    url: m.url,
    contentHash: hash(m.text || m.title),
    sketch: sketch(m.text),
  }
}

export function duplicateOf(rows: RecordRow[], item: Identity) {
  const url = articleUrl(item.url)
  const after = numbers(item.original)
  return rows.find((r) => {
    if (r.id === item.id || r.status !== "已发布" || (r.role !== "report" && item.role !== "signal")) return false
    if (r.contentHash === item.contentHash || (url && articleUrl(r.url) === url)) return true
    if (!item.sketch || !r.sketch || r.sourceId === item.sourceId || item.role !== "report") return false
    const before = numbers(r.original)
    if (before && after && before !== after) return false
    return sameBody(item.sketch, r.sketch)
  })
}
