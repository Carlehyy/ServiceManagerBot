import { UpstreamError, type GalleryQuery, type KnowledgeKind, type KnowledgeUpstream, type UpstreamDocument } from "./upstream.js"

// A file can have protected picture references long before a vision model
// creates image rows. Cache only opaque handles, never content or permission.
export class EmbeddedFigures {
  private readonly cache = new Map<string, { until: number; refs: string[] }>()

  async page(upstream: KnowledgeUpstream, kind: KnowledgeKind, kb: string, docs: UpstreamDocument[],
    query: GalleryQuery, now: () => number, recheck: () => void) {
    const candidates = docs.filter(doc => (!query.document || doc.id === query.document)
      && !doc.web && !doc.manual && /\.(docx|pdf)$/i.test(doc.name)
      && (doc.status === "completed" || doc.status === "finalizing")
      && (query.enabled === undefined || doc.enabled === query.enabled))
    if (query.sort === "created") candidates.sort((a, b) => (a.updated ?? "").localeCompare(b.updated ?? ""))

    // Bound work for an unindexed library. Fail explicitly instead of
    // returning a partial count or paging past the end of an incomplete scan.
    let budget = 100
    const rows = []
    const keyword = query.keyword.toLowerCase()
    for (const doc of candidates) {
      const key = JSON.stringify([kind, kb, doc.id, doc.updated, doc.status, doc.size])
      const cached = this.cache.get(key)
      let refs = cached && cached.until > now() ? cached.refs : undefined
      if (!refs) {
        const found = new Set<string>()
        for (let page = 1; ; page++) {
          if (--budget < 0 || !upstream.chunks) throw new UpstreamError("knowledge_unavailable")
          const { content, more } = await upstream.chunks(kind, kb, doc.id, page)
          recheck()
          for (const match of content.matchAll(/!\[[^\]\r\n]{0,200}\]\((resource:\/\/[\w-]{22})\)/g)) {
            found.add(match[1]!)
            if (found.size > 1000) throw new UpstreamError("knowledge_unavailable")
          }
          if (!more) break
        }
        refs = [...found]
        this.cache.delete(key)
        if (this.cache.size >= 200) this.cache.delete(this.cache.keys().next().value!)
        this.cache.set(key, { until: now() + 60_000, refs })
      }
      for (const [index, url] of refs.entries()) {
        const caption = "插图 " + (index + 1)
        if ((doc.name + " " + caption).toLowerCase().includes(keyword))
          rows.push({ id: "embedded", document: doc.id, url, enabled: doc.enabled, caption, ocr: "" })
      }
    }
    if (query.order === "desc") rows.reverse()
    return { total: rows.length, images: rows.slice((query.page - 1) * 24, query.page * 24) }
  }
}
