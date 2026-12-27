import { PracticeReview } from "../src/personal-assistant/practice-review.js"
import { space } from "../src/personal-assistant/workspace.js"
import { practiceHint, practicePreview, practiceReport } from "../src/personal-assistant/practices.js"
import { evaluate, type Assignment } from "../src/personal-assistant/practice-trials.js"
import { randomUUID } from "node:crypto"

import { afterEach, it, expect, vi } from "vitest"
import { empty } from "./fixtures/assistant-weeks.js"
import { projectCycle, projectFixture } from "./fixtures/assistant-projects.js"

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
function setup() {
  const { owner, other, app } = projectFixture()
  cleanups.push(async () => app.close())
  const doc = empty("local")
  return { owner, other, doc }
}

it("does not credit a reopened task as first-pass delivery when it reaches 100% again", async () => {
  const { owner, doc } = setup()
  await projectCycle(owner, doc, 0, 1)
  const last = await projectCycle(owner, doc, 0, 2)
  const read = () => owner.workspace()
  const current = () =>
    read()
      .projects.find((p) => p.id === last.project!.id)!
      .tasks.find((t) => t.title === "定位根因")!
  const real = Date.now
  const time = current().completedAt!
  try {
    Date.now = () => time + 1
    owner.progress(current().id, { revision: current().revision, progress: 60 })
    Date.now = () => time + 2
    owner.progress(current().id, { revision: current().revision, progress: 100 })
  } finally {
    Date.now = real
  }
  const evidence = () => owner.practiceWorkspace(doc.practices![0]!.samples.map((s) => s.project))
  expect(practiceReport(doc, evidence, last.now)[0]).toMatchObject({
    active: false,
    results: { onTime: 1, reworked: 1 },
  })
})

it("replays successive weeks of paired project receipts through challenge, promotion, withdrawal and recovery", async () => {
  const { owner, other, doc } = setup()
  let state = doc
  let withdrawal = 10
  for (let week = 1; week <= withdrawal + 2; week++) {
    const cycle = await projectCycle(owner, state, 2, week, "onTime", true)
    const trial = cycle.answer.outcome.practiceTrial
    if (week === 9 && trial?.shown) withdrawal = 9
    if (week <= 2 || week > withdrawal) expect(trial).toBeUndefined()
    else {
      expect(trial).toMatchObject({
        variant: week <= 4 ? "original" : "review",
        second: week % 2 === 0,
        shown: !!cycle.hint,
      })
      const failShown = week <= 4 || week > 8
      if (trial!.shown === failShown) {
        const target = cycle.project!.tasks[0]!
        const real = Date.now
        try {
          Date.now = () => cycle.now - 2
          owner.progress(target.id, { revision: target.revision + 1, progress: 70 })
          Date.now = () => cycle.now - 1
          owner.progress(target.id, { revision: target.revision + 2, progress: 100 })
        } finally {
          Date.now = real
        }
      }
    }
    state = space.parse(JSON.parse(JSON.stringify(state)))
    const ids = state.practices![0]!.samples.map((s) => s.project)
    const report = practiceReport(state, () => owner.practiceWorkspace(ids), cycle.now)
    const item = report[0]!
    expect(other.practiceWorkspace(ids).projects).toEqual([])
    expect(practicePreview(report, "这次不参考经验", cycle.plan, 1)).toEqual({})
    expect(practicePreview(report, "创建项目", cycle.plan, 2)).toEqual({})
    if (week === 4) expect(item).toMatchObject({ active: false, policy: { stage: "review", original: { losses: 1 } } })
    if (week === 6) expect(item).toMatchObject({ active: false, policy: { stage: "review", review: { wins: 1 } } })
    if (week === 8) {
      expect(item.label).toContain("原提示 0 胜、1 负、0 平（有提示 0/1，无提示 1/1）")
      expect(item.label).toContain("复核提示 2 胜、0 负、0 平（有提示 2/2，无提示 0/2）")
      expect(item.label).not.toContain("提示后按建议顺序准时完成")
      expect(item).toMatchObject({ active: true, policy: { stage: "promoted", review: { wins: 2 } } })
      expect(practiceHint(report, "交付排期怎么安排？")).toContain("逐项复核")
      expect(practiceReport(state, () => other.practiceWorkspace(ids), cycle.now)[0]?.active).toBe(false)
    }
    if (week === withdrawal) expect(item).toMatchObject({ active: false, policy: { stage: "withdrawn" } })
    if (week === withdrawal + 2) expect(item).toMatchObject({ active: true, policy: { stage: "original" } })
  }
})

