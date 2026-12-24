import { documentSchema } from "../model-config/contract.js"
import { requestConversationTitle } from "../model-config/probe.js"
import type { DigitalEmployeeStore, EmployeeConversation } from "./digital-employee-store.js"

export function employeeTitles(store: DigitalEmployeeStore, read: (owner: number) => unknown, request = requestConversationTitle) {
  function preferred(owner: number) {
    try {
      const doc = documentSchema.parse(read(owner))
      for (const p of doc.providers) {
        if (!p.enabled || p.kind !== "chat" || p.protocol === "native") continue
        const m = p.models.find(model => model.preferred && model.enabled !== false)
        if (m) return { revision: doc.revision, input: {
          model: m.name, apiMode: m.apiMode, protocol: p.protocol, kind: p.kind, apiKey: p.apiKey, endpoint: p.endpoint,
        } }
      }
    } catch { /* no usable configuration */ }
  }
  const busy = new Set<string>()
  async function generate(c: EmployeeConversation, replyId: string, valid: () => boolean) {
    if (busy.size >= 8 || busy.has(c.id)) return
    busy.add(c.id)
    try {
      const turn = store.titleInput(c.id, c.ownerId, replyId)
      if (!turn || !valid()) return
      const model = preferred(c.ownerId)
      if (!model) return
      const text = (await request(model.input, turn))?.trim().replace(/^["“「《]|["”」》]$/g, "")
      if (!text || Array.from(text).length > 28 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u.test(text) ||
          (model.input.apiKey && text.includes(model.input.apiKey))) return
      if (valid() && preferred(c.ownerId)?.revision === model.revision && store.titleInput(c.id, c.ownerId, replyId))
        store.applyTitle(c.id, c.ownerId, replyId, text)
    } catch { /* Local title is already saved. Never log provider data or block the next turn. */ }
    finally { busy.delete(c.id) }
  }
  return { available: (owner: number) => !!preferred(owner), generate }
}
