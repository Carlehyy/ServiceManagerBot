import { z } from "zod"
import type { DatabaseSync } from "node:sqlite"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { hashText, multiline, revisionSchema, RoutingError } from "./models.js"

const agent = z.string().regex(ACP_AGENT_ID)
const profileSchema = z.strictObject({
  enabled: z.boolean(),
  agentId: z.union([agent, z.literal("")]),
  principles: multiline.refine(text => text.length <= 4000),
  delegates: z.array(z.strictObject({
    agentId: agent,
    capability: multiline.refine(text => text.length > 0 && text.length <= 300),
  })).max(30),
})
function validProfile(value: z.infer<typeof profileSchema>) {
  const ids = new Set(value.delegates.map(entry => entry.agentId))
  return (!value.enabled || !!value.agentId) && !ids.has(value.agentId) && ids.size === value.delegates.length
}
export const assistantRequest = profileSchema.extend({ revision: revisionSchema }).refine(validProfile)
export type AssistantSettings = z.infer<typeof assistantRequest>
const initial = { enabled: false, agentId: "", principles: "", delegates: [] }
export const ASSISTANT_SCHEMA = `
CREATE TABLE IF NOT EXISTS sr_assistants (
  owner_id INTEGER PRIMARY KEY, profile TEXT NOT NULL, revision TEXT NOT NULL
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
  const row = db.prepare("SELECT profile,revision FROM sr_assistants WHERE owner_id=?").get(owner)
  if (!row) return { ...initial, revision: hashText(JSON.stringify(initial)) }
  try {
    const profile = String(row.profile)
    const parsed = profileSchema.refine(validProfile).parse(JSON.parse(profile))
    if (hashText(profile) === row.revision) return { ...parsed, revision: row.revision }
  } catch { /* 损坏配置不能用于执行或委派 */ }
  throw new RoutingError(503, "assistant_invalid", "超级助理设置无法读取")
}

export function writeAssistant(db: DatabaseSync, owner: number, input: AssistantSettings) {
  const { revision, ...profile } = assistantRequest.parse(input)
  if (revision !== readAssistant(db, owner).revision) {
    throw new RoutingError(409, "assistant_conflict", "超级助理设置已更新，请刷新后重新保存")
  }
  const json = JSON.stringify(profile)
  db.prepare(`INSERT INTO sr_assistants(owner_id,profile,revision) VALUES(?,?,?)
    ON CONFLICT(owner_id) DO UPDATE SET profile=excluded.profile,revision=excluded.revision`)
    .run(owner, json, hashText(json))
  return readAssistant(db, owner)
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
