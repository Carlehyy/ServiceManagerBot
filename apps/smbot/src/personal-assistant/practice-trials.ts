import { z } from "zod"

// An assignment is made in the read-only preview, before the member can
// confirm the project. Never infer a control from a missing reminder.
export const assignment = z.strictObject({
  group: z.uuid(),
  pair: z.uuid(),
  second: z.boolean(),
  shown: z.boolean(),
  variant: z.enum(["original", "review"]),
  method: z.enum(["usual", "deadline"]),
  size: z.int().min(2).max(20),
  append: z.boolean(),
})
export type Assignment = z.infer<typeof assignment>
export type Result = "onTime" | "deadline" | "late" | "reworked" | "deviation" | "pending" | "unknown" | "alternative"
export type Observation = { trial?: Assignment; result: Result }
type Context = Pick<Assignment, "group" | "method" | "size" | "append">

function comparable(a: Context, b: Context) {
  return a.group === b.group && a.size === b.size && a.append === b.append && a.method === b.method
}

// Timely delivery without a reopen is the business signal. Merely following
// the suggestion is not success, and a different order can still work.
function score(result: Result) {
  if (result === "reworked" || result === "late") return 0
  if (result === "onTime" || result === "deadline" || result === "deviation") return 1
}

function compare(rows: Observation[], variant: Assignment["variant"]) {
  const pairs = new Map<string, Observation[]>()
  for (const row of rows) {
    const t = row.trial
    if (t?.variant !== variant) continue
    const pair = pairs.get(t.pair) ?? []
    pair.push(row)
    pairs.set(t.pair, pair)
  }
  let wins = 0,
    losses = 0,
    ties = 0,
    withHint = 0,
    withoutHint = 0,
    unresolved = 0
  const open: Assignment[] = []
  for (const pair of pairs.values()) {
    const first = pair[0]!,
      second = pair[1]
    const a = first.trial!,
      b = second?.trial
    if (pair.length === 1 && !a.second && first.result !== "unknown") open.push(a)
    const x = score(first.result),
      y = second && score(second.result)
    if (
      pair.length !== 2 ||
      !b ||
      a.second ||
      !b.second ||
      !comparable(a, b) ||
      a.shown === b.shown ||
      x === undefined ||
      y === undefined
    ) {
      unresolved++
      continue
    }
    withHint += a.shown ? x : y
    withoutHint += a.shown ? y : x
    if (x === y) ties++
    else if (x > y === a.shown) wins++
    else losses++
  }
  return { wins, losses, ties, withHint, withoutHint, unresolved, open }
}

// Replaying a bounded ledger makes late outcomes, deletion, pause and restart
// reversible without a second source of truth or mutations of project data.
export function evaluate(rows: Observation[], method: Context["method"]) {
  const same: Observation[] = []
  let clean = 0
  for (const row of rows) {
    if (row.trial?.method === method) {
      // A new original round can follow a review only after recovery.
      // Keep that boundary even as older pairs leave the 12-project window.
      if (row.trial.variant === "original" && !row.trial.second && same.at(-1)?.trial?.variant === "review")
        same.length = 0
      same.push(row)
    }
    clean = !row.trial && row.result === (method === "usual" ? "onTime" : "deadline") ? clean + 1 : 0
    if (clean < 2 || !same.length) continue
    const policy = decide(same)
    // Three matched ties are evidence of no observed gain. Leave six
    // successes alone, while retaining the six paired receipts as evidence.
    if (policy.stage === "withdrawn" && clean >= (policy.review.ties >= 3 ? 6 : 2)) same.length = 0
  }
  return decide(same)
}

function decide(same: Observation[]) {
  const original = compare(same, "original")
  const review = compare(same, "review")
  const challenged =
    original.losses > 0 || (original.ties >= 3 && !original.wins) || same.some((r) => r.trial!.variant === "review")
  const better = review.wins >= 2 && !review.losses
  const latestShown = same
    .filter((r) => r.trial!.variant === "review" && r.trial!.shown && score(r.result) !== undefined)
    .at(-1)
  const failed =
    (better && latestShown && score(latestShown.result) === 0) || review.losses > 0 || (!better && review.ties >= 3)
  const stage = !challenged ? "original" : failed ? "withdrawn" : better ? "promoted" : "review"
  const describe = (v: typeof original) => {
    const n = v.wins + v.losses + v.ties
    const rates = n ? "（有提示 " + v.withHint + "/" + n + "，无提示 " + v.withoutHint + "/" + n + "）" : ""
    const waiting = v.unresolved ? "，未配齐或结果未定 " + v.unresolved : ""
    return v.wins + " 胜、" + v.losses + " 负、" + v.ties + " 平" + rates + waiting
  }
  const detail = same.length
    ? "按期且未返工的同类项目对照：原提示 " +
      describe(original) +
      (challenged ? "。复核提示 " + describe(review) : "") +
      "。" +
      {
        original: "继续观察原提示。",
        review: "暂停原提示，试用复核提示。",
        promoted: "已改用复核提示。",
        withdrawn: "复核提示已撤回，暂停提供这项建议。",
      }[stage]
    : ""
  return { original, review, stage, detail }
}

export function assign(policy: ReturnType<typeof evaluate>, context: Context, planId: string) {
  if (policy.stage === "withdrawn") return
  const variant = policy.stage === "original" ? "original" : "review"
  const prior = policy[variant].open.find((t) => comparable(t, context))
  // Registry allocates an independent UUIDv4, outside the model and client.
  return {
    ...context,
    variant,
    pair: prior?.pair ?? planId,
    second: !!prior,
    shown: prior ? !prior.shown : parseInt(planId[0]!, 16) < 8,
  } satisfies Assignment
}
