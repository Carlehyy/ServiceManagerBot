import { attach, type Entry, type Snapshot } from "./ledger.js"
import { hash } from "./sources.js"
import type { Diagnosis } from "./diagnosis.js"
import { ruleFinding, type Observation } from "./checks.js"

export function eligible(r: Entry, s: Snapshot, includePending = true) {
  if (!r.checked || !r.ai || r.concealed || r.parent || r.manual || r.positive) return false
  return [r, ...(r.extras ?? [])].every((e) => {
    if (!e.issue) return !e.parent
    const v = s.reviews.get(e.issue)
    return !!(includePending && !e.manual && v && v.state === "待复核" && !v.events.length && !v.change && !v.feedback)
  })
}
export const verdict = (r: Entry) => r.decision?.verdict ?? r.ai?.verdict

export function assess(raw: Diagnosis, observations: Observation[]) {
  const hard = observations.find((o) => o.kind !== "耗时异常")
  if (hard && (raw.verdict !== "问题" || raw.category === "效率与成本")) return ruleFinding(hard)
  if (observations.length && !["问题", "疑似问题"].includes(raw.verdict)) return ruleFinding(observations[0]!)
  return raw
}

// One turn may require distinct owners and regression checks for content and latency.
// Keep separate review threads without counting another model call or user task.
export function recordChecks(s: Snapshot, r: Entry, observations: Observation[], now: number) {
  r.observations = []
  for (const o of observations) {
    const finding = ruleFinding(o)
    let support = r
    if (o.kind === "耗时异常" && r.finding?.category !== finding.category) {
      const existing = r.extras?.find((c) => c.ruleKind === o.kind)
      if (existing) {
        support = existing
        const v = existing.issue && s.reviews.get(existing.issue)
        if (v && !existing.manual && v.state === "待复核" && !v.events.length) {
          existing.finding = finding
          v.revision++
        }
      } else {
        support = {
          key: hash([r.key, o.kind]),
          parent: r.key,
          ref: r.ref,
          signature: r.signature,
          status: r.status,
          unit: r.unit,
          environment: r.environment,
          elapsed: r.elapsed,
          checked: now,
          tries: 0,
          ruleKind: o.kind,
          finding,
        }
        attach(s, support, now)
        s.entries.set(support.key, support)
        r.extras ??= []
        r.extras.push(support)
      }
    }
    r.observations.push({ ...o, issue: support.issue })
  }
}
