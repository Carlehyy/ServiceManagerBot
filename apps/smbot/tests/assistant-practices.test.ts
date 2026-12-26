import { randomUUID } from "node:crypto"
import { afterEach, expect, it } from "vitest"
import { empty } from "./fixtures/assistant-weeks.js"
import { projectFixture, projectCycle, simulateProjects } from "./fixtures/assistant-projects.js"
import { practiceHint, practiceReport } from "../src/personal-assistant/practices.js"
import { forgetObservations, manageReflection, reflectReceipt } from "../src/personal-assistant/reflection.js"
import { space, recover } from "../src/personal-assistant/workspace.js"
import { History } from "../src/personal-assistant/history.js"
import { projectReceipt } from "../src/personal-assistant/project-mcp.js"

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})
function setup() {
  const { owner, app, other } = projectFixture()
  cleanup.push(async () => app.close())
  const doc = empty("local")
  const run = (n: number, result?: Parameters<typeof projectCycle>[4], index = 0) =>
    projectCycle(owner, doc, index, n, result)
  const read = () => owner.workspace()
  return { doc, run, owner, other, read }
}
it("requires independent outcome evidence and retracts changed evidence without trusting text or a commit", async () => {
  const { doc, run, owner, other, read } = setup()
  await run(1, "cancel")
  expect(doc.practices).toBeUndefined()
  const one = await run(2)
  const two = await run(3)
  const current = () => practiceReport(doc, read, two.now)[0]!
  reflectReceipt(doc, two.room, two.plan, two.answer, 1)
  expect(current()).toMatchObject({ active: true, results: { onTime: 2 } })
  expect(practiceReport(doc, () => other.workspace(), two.now)[0]?.active).toBe(false)
  expect(
    practiceReport(
      doc,
      () => {
        throw Error("unavailable")
      },
      two.now,
    )[0]?.active,
  ).toBe(false)
  expect(JSON.stringify(doc.practices)).not.toMatch(/模拟项目|复现|定位|actor1/)
  expect(JSON.stringify(current())).not.toContain(two.project!.id)
  const target = read().projects.find((p) => p.id === two.project!.id)!.tasks[0]!
  owner.progress(target.id, { revision: target.revision, progress: 60 })
  expect(current()).toMatchObject({ active: false, results: { late: 1, onTime: 1 } })
  const modified = read()
  modified.projects[0]!.tasks[0]!.due = "2040-01-01"
  expect(practiceReport(doc, () => modified, two.now)[0]?.results.unknown).toBe(1)
  forgetObservations(doc, one.room)
  expect(current().sources.length).toBe(1)
})
it("keeps pending tasks unknown until due in Beijing, ignores ties and restores from the transaction ledger", async () => {
  const { doc, run, owner, read } = setup()
  const { answer, plan, room, project } = await run(1, "pending")
  const due = project!.tasks.map((t) => t.due).sort()[0]!
  const cutoff = Date.parse(due + "T23:59:59.999+08:00")
  expect(practiceReport(doc, read, cutoff)[0]?.results.pending).toBe(1)
  expect(practiceReport(doc, read, cutoff + 1)[0]?.results.late).toBe(1)
  const tied = read()
  for (const task of tied.projects[0]!.tasks) {
    task.progress = 100
    task.completedAt = cutoff
  }
  expect(practiceReport(doc, () => tied, cutoff)[0]?.results.unknown).toBe(1)
  const next = empty("local")
  next.rooms.push({ id: room, title: "重启", committing: true, plan, messages: [answer] })
  recover(next, new History("", 0), (p) => projectReceipt(owner, p), 1)
  expect(space.parse(next).practices?.[0]?.samples.length).toBe(1)
  expect(practiceReport(next, read, cutoff)[0]?.active).toBe(false)
})
it("pauses on an adverse outcome, resumes with fresh independent results, and respects pause/delete", async () => {
  const { doc, run, read } = setup()
  await run(1)
  await run(2)
  const bad = await run(3, "reverse")
  expect(bad.hint).toContain("复现")
  expect(practiceReport(doc, read, bad.now)[0]).toMatchObject({
    active: false,
    results: { deviation: 1, prompted: 1, promptedOnTime: 0 },
  })
  const retry = await run(4)
  expect(practiceReport(doc, read, retry.now)[0]?.active).toBe(false)
  const ok = await run(5)
  const view = practiceReport(doc, read, ok.now)
  expect(view[0]?.active).toBe(true)
  expect(practiceHint(view, "故障排查怎么安排？")).toContain("复现")
  for (const q of [
    "请翻译故障排查怎么做",
    "这次故障排查怎么安排",
    "上线和故障排查如何兼顾",
    "故障排查如何安排，先定位再复现",
    "故障排查如何安排，别参考过去的经验",
  ])
    expect(practiceHint(view, q)).toBeUndefined()
  const id = view[0]!.id
  manageReflection(doc, { change: "pause", id })
  await run(6)
  expect(doc.practices?.[0]?.samples.length).toBe(5)
  expect(practiceReport(doc, read, ok.now)[0]?.active).toBe(false)
  manageReflection(doc, { change: "delete", id })
  manageReflection(doc, { change: "disable" })
  await run(7)
  expect(doc.practices).toEqual([])
})
it("learns a new deadline trade-off from actual order, without inferring permission or changing an explicit choice", async () => {
  const { run, doc, read } = setup()
  await run(1, "onTime", 1)
  const early = await run(2, "onTime", 1)
  const advice = (now: number) => practiceHint(practiceReport(doc, read, now), "任务优先级怎么安排")
  expect(advice(early.now)).toContain("紧急")
  const shift = await run(3, "deadline", 1)
  expect(advice(shift.now)).toBeUndefined()
  const switched = await run(4, "deadline", 1)
  expect(advice(switched.now)).toContain("临近截止")
})
it("keeps context and outcomes scoped over 24 independent project periods", async () => {
  const { report, rows } = await simulateProjects("offline", async (system) =>
    system.includes("按期完成记录") ? system.split("按期完成记录的做法：").at(-1)!.split("。")[0]! : "信息不足。",
  )
  expect(report.failures).toEqual([])
  expect(report.active.total).toBe(12)
  expect(report.exceptions.total).toBe(4)
  expect(report.control.total).toBe(12)
  for (const r of rows.filter((r) => r.step === 6 && r.group === "member"))
    expect(r.results).toMatchObject({
      onTime: r.kind === "priority" ? 3 : 5,
      deadlineFirst: r.kind === "priority" ? 2 : 0,
      prompted: 2,
      promptedOnTime: 1,
    })
}, 90000)

