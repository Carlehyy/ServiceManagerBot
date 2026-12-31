import type { DatabaseSync } from "node:sqlite"
import { StringDecoder } from "node:string_decoder"
import { z } from "zod"

const ms = z.int().nonnegative().optional()
const trace = z.object({
  phase: z.enum(["plan", "recover", "execute"]),
  tier: z.int().min(1).max(3).optional(),
  signals: z.array(z.string().max(40)).max(24).optional(),
  urgent: z.boolean().optional(),
  comparison: z.boolean().optional(),
  source: z.enum(["成员指定", "事件策略", "服务默认"]).optional(),
  effort: z.enum(["low","medium","high","max","none","default","enabled","disabled","adaptive"]).optional(),
  firstByte: ms, firstText: ms, response: ms, validation: ms,
})
export type Profile = z.infer<typeof trace>
export function readProfile(value: unknown) {
  if (typeof value !== "string") return
  try { return trace.safeParse(JSON.parse(value)).data } catch { return }
}

// Observe at the HTTPS boundary, before the proxy buffers the stream. Never store frame contents.
export function measureStream(profile: Pick<Profile,"firstByte" | "firstText">, elapsed: () => number) {
  const decoder = new StringDecoder("utf8")
  let line = ""
  return (chunk: Buffer) => {
    if (profile.firstText !== undefined || !chunk.length) return
    profile.firstByte ??= elapsed()
    const lines = (line + decoder.write(chunk)).split("\n")
    line = lines.pop()!
    if (line.length > 65536) line = ""
    for (const data of lines) {
      if (!data.startsWith("data:")) continue
      try {
        const frame = JSON.parse(data.slice(5))
        const text = frame?.choices?.[0]?.delta?.content ??
          (frame?.type === "response.output_text.delta" ? frame.delta :
          frame?.delta?.type === "text_delta" ? frame.delta.text : undefined)
        if (typeof text === "string" && text.trim()) {
          profile.firstText = elapsed()
          return
        }
      } catch { /* The worker, not this timing observer, decides whether a response is usable. */ }
    }
  }
}

interface RequestSettings {
  reasoning_effort?: unknown
  reasoning?: { effort?: unknown }
  output_config?: { effort?: unknown }
  thinking?: { type?: unknown }
}
export function observeRequest(profile: Profile, body: RequestSettings) {
  const effort = body.reasoning_effort ?? body.reasoning?.effort ?? body.output_config?.effort ?? body.thinking?.type
  profile.effort = trace.shape.effort.safeParse(effort).data ?? "default"
  const start = performance.now()
  const elapsed = () => Math.max(0, Math.round(performance.now() - start))
  return { chunk: measureStream(profile, elapsed), done() { profile.response = elapsed() } }
}

// One row per finished planning round. Charge every retry and backup to the original tier.
export function analysisStats(db: DatabaseSync, owner: number, now: number) {
  const rows = db.prepare(`SELECT first.profile, count(*) calls, max(a.action='完成') ok,
      max(a.role='备用模型') backup, max(a.action='升级分析') escalated,
      max(0, r.finished_at-r.started_at) elapsed,
      CASE WHEN count(a.reasoning)=count(*) THEN sum(a.reasoning) END reasoning
    FROM sr_steps s JOIN smart_routing_runs r ON r.id=s.run AND r.owner_id=s.owner AND r.item_id=s.item
    JOIN sr_model_attempts first ON first.step=s.seq AND first.ordinal=1
    JOIN sr_model_attempts a ON a.step=s.seq
    WHERE s.owner=? AND s.kind='开始办理' AND s.at>? AND s.at<=? AND r.finished_at IS NOT NULL
      AND first.profile IS NOT NULL GROUP BY s.seq ORDER BY elapsed`).all(owner, now-86400000, now)
  const groups = new Map<number, typeof rows>()
  for (const row of rows) {
    const tier = readProfile(row.profile)?.tier
    if (!tier) continue
    const group = groups.get(tier) ?? []
    group.push(row)
    groups.set(tier, group)
  }
  return Array.from(groups, ([tier, group]) => {
    const total = group.length
    const reported = group.filter(r => r.reasoning != null)
    return {
      tier, total, firstPass: group.filter(r => r.calls === 1 && r.ok).length,
      backup: group.filter(r => r.backup).length, escalated: group.filter(r => r.escalated).length,
      failed: group.filter(r => !r.ok).length, reported: reported.length,
      meanReasoning: reported.length ? Math.round(reported.reduce((sum,r) => sum + Number(r.reasoning), 0) / reported.length) : null,
      p50: Number(group[Math.ceil(total * .5) - 1]!.elapsed),
      p95: Number(group[Math.ceil(total * .95) - 1]!.elapsed),
    }
  }).sort((a,b) => a.tier - b.tier)
}
