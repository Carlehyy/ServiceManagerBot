import { firstBodyLine, reportPlaceholder } from "./writing.js"
import { z } from "zod"
import { reviewDraft } from "./draft-review.js"
import type { Insight } from "./reflection.js"
import type { Outcome } from "./harness.js"

// Kept inside one insight revision. There is no copy of the question,
// draft or tool arguments. A withdrawn source can be removed by reference.
const windowSize = 12
export const effects = z
  .array(
    z.strictObject({
      room: z.uuid(),
      request: z.uuid(),
      unit: z.hex().length(24),
      seq: z.int().nonnegative(),
      check: z.enum(["matched", "repaired", "missed", "unknown", "preview"]),
      rechecked: z.literal(true).optional(),
      shared: z.boolean().optional(),
      vote: z.enum(["adopted", "rejected"]).optional(),
      signal: z.enum(["helped", "retry", "unwanted"]).optional(),
      committed: z.boolean().optional(),
    }),
  )
  .max(windowSize)
type Effect = z.infer<typeof effects>[number]
export type EffectStore = { insights?: Insight[]; reflectionOff?: boolean; revision?: number }
export type Delivery = { item: Insight; label: string; unit: string; recheck?: true }

// Only a measurable order failure justifies a stronger formatting instruction.
// A refusal or an unrelated edit is never a reason to push the preference harder.
export function needsRecheck(item: Insight, unit: string) {
  if (item.cue !== "risk" && item.cue !== "conclusion") return
  if (item.sources.some((s) => s.unit === unit) || item.effects?.some((row) => row.unit === unit)) return
  const last = item.effects
    ?.slice()
    .reverse()
    .find((row) => row.check !== "unknown" || row.signal || row.vote)
  if (last && !last.signal && !last.vote && (last.check === "missed" || last.check === "repaired")) return true
}

