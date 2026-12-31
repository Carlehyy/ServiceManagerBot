import { expect, it } from "vitest"
import { Scheduler } from "../src/personal-assistant/scheduler.js"

it("pauses only on the requested boundary and resumes exactly once", async () => {
  const scheduler = new Scheduler()
  const effects: string[] = []
  const result = scheduler.run(1, "a", async signal => {
    expect(scheduler.hold(1, "a", true)).toBe(false)
    scheduler.enablePause(1, "a")
    expect(scheduler.hold(2, "a", true)).toBe(false)
    expect(scheduler.hold(1, "b", true)).toBe(false)
    expect(scheduler.hold(1, "a", true)).toBe(true)
    expect(scheduler.status(1)?.pause).toBe("requested")
    effects.push("step")
    await scheduler.checkpoint(1, "a", signal)
    scheduler.finishSteps(1)
    expect(scheduler.hold(1, "a", true)).toBe(false)
    effects.push("save")
  })
  expect(scheduler.status(1)?.pause).toBe("paused")
  expect(scheduler.hold(1, "a", true)).toBe(true)
  expect(effects).toEqual(["step"])
  expect(scheduler.hold(1, "a", false)).toBe(true)
  await result
  expect(effects).toEqual(["step", "save"])
  expect(scheduler.status(1)).toBeUndefined()
})

it("cancels a paused task without committing and releases a waiting member", async () => {
  const scheduler = new Scheduler(1)
  const first = scheduler.run(1, "a", async signal => {
    scheduler.enablePause(1, "a")
    scheduler.hold(1, "a", true)
    await scheduler.checkpoint(1, "a", signal)
    return "unexpected commit"
  })
  const second = scheduler.run(2, "b", async () => "ready")
  expect(scheduler.status(2)?.state).toBe("queued")
  scheduler.stop(1, "b")
  expect(scheduler.status(1)?.pause).toBe("paused")
  scheduler.stop(1, "a")
  await expect(first).rejects.toMatchObject({ name: "AbortError" })
  expect(scheduler.hold(1, "a", false)).toBe(false)
  await expect(second).resolves.toBe("ready")
})
