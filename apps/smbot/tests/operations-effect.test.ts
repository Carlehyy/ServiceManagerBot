import { it, expect } from "vitest"
import { evaluate, freeze, distribution, type Population, type Watch } from "../src/operations/effect.js"
const day = 86400000,
  since = day * 10
function group() {
  const g: Population = {
    cases: [],
    controls: [],
    unknown: [],
    first: new Map(),
    signal: "receipt",
    urgent: true,
  }
  function add(n: number, offset: number, lane: "cases" | "controls" | "unknown") {
    for (let i = 0; i < n; i++) {
      const key = "unit-" + g.first.size,
        at = since + offset,
        owner = String(i % 10)
      g.first.set(key, at)
      g[lane].push({
        key,
        unit: key,
        signature: key,
        ref: { at, owner },
        environment: "A",
        elapsed: 120,
        profile: {
          rework: false,
          accepted: true,
          delivery: false,
          limited: false,
          workflow: [],
          input: 0,
          calls: 0,
        },
      })
    }
  }
  add(42, -day, "cases")
  add(58, -day, "controls")
  const w: Watch = {
    since,
    version: "1234567",
    frozen: freeze(g, since),
    regression: "通过",
    artifact: "abac123",
  }
  const read = () => evaluate(g, w, since + 8 * day)
  return { g, w, add, read }
}
it("freezes independent tasks and blocks a misleading improvement with missing outcomes", () => {
  const { g, add, read } = group()
  add(5, day, "cases")
  add(45, day, "controls")
  add(50, day, "unknown")
  expect(read().after).toMatchObject({ rate: 0.1, low: 0.05, high: 0.55, coverage: 0.5 })
  expect(read().reasons.join("")).toContain("覆盖不足")
  expect(read().repeated).toBe(true)
  expect(distribution(g).n).toBe(200)
  expect(distribution({ ...g, cases: [], controls: [] }).rate).toBeNull()
})
it("requires a matched release, complete window, stable scope and traceable regression", () => {
  const { g, w, add, read } = group()
  add(100, day, "controls")
  expect(read().reasons).toEqual([])
  expect(read().interval?.lo).toBeGreaterThan(0.3)
  expect(read().verified).toBe(false)
  w.verified = read().fingerprint
  expect(read().verified).toBe(true)
  expect(evaluate(g, w, since + day).verified).toBe(false)
  expect(evaluate(g, w, since + 8 * day, true).verified).toBe(false)
  for (const patch of [
    { version: "手动确认" },
    { withdrawn: true },
    { regression: "失败" as const },
    { artifact: undefined },
  ])
    expect(evaluate(g, { ...w, ...patch }, since + 8 * day).reasons.length).toBeGreaterThan(0)
  g.controls.at(-1)!.environment = "B"
  expect(read().reasons.join("")).toContain("不可匹配")
  g.controls.at(-1)!.environment = "A"
  g.cases[0]!.signature = "new"
  expect(read().reasons.join("")).toContain("冻结基线")
  g.cases[0]!.signature = "unit-0"
  add(1, 8 * day, "cases")
  expect(read()).toMatchObject({ verified: false, repeated: true })
})
it("excludes pre-release retries, prevents a tiny or slower sample passing and checks every family", () => {
  const { g, w, add, read } = group()
  add(3, day, "controls")
  g.first.set(g.controls.at(-1)!.unit, since - 1)
  expect(read()).toMatchObject({ excluded: 1, after: { k: 2 } })
  expect(read().reasons.join("")).toContain("30 个")
  add(120, day, "controls")
  for (const r of g.controls) if (r.ref.at > since) r.elapsed = 1440
  expect(read().reasons.join("")).toContain("耗时")
  for (const r of g.controls) r.elapsed = 120
  for (const signal of ["finding-x", "check-任务未达成", "input-xyz", "latency-x"])
    expect(evaluate({ ...g, signal }, w, since + 9 * day).reasons.join("")).toContain("抽样")
})

it("区分尚无新任务和已有新任务缺少耗时记录，不在空窗口报告恶化", () => {
  const { g, w, add, read } = group()
  const active = evaluate(g, w, since + day)
  expect(active.after.n).toBe(0)
  expect(active.reasons.join("")).not.toMatch(/恶化|覆盖不足/)
  expect(active.reasons.join("")).toContain("自动跟踪")
  expect(read().reasons.join("")).toContain("观察期内没有同类新任务")
  expect(read()).toMatchObject({ verified: false, repeated: false })
  expect(evaluate(g, { ...w, regression: "失败" }, since + day).reasons.join("")).toContain("回归失败")
  add(50, day, "controls")
  for (const row of g.controls) if (row.ref.at > since) row.elapsed = undefined
  expect(read().reasons.join("")).toContain("耗时")
})