// Pair the exact same draft before/after the safe transformation. Only
// field order is measurable. No second generation, external write or judge.
export function checkStyle(
  cue: Insight["cue"],
  text: string,
  allowRepair = false,
): { check: Effect["check"]; text: string } {
  const unknown = { check: "unknown" as const, text }
  if (!text.trim() || /[`]|^\s*>/mu.test(text)) return unknown
  if (cue === "risk" || cue === "conclusion") {
    const review = reviewDraft(text, cue)
    if (allowRepair && review?.status === "reordered" && reviewDraft(review.text, cue)?.status === "aligned")
      return { check: "repaired", text: review.text }
    const line = firstBodyLine(text)
    const field =
      /^(?:#{1,4}\s+)?(?:\*\*)?(?:(风险|结论)(?:\*\*)?[：:]|【(风险|结论)】[：:]?)(?:\*\*)?\s*([^*\s].*)/u.exec(line)
    if (field) {
      if (reportPlaceholder(field[3]!)) return unknown
      const lead = field[1] ?? field[2]
      return { check: lead === (cue === "risk" ? "风险" : "结论") ? "matched" : "missed", text }
    }
    if (review?.status === "reordered") return { check: "missed", text }
  }
  if (cue === "table") {
    if (/^\s*\|?\s*:?-{3,}:?\s*\|\s*:?-{3,}:?/mu.test(text)) return { check: "matched", text }
    if (!/[|\t]|<table/iu.test(text) && text.length >= 48) return { check: "missed", text }
  }
  if (cue === "bullets") {
    if ((text.match(/^[ \t]*(?:(?:[-*]|\d{1,2}[.)])[ \t]+|(?:•|\d{1,2}、)[ \t]*)\S/gmu) ?? []).length >= 2)
      return { check: "matched", text }
  }
  // Subjective brevity/detail are never judged from character counts.
  return unknown
}

function verdict(row: Effect) {
  if (row.signal === "unwanted" || row.signal === "retry") return "negative"
  if (row.signal === "helped" && row.vote !== "rejected") return "positive"
  if (row.check === "missed") return "miss"
  if (!row.shared && (row.check === "matched" || row.check === "repaired")) {
    if (row.vote === "adopted") return "positive"
    if (row.vote === "rejected") return "rejection"
  }
  return "unknown"
}

export function attribution(item: Pick<Insight, "effects">) {
  const rows = item.effects ?? []
  const decisions = rows.map(verdict).filter((v) => v !== "unknown")
  const last = decisions.slice(-3)
  // A conforming answer without feedback is evidence of compliance, but
  // tells us nothing about user utility. It breaks only the format streak.
  const lastChecks = rows
    .filter((r) => r.check === "missed" || r.check === "matched" || r.check === "repaired")
    .slice(-3)
  // One rejected answer says little about a preference. Keep a reversible
  // hold after repeated, independent failures, never from inactivity.
  const reason =
    last.length !== 3
      ? undefined
      : last.every((v) => v === "miss") && lastChecks.every((r) => r.check === "missed")
        ? "missed"
        : last.every((v) => v === "negative")
          ? "corrected"
          : last.every((v) => v === "rejection")
            ? "rejected"
            : undefined
  return {
    uses: rows.length,
    rechecked: rows.filter((r) => r.rechecked).length,
    recovered: rows.filter((r) => r.rechecked && r.check === "matched").length,
    matched: rows.filter((r) => r.check === "matched" || r.check === "repaired").length,
    repaired: rows.filter((r) => r.check === "repaired").length,
    missed: rows.filter((r) => r.check === "missed").length,
    committed: rows.filter((r) => r.committed).length,
    previews: rows.filter((r) => r.check === "preview").length,
    supported: decisions.filter((v) => v === "positive").length,
    corrected: decisions.filter((v) => v === "negative").length,
    rejected: decisions.filter((v) => v === "rejection").length,
    unknown: rows.length - decisions.length,
    reason,
  }
}

export function priority(item: Insight) {
  const a = attribution(item)
  return a.supported - a.corrected - a.rejected - a.missed
}

// Called once after verification, before persistence. Count the first
// eligible exposure per independent task. A repeated draft is not a trial.
export function trackDelivery(
  doc: EffectStore,
  room: string,
  request: string,
  deliveries: Delivery[],
  answer: { text: string; outcome: Outcome },
) {
  const o = answer.outcome
  const preview = o.evidence === "plan" && o.goal === "waiting"
  if (
    doc.reflectionOff ||
    !o.experience?.length ||
    o.skillId ||
    o.followUpId ||
    o.taskId ||
    (!preview && (o.goal !== "answered" || o.effect !== "none" || o.evidence !== "reply"))
  )
    return
  for (const { item, label, unit, recheck } of deliveries) {
    if (
      !doc.insights?.includes(item) ||
      item.paused ||
      item.sources.length < 2 ||
      !o.experience.includes(label) ||
      attribution(item).reason
    )
      continue
    const result = preview
      ? { check: "preview" as const, text: answer.text }
      : checkStyle(item.cue, answer.text, !!o.learnable)
    if (result.check === "repaired") {
      answer.text = result.text
      o.draftReview = "reordered"
    }
    if (item.sources.some((s) => s.unit === unit || s.request === request)) continue
    const rows = (item.effects ??= [])
    if (rows.some((r) => r.unit === unit || r.request === request)) continue
    rows.push({
      room,
      request,
      unit,
      seq: doc.revision ?? 0,
      check: result.check,
      rechecked: recheck,
      shared: deliveries.length > 1 || undefined,
    })
    if (rows.length > windowSize) rows.shift()
  }
}

export function linkVote(doc: EffectStore, room: string, request: string, vote: "adopted" | "rejected") {
  for (const item of doc.insights ?? []) {
    const row = item.effects?.find((r) => r.room === room && r.request === request)
    if (!row || row.shared || row.check === "preview") continue
    // Retraction must also invalidate earlier credit when learning is off.
    if (doc.reflectionOff || item.paused) {
      if (vote === "rejected") {
        delete row.vote
        if (row.signal === "helped") delete row.signal
      }
    } else row.vote = vote
  }
}

// Single-purpose follow-ups only. Do not attribute an unqualified "thanks"
// or credit each component of a bundle for the entire task.
export function followUpEffect(doc: EffectStore, room: string, request: string, text: string) {
  if (doc.reflectionOff) return
  for (const item of doc.insights ?? []) {
    if (item.paused) continue
    const row = item.effects?.find((r) => r.room === room && r.request === request)
    if (!row || row.signal) continue
    const message = text.trim().replace(/[。！!]$/u, "")
    const order = item.cue === "risk" || item.cue === "conclusion"
    const layout = item.cue === "bullets" || item.cue === "table"
    if ((message.startsWith("这个顺序") && !order) || (message.startsWith("这个格式") && !layout)) continue
    if (row.check === "preview") {
      if (/^(?:这个|刚才的)?提醒(?:很有用|有帮助|帮到我了)$/u.test(message)) row.signal = "helped"
      if (/^(?:这个|刚才的)?提醒(?:没必要|没用|多余了|没有帮助)$/u.test(message)) row.signal = "unwanted"
    } else if (!row.shared && /^(?:这样回答|这个格式|这个顺序|这样写)(?:很好|很合适|正合适|很有用)$/u.test(message))
      row.signal = "helped"
    else if (!row.shared && /^(?:这个格式|这个顺序|这种写法)(?:不好|不合适|不适合我)$/u.test(message))
      row.signal = "unwanted"
    else if (
      (item.cue === "brief" && /^(?:还是|仍然)太(?:长|啰嗦)了?$/u.test(message)) ||
      (item.cue === "detail" && /^(?:还是|仍然)(?:太简略|不够详细)了?$/u.test(message)) ||
      (item.cue === "table" && /^(?:还是|怎么又)没用表格$/u.test(message)) ||
      (item.cue === "bullets" && /^(?:还是|怎么又)没分点$/u.test(message)) ||
      (item.cue === "conclusion" && /^还是没先(?:说|给)结论$/u.test(message)) ||
      (item.cue === "risk" && /^还是没先(?:说|列)风险$/u.test(message))
    )
      row.signal = "retry"
  }
}
