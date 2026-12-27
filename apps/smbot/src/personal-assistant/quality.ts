import { z } from "zod"
import type { Outcome } from "./harness.js"
import type { Workspace } from "./workspace.js"
import { cohort, digest, periodOf, periodKey, matches } from "./writing.js"

const identity = z.hex().length(24)
const sample = z.strictObject({
  room: z.uuid(),
  request: z.uuid(),
  review: z.enum(["aligned", "reordered"]).optional(),
  revisionOfDraft: z.boolean().optional(),
  family: identity.optional(),
  cycle: identity.optional(),
  method: z.uuid().optional(),
  version: z.int().positive().optional(),
  route: z.enum(["local", "shadow", "recall", "fallback"]),
  elapsed: z.int().nonnegative().optional(),
  matched: z.int().nonnegative().optional(),
  ranked: z.boolean().optional(),
  feedback: z.enum(["direct", "adopted", "rejected"]).optional(),
  // Only tasks generated after suspension may supply a replacement.
  repair: z.uuid().optional(),
})
export const sampleWindow = z.array(sample).max(96)
type Sample = z.infer<typeof sample>
export type QualityStore = { samples?: Sample[] }
export type Vote = NonNullable<Sample["feedback"]>

export function observe(doc: Workspace, room: string, request: string, input: string, o: Outcome) {
  if (!o.learnable || o.goal !== "answered" || o.evidence !== "reply") return
  const samples = (doc.samples ??= [])
  if (samples.some((s) => s.request === request)) return
  const group = cohort(input)
  const family = group?.family
  const cycle = family ? digest(periodKey(periodOf(input) ?? room)).slice(0, 24) : undefined
  const suspended = doc.learned?.filter((item) => item.repair && matches(input, item))
  const repair = suspended?.length === 1 ? suspended[0]?.repair : undefined
  const row: Sample = {
    room,
    request,
    review: o.draftReview,
    family,
    cycle,
    method: o.skillId,
    version: o.skillVersion,
    route: o.retrieval ?? "local",
    elapsed: o.recallMs,
    matched: o.matched,
    ranked: o.ranked,
    repair,
  }
  if (family && samples.some((r) => r.family === family && r.cycle === cycle)) row.revisionOfDraft = true
  samples.push(row)
  if (samples.length > 96) samples.shift()
  if (eligible(samples, row)) o.canConfirm = true
}

function eligible(rows: Sample[], row: Sample) {
  return (
    !!row.family &&
    !row.revisionOfDraft &&
    rows.slice(0, rows.indexOf(row)).some((r) => r.family === row.family && r.cycle !== row.cycle)
  )
}

export function mark(doc: QualityStore, room: string, request: string, vote: Vote) {
  const row = doc.samples?.find((s) => s.room === room && s.request === request)
  if (row) row.feedback = vote
  return row
}

export function canConfirm(doc: QualityStore, room: string, request: string) {
  const rows = doc.samples ?? []
  const row = rows.find((s) => s.room === room && s.request === request)
  return !!row && eligible(rows, row)
}

type Lookup = Pick<Sample, "route" | "elapsed" | "matched" | "ranked">

export function summarize(rows: Sample[], otherQueries: Lookup[] = []) {
  const count = (list: Sample[]) => ({
    total: list.length,
    direct: list.filter((r) => r.feedback === "direct").length,
    adopted: list.filter((r) => r.feedback === "direct" || r.feedback === "adopted").length,
    rejected: list.filter((r) => r.feedback === "rejected").length,
    unknown: list.filter((r) => !r.feedback).length,
  })
  const repeat = rows.filter((r) => eligible(rows, r))
  const remote = [...rows, ...otherQueries].filter((r) => r.route !== "local")
  const times = remote.flatMap((r) => (r.elapsed === undefined ? [] : [r.elapsed])).sort((a, b) => a - b)
  const revisions = rows.filter((r) => r.revisionOfDraft)
  return {
    drafts: count(rows),
    repeat: count(repeat),
    revisions: revisions.length,
    withSkill: count(repeat.filter((r) => r.method)),
    withoutSkill: count(repeat.filter((r) => !r.method)),
    retrieval: {
      calls: remote.length,
      fallback: remote.filter((r) => r.route === "fallback").length,
      hits: remote.filter((r) => r.matched).length,
      reordered: remote.filter((r) => r.ranked).length,
      p95: times[Math.ceil(times.length * 0.95) - 1] ?? null,
      recall: count(repeat.filter((r) => r.route === "recall")),
      baseline: count(repeat.filter((r) => r.route !== "recall")),
    },
  }
}

export function versionReport(doc: Workspace, id: string, version: number) {
  const used = (doc.samples ?? []).filter((r) => r.method === id && r.version === version)
  return {
    uses: used.length,
    adopted: used.filter((r) => r.feedback === "adopted" || r.feedback === "direct").length,
    rejected: used.filter((r) => r.feedback === "rejected").length,
    corrected: used.filter((r) => r.review === "reordered").length,
  }
}

export function report(doc: Workspace) {
  const rows = doc.samples ?? []
  const outcomes = doc.rooms.flatMap((r) => r.messages.flatMap((m) => (m.outcome ? [m.outcome] : [])))
  // Drafts may also be in the live transcript. Do not count a request
  // twice or let ordinary Q&A consume slots in the draft feedback window.
  const seen = new Set(rows.map(row => row.request))
  const otherQueries: Lookup[] = []
  for (const room of doc.rooms) {
    for (const { role, requestId, outcome } of room.messages) {
      if (role !== "assistant" || !requestId || seen.has(requestId) || !outcome?.retrieval || outcome.retrieval === "local") continue
      seen.add(requestId)
      otherQueries.push({ route: outcome.retrieval, elapsed: outcome.recallMs, matched: outcome.matched, ranked: outcome.ranked })
    }
  }
  return {
    ...summarize(rows, otherQueries),
    work: {
      fulfilled: outcomes.filter((o) => o.goal === "fulfilled" && o.evidence !== "member").length,
      uncertain: outcomes.filter((o) => o.effect === "uncertain").length,
      corrected: outcomes.filter((o) => o.corrected).length,
      natural: outcomes.filter((o) => o.natural).length,
      interrupted: outcomes.filter((o) => o.goal === "interrupted").length,
      followUps: doc.tasks?.length ?? 0,
      done: doc.tasks?.filter((t) => t.done).length ?? 0,
      missed: outcomes.filter((o) => o.followUpError).length,
    },
  }
}
