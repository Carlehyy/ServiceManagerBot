import { statement } from "./statements.js"
import { z } from "zod"
import type { DatabaseSync } from "node:sqlite"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { hashText, multiline, revisionSchema, RoutingError } from "./models.js"

// Outside the ACP id alphabet. Never selectable as a delegate or direct rule target.
export const PERSONAL = "@personal"
export interface AttemptMetrics {
  profile?: import("./telemetry.js").Profile
  model?: string
  provider?: string
  budget?: number
  input?: number
  output?: number
  reasoning?: number
}

export interface PersonalLead {
  id: typeof PERSONAL
  name: string
  fingerprint: string
  /** Stable across model changes within the same account and authorized provider. */
  binding?: string
  legacyFingerprint?: string
  infer(prompt: string, signal: AbortSignal, topic: string, retry?: "truncated" | "compact", metrics?: AttemptMetrics): Promise<{ text: string }>
  fallback?: { id: string; infer: PersonalLead["infer"] }
}

const agent = z.string().regex(ACP_AGENT_ID)
const profileSchema = z.strictObject({
  enabled: z.boolean(),
  agentId: z.union([agent, z.literal(""), z.literal(PERSONAL)]),
  principles: multiline.refine(text => text.length <= 4000),
  reminder: z.enum(["silent", "needed", "first", "urgent"]).optional(),
  urgentKeywords: multiline.refine(text => text.length <= 300).optional(),
  askWhen: multiline.refine(text => text.length <= 1000).optional(),
  delegates: z
    .array(
      z.strictObject({
        agentId: agent,
        capability: multiline.refine(text => text.length > 0 && text.length <= 300),
      }),
    )
    .max(30),
})
function validProfile(value: z.infer<typeof profileSchema>) {
  const ids = new Set(value.delegates.map(entry => entry.agentId))
  return (!value.enabled || !!value.agentId) && !ids.has(value.agentId) && ids.size === value.delegates.length
}
const storedProfile = profileSchema.refine(validProfile)
export const assistantRequest = profileSchema.extend({ revision: revisionSchema }).refine(validProfile)
export type AssistantSettings = z.infer<typeof assistantRequest>
const initial = { enabled: false, agentId: "", principles: "", delegates: [] }
export const ASSISTANT_SCHEMA = `
CREATE TABLE IF NOT EXISTS sr_assistants (
  owner_id INTEGER PRIMARY KEY, profile TEXT NOT NULL, revision TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sr_handoff (
  owner_id INTEGER PRIMARY KEY, previous TEXT NOT NULL, active_revision TEXT NOT NULL, legacy_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sr_legacy_rules (
  owner_id INTEGER PRIMARY KEY, rules_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sr_coordination (
  item_id TEXT PRIMARY KEY REFERENCES sr_items(id) ON DELETE CASCADE,
  revision TEXT NOT NULL, supervisor_id TEXT NOT NULL, supervisor_name TEXT NOT NULL, supervisor_fingerprint TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('plan','execute','recover')),
  worker_fingerprint TEXT, instruction TEXT, recoveries INTEGER NOT NULL DEFAULT 0
);
`

// 助理设置单独做并发控制。保存原则不能改动直接规则或启用总开关。
export function readAssistant(db: DatabaseSync, owner: number): AssistantSettings {
  const row = statement(db, "SELECT profile,revision FROM sr_assistants WHERE owner_id=?").get(owner)
  if (!row) return { ...initial, revision: hashText(JSON.stringify(initial)) }
  try {
    const profile = String(row.profile)
    const parsed = storedProfile.parse(JSON.parse(profile))
    if (hashText(profile) === row.revision) return { ...parsed, revision: row.revision }
  } catch { /* 损坏配置不能用于执行或委派 */ }
  throw new RoutingError(503, "assistant_invalid", "超级助理设置无法读取")
}