it("skips ambiguous or incomplete pairs and accepts a timely change of order", () => {
  const a: Assignment = {
    pair: randomUUID(),
    group: randomUUID(),
    method: "usual",
    variant: "original",
    shown: true,
    second: false,
    size: 2,
    append: false,
  }
  const b = { ...a, shown: false, second: true }
  const first = { trial: a, result: "deviation" as const }
  const second = { trial: b, result: "late" as const }
  expect(evaluate([first, second], "usual").original.wins).toBe(1)
  for (const altered of [
    { size: 3 },
    { second: false },
    { append: true },
    { group: randomUUID() },
    { shown: true },
    { method: "deadline" as const },
  ])
    expect(evaluate([first, { ...second, trial: { ...b, ...altered } }], "usual").original.wins).toBe(0)
  for (const result of ["pending", "unknown", "alternative"] as const)
    expect(evaluate([first, { trial: b, result }], "usual").original.unresolved).toBe(1)
  expect(evaluate([first, second, second], "usual").original.wins).toBe(0)
})

it("refreshes on background changes and stops on opt-out or owner change", async () => {
  const { owner, doc } = setup()
  await projectCycle(owner, doc, 0, 1)
  const last = await projectCycle(owner, doc, 0, 2)
  vi.useFakeTimers()
  vi.setSystemTime(last.now)
  const identity = vi.fn(() => "owner")
  const read = vi.spyOn(owner, "practiceWorkspace")
  const queue = new PracticeReview(() => owner, identity)
  try {
    expect(queue.get(1, "owner", doc)[0]?.active).toBe(true)
    const task = last.project!.tasks[0]!
    owner.progress(task.id, { revision: task.revision + 1, progress: 60 })
    vi.advanceTimersByTime(5000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(queue.get(1, "owner", doc)[0]).toMatchObject({ active: false, results: { reworked: 0, late: 1 } })
    expect(read).toHaveBeenCalledTimes(2)
    queue.get(1, "owner", { ...doc, reflectionOff: true })
    vi.advanceTimersByTime(10000)
    expect(identity).toHaveBeenCalledTimes(1)
    queue.get(1, "owner", doc)
    identity.mockReturnValue("reassigned")
    vi.advanceTimersByTime(10000)
    expect(identity).toHaveBeenCalledTimes(2)
    read.mockImplementationOnce(() => {
      throw Error("offline")
    })
    expect(queue.get(1, "owner", doc)[0]?.results.unknown).toBe(2)
  } finally {
    queue.close()
    vi.useRealTimers()
  }
})

it("stays silent for six unaided successes after repeated ties and keeps retired pairs out as the window slides", async () => {
  const { owner, doc } = setup()
  for (let week = 1; week <= 28; week++) {
    const { answer, now } = await projectCycle(owner, doc, 0, week, "onTime", true)
    const trial = answer.outcome.practiceTrial
    if (week >= 15 && week <= 20) expect(trial, "week " + week).toBeUndefined()
    if (week >= 21 && week <= 26) expect(trial?.variant, "week " + week).toBe("original")
    if (week >= 27) expect(trial?.variant).toBe("review")
    const result = practiceReport(doc, () => owner.workspace(), now)[0]!
    if (week >= 14 && week < 20) expect(result.policy.stage).toBe("withdrawn")
    if (week >= 20 && week < 26) expect(result.policy.review.ties).toBe(0)
  }
})
