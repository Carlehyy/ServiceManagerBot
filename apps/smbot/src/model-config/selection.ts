import type { Document } from "./contract.js"
import { chatParameters, supportsImages } from "./parameters.js"

// The editor still uses a single optimistic lock. A selection is authorized
// only while the same enabled target has occupied its slot continuously.
export function selectionCurrent(doc: Document, id: string, revision: number) {
  return !!id && revision <= doc.revision && revision >= (doc.unchangedSince?.[id] ?? doc.revision)
}

export function unchangedSelections(before: Document, providers: Document["providers"]) {
  const previous = new Map(before.providers.map(p => [p.id, p]))
  const result: Record<string, number> = {}
  for (const p of providers) {
    const old = previous.get(p.id)
    if (p.kind !== "chat" || !p.enabled || !old?.enabled || old.kind !== p.kind ||
        p.endpoint !== old.endpoint || p.protocol !== old.protocol || p.apiKey !== old.apiKey) continue
    p.models.forEach((m, index) => {
      const prior = old.models[index]
      if (!prior || prior.enabled === false || m.enabled === false || prior.name !== m.name ||
          (prior.apiMode ?? "chat") !== (m.apiMode ?? "chat") || supportsImages(prior) !== supportsImages(m)) return
      const a = chatParameters(prior), b = chatParameters(m)
      if (a.output !== b.output || a.window !== b.window || a.reasoning !== b.reasoning) return
      const id = p.id + "/" + index
      result[id] = before.unchangedSince?.[id] ?? before.revision
    })
  }
  return result
}
