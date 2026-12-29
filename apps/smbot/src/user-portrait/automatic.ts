import { z } from "zod"
import { entry, fingerprint, key, type Sample } from "./insights.js"

const hour = 3600000
const instant = z.int().nonnegative()
export const automation = z.strictObject({
  model: key.optional(),
  since: instant,
  baseline: z.array(key).max(129).optional(),
  processed: z.array(key).max(512),
  pending: instant.optional(),
  attempts: z.array(instant).max(3),
  failed: z.boolean().optional(),
})
export type Automation = z.infer<typeof automation>
type Item = z.infer<typeof entry>

export function budget(auto: Automation, now: number) {
  const attempts = auto.attempts.filter((t) => t > now - 24 * hour)
  const next = Math.max(
    attempts.length === 3 ? attempts[0]! + 24 * hour : 0,
    attempts.length ? attempts.at(-1)! + 4 * hour : 0,
  )
  return { attempts, next }
}

// The assistant's committed request ledger bounds its history. Never infer age from
// room order, file mtime, or first appearance in the manual picker.
export function enrolled(rows: Sample[], auto: Automation) {
  return rows.filter((row) =>
    row.source === "数字员工"
      ? row.at !== undefined && row.at > auto.since
      : !!row.request && !!auto.baseline && !auto.baseline.includes(row.request),
  )
}

export function batch(rows: Sample[], auto: Automation) {
  const eligible = enrolled(rows, auto)
  const fresh = new Set<string>()
  const selected: Sample[] = []
  let remaining = 4000
  for (const row of eligible) {
    if (auto.processed.includes(row.id) || row.text.length > remaining) continue
    selected.push(row)
    fresh.add(row.id)
    remaining -= row.text.length
    if (fresh.size >= 24) break
  }
  // Only previously processed evidence from this enrollment can supply cross-batch context.
  let context = 1200
  for (const row of eligible) {
    if (!auto.processed.includes(row.id) || row.text.length > context) continue
    selected.push(row)
    context -= row.text.length
    if (selected.length >= fresh.size + 4) break
  }
  return { selected, fresh }
}

export function due(auto: Automation, count: number, now: number) {
  if (!count || !auto.model || budget(auto, now).next > now) return false
  const age = now - (auto.pending ?? now)
  return age >= (count >= 2 ? 30000 : 6 * hour)
}

const normalized = (text: string) => text.replace(/[\s\p{P}]/gu, "").toLowerCase()
const evidence = (item: Item) => fingerprint([...item.refs].sort())
function same(a: Item, b: Item) {
  return (
    a.category === b.category &&
    (normalized(a.text) === normalized(b.text) || (a.category === "discovery" && evidence(a) === evidence(b)))
  )
}

// Preserve unrelated dimensions on an incremental update. Rewording or
// reordering existing evidence must not create a second notification.
export function mergeItems(old: Item[], additions: Item[], unread: string[]) {
  const items: Item[] = []
  const alerts: string[] = []
  for (const item of [...additions, ...old]) {
    if (items.some((other) => same(other, item))) continue
    if (items.filter((other) => item.category === other.category).length >= (item.category === "discovery" ? 2 : 3))
      continue
    items.push(item)
    if (item.category === "discovery") {
      const prior = old.find((other) => same(other, item))
      if (!prior || unread.includes(evidence(prior))) alerts.push(evidence(item))
    }
  }
  return { items, unread: alerts }
}

export function alerts(items: Item[], unread: string[]) {
  return items.filter((i) => i.category === "discovery" && unread.includes(evidence(i))).map(evidence)
}