// A change of lead alone preserves open work. A policy edit invalidates the prior grant.
// Keep the old id for the member's explicit rollback, never as an automatic delegate.
export function handoff(db: DatabaseSync, owner: number, active: AssistantSettings) {
  const row = statement(db, "SELECT * FROM sr_handoff WHERE owner_id=?").get(owner)
  if (!row) return
  const legacyId = agent.safeParse(row.legacy_id).data
  if (!legacyId) return
  if (row.active_revision !== active.revision || !active.enabled || !row.previous) return { legacyId }
  const previous = assistantRequest.parse(JSON.parse(String(row.previous)))
  const { revision, ...profile } = previous
  if (!previous.enabled || hashText(JSON.stringify(profile)) !== revision ||
      previous.principles !== active.principles || previous.askWhen!==active.askWhen ||
      previous.agentId !== (active.agentId === PERSONAL ? legacyId : PERSONAL)) return { legacyId }
  const delegates = previous.delegates.filter(d => active.delegates.some(
    a => a.agentId === d.agentId && a.capability === d.capability))
  return { legacyId, previous: { ...previous, delegates } }
}

export function writeAssistant(db: DatabaseSync, owner: number, input: AssistantSettings) {
  const { revision, ...profile } = assistantRequest.parse(input)
  const current = readAssistant(db, owner)
  if (revision !== current.revision) {
    throw new RoutingError(409, "assistant_conflict", "超级助理设置已更新，请刷新后重新保存")
  }
  const json = JSON.stringify(profile)
  db.prepare(`INSERT INTO sr_assistants(owner_id,profile,revision) VALUES(?,?,?)
    ON CONFLICT(owner_id) DO UPDATE SET profile=excluded.profile,revision=excluded.revision`)
    .run(owner, json, hashText(json))
  const next = readAssistant(db, owner)
  if (current.revision === next.revision) return next
  // Delivery preferences never change task permissions or reset an existing handoff.
  const grants = ({revision,reminder,urgentKeywords,...rest}: AssistantSettings) => JSON.stringify(rest)
  if (grants(current) === grants(next)) {
    db.prepare(`UPDATE sr_coordination SET revision=? WHERE revision=? AND supervisor_id=?
      AND item_id IN (SELECT id FROM sr_items WHERE owner_id=? AND status NOT IN ('closed','completed'))`)
      .run(next.revision,current.revision,current.agentId,owner)
    db.prepare("UPDATE sr_handoff SET active_revision=? WHERE owner_id=? AND active_revision=?")
      .run(next.revision,owner,current.revision)
    return next
  }
  const switching = current.agentId && next.agentId && (current.agentId === PERSONAL) !== (next.agentId === PERSONAL)
  if (switching) {
    const legacyId = current.agentId === PERSONAL ? next.agentId : current.agentId
    const compatible = current.enabled && next.enabled && current.principles === next.principles && current.askWhen===next.askWhen &&
      next.delegates.every(d => current.delegates.some(a => a.agentId === d.agentId && a.capability === d.capability))
    const returning = compatible ? handoff(db, owner, current)?.previous : undefined
    // Returning after pruning a delegate changes the profile hash. Retain the same lead and
    // fingerprints on open threads, under the reduced grants only.
    if (returning?.agentId === next.agentId && returning.revision !== next.revision &&
        next.delegates.every(d => returning.delegates.some(a => a.agentId === d.agentId && a.capability === d.capability))) {
      db.prepare(`UPDATE sr_coordination SET revision=? WHERE revision=? AND supervisor_id=?
        AND item_id IN (SELECT id FROM sr_items WHERE owner_id=? AND status NOT IN ('closed','completed'))`)
        .run(next.revision, returning.revision, next.agentId, owner)
    }
    db.prepare("INSERT OR REPLACE INTO sr_handoff VALUES(?,?,?,?)")
      .run(owner, compatible ? JSON.stringify(current) : "", next.revision, legacyId)
  } else {
    db.prepare("UPDATE sr_handoff SET previous='' WHERE owner_id=?").run(owner)
  }
  return next
}

export interface Supervisor {
  revision: string
  agentId: string
  name: string
  fingerprint: string | null
}
export interface Assignment {
  agentId: string
  name: string
  fingerprint: string
  instruction: string
}
