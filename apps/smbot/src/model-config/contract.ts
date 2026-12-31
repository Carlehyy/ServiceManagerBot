import { z } from "zod"

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const endpoint = text(1024).refine((value) => {
  if (/[\\?#\s@]/.test(value) || !/^https?:\/\//i.test(value)) return false
  try {
    return !!new URL(value).hostname
  } catch {
    return false
  }
})
const key = z
  .string()
  .trim()
  .max(4096)
  .regex(/^[!-~]*$/)
// Only an explicit empty string clears a saved credential.
const editKey = z.preprocess(value =>
  typeof value === "string" && value.length > 0 && !value.trim() ? undefined : value, key.optional())
const kind = z.enum(["chat", "embedding", "generation", "voice", "decision", "search"])
const protocol = z.enum(["openai", "anthropic", "ollama", "native"])
const slot = z.enum(["chat", "embedding", "image", "video", "3d", "stt", "tts", "decision", "search"])
const model = z.strictObject({
  slot,
  name: text(160),
  preferred: z.boolean(),
  alias: text(64).optional(),
  enabled: z.boolean().optional(),
  contextWindow: z.int().min(1).max(100000000).optional(),
  maxTokens: z.int().min(1).max(100000000).optional(),
  images: z.boolean().optional(),
  apiMode: z.enum(["chat", "responses"]).optional(),
  reasoning: z.enum(["auto", "off", "low", "medium", "high"]).optional(),
  dimensions: z.int().min(1).max(65536).optional(),
  voice: text(128).optional(),
})
const provider = z.strictObject({
  id: z.uuid(),
  kind,
  name: text(64),
  presetName: text(64).optional(),
  protocol,
  endpoint,
  enabled: z.boolean(),
  models: z.array(model).min(1).max(32),
  scope: z.strictObject({ skills: z.boolean(), tools: z.boolean(), team: z.boolean() }).optional(),
  threshold: z.number().min(0.05).max(0.95).optional(),
  minTools: z.int().min(1).max(100).optional(),
  region: z.enum(["cn", "intl"]).optional(),
  appId: text(128).optional(),
})
export type Provider = z.infer<typeof provider>
export type Model = z.infer<typeof model>
export type Kind = Provider["kind"]
export type PublicProvider = Provider & { hasKey: boolean; hasEngineId: boolean; registrationOnly?: boolean }
export type Snapshot = { revision: number; providers: PublicProvider[] }
export const slots: Record<Kind, Model["slot"][]> = {
  chat: ["chat"],
  embedding: ["embedding"],
  generation: ["image", "video", "3d"],
  voice: ["stt", "tts"],
  decision: ["decision"],
  search: ["search"],
}
function valid(p: Provider) {
  if (p.protocol === "anthropic" && p.kind !== "chat") return false
  if (p.protocol === "ollama" && p.kind !== "chat" && p.kind !== "embedding") return false
  const seen = new Set<string>()
  if ((p.kind === "decision") !== (p.threshold !== undefined && p.minTools !== undefined)) return false
  if (p.kind !== "decision" && (p.scope || p.threshold !== undefined || p.minTools !== undefined)) return false
  if ((p.kind !== "search" && p.region) || (p.kind !== "voice" && p.appId)) return false
  return p.models.every((m) => {
    if (!slots[p.kind].includes(m.slot) || (!p.enabled && m.preferred)) return false
    if (m.preferred && m.enabled === false) return false
    if (m.maxTokens && m.contextWindow && m.maxTokens > m.contextWindow) return false
    if (m.apiMode && p.protocol !== "openai") return false
    if (m.slot !== "chat" && (m.reasoning || m.contextWindow || m.images !== undefined || m.maxTokens || m.apiMode))
      return false
    if ((m.dimensions && m.slot !== "embedding") || (m.voice && m.slot !== "tts")) return false
    const id = ["chat", "embedding"].includes(m.slot) ? m.name : m.slot
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}
const revision = z.int().nonnegative()
export const documentSchema = z
  .strictObject({
    version: z.literal(1),
    revision,
    unchangedSince: z.record(z.string().regex(/^[a-f0-9-]{36}\/\d{1,2}$/i), revision).optional(),
    providers: z.array(provider.extend({ apiKey: key, engineId: key }).refine(valid)).max(100),
  })
  .refine(({ providers }) => {
    const ids = new Set<string>(),
      defaults = new Set<string>()
    for (const p of providers) {
      if (ids.has(p.id) || (p.engineId && p.kind !== "search")) return false
      ids.add(p.id)
      for (const m of p.models)
        if (m.preferred) {
          if (defaults.has(m.slot)) return false
          defaults.add(m.slot)
        }
    }
    return true
  })
export type Document = z.infer<typeof documentSchema>
export const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    revision,
    provider: provider.omit({ id: true }).extend({ id: z.uuid().optional() }).strict(),
    apiKey: editKey,
    engineId: editKey,
  }),
  z.strictObject({ action: z.literal("delete"), revision, id: z.uuid() }),
  z.strictObject({ action: z.literal("prefer"), revision, id: z.uuid(), slot, name: text(160) }),
])
export type Change = z.infer<typeof changeSchema>
export const probeSchema = z.strictObject({
  revision,
  id: z.uuid().optional(),
  kind: z.enum(["chat", "embedding"]),
  protocol,
  endpoint,
  apiKey: editKey,
  action: z.enum(["test", "list"]),
  apiMode: z.enum(["chat", "responses"]).optional(),
  model: text(160).optional(),
  reasoning: model.shape.reasoning,
  contextWindow: model.shape.contextWindow,
  maxTokens: model.shape.maxTokens,
})