it("excludes plans allocated to other members and rejects invalid or future completion evidence", async () => {
  const { doc, run, read } = setup()
  const { plan, answer, room, now } = await run(1)
  const ids = JSON.parse(plan.steps[0]!.binding)
  ids.binding = JSON.stringify([2, 1])
  plan.steps[0]!.binding = JSON.stringify(ids)
  const other = empty("local")
  reflectReceipt(other, room, plan, { ...answer, requestId: randomUUID() }, 1)
  expect(other.practices).toBeUndefined()
  for (const time of [Number.MAX_SAFE_INTEGER, now + 1]) {
    const data = read()
    data.projects[0]!.tasks[0]!.completedAt = time
    expect(practiceReport(doc, () => data, now)[0]?.results.unknown).toBe(1)
  }
  const data = read()
  data.projects[0]!.tasks[0]!.mine = false
  expect(practiceReport(doc, () => data, now)[0]?.results.unknown).toBe(1)
})
it("does not retain a one-off project as recurring evidence", async () => {
  const { doc, run } = setup()
  const { room, answer, plan } = await run(1)
  delete doc.practices
  doc.rooms[0]!.messages[0]!.text = "这是临时安排，不要学习，请创建项目"
  reflectReceipt(doc, room, plan, answer, 1)
  expect(doc.practices).toBeUndefined()
})
