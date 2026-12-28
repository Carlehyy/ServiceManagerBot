import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import type { ManagedAgent } from "../src/agent/acp/registry.js"
import { EmployeeModelDirectory, type ModelCatalog } from "../src/admin/employee-model-directory.js"

afterEach(() => vi.useRealTimers())

function fixture() {
  const db = new DatabaseSync(":memory:")
  const agent: ManagedAgent = {
    id: "a", ownerId: 11, name: "A", nodeGeneration: 1, offline: false, fingerprint: "registration",
    host: { id: "host", kind: "daemon", os: "windows", ownerId: 11, name: "host" },
    profile: { id: "a", name: "A", ownerId: 11, hostId: "host", preset: "codex", cwd: "C:\\demo" },
  }
  const agents = new Map([[agent.id, agent]])
  const state = { online: 1 as number | undefined, busy: false }
  const probe = vi.fn(async (_agent: ManagedAgent, model?: string): Promise<ModelCatalog> => {
    const level = model === "other" ? "high" : "low"
    return { ids: ["default", "other"], defaultModel: "default", skills: [],
      thought: { id: "thought", values: [level], current: level } }
  })
  const directory = new EmployeeModelDirectory(db, {
    agents: () => agents, busy: () => state.busy, online: () => state.online, probe,
  })
  return { directory, db, state, agent, agents, probe, async close() { await directory.close(); db.close() } }
}

it("无需打开页面，空闲时同步并分批补齐档位，变更、重连和十分钟定时到期均会更新", async () => {
  vi.useFakeTimers()
  const { directory, agent, state, probe, close } = fixture()
  try {
    state.busy = true
    await vi.advanceTimersByTimeAsync(10_000)
    expect(probe).not.toHaveBeenCalled()
    state.busy = false
    await vi.advanceTimersByTimeAsync(20_000)
    expect(directory.selection(agent, "other")?.thought?.current).toBe("high")
    expect(probe).toHaveBeenCalledTimes(2)
    state.online = 2
    await vi.advanceTimersByTimeAsync(10_000)
    expect(probe).toHaveBeenCalledTimes(3)
    state.online = undefined
    await vi.advanceTimersByTimeAsync(20_000)
    expect(probe).toHaveBeenCalledTimes(3)
    state.online = 3
    await vi.advanceTimersByTimeAsync(10_000)
    expect(probe).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(610_000)
    expect(probe.mock.calls.filter(x => !x[1])).toHaveLength(4)
  } finally { await close() }
})

it("同机先同步各助手，再轮流预取，跳过停用助手和其他预设", async () => {
  vi.useFakeTimers()
  const { agents, agent, probe, close } = fixture()
  try {
    agents.set("b", { ...agent, id: "b", profile: { ...agent.profile, preset: "zcode" } })
    agents.set("c", { ...agent, id: "c", offline: true })
    agents.set("d", { ...agent, id: "d", profile: { ...agent.profile, preset: "codeagent" } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(probe.mock.calls.map(([a,m]) => [a.id,m])).toEqual([["a",undefined],["b",undefined],["a","other"],["b","other"]])
  } finally { await close() }
})

it("合并并发读取，探测中途换代丢弃旧结果，损坏和跨归属的快照不可用", async () => {
  const { directory, db, agents, agent, probe, close } = fixture()
  try {
    const first = directory.sync(agent)
    const another = directory.sync(agent)
    await Promise.all([first, another])
    expect(probe).toHaveBeenCalledTimes(1)
    expect(directory.read({ ...agent, ownerId: 22 })).toBeUndefined()
    expect(directory.read({ ...agent, nodeGeneration: 2 })).toBeUndefined()
    expect(directory.read({ ...agent, profile: { ...agent.profile, cwd: "C:\\other" } })).toBeUndefined()
    const changing = directory.sync(agent, "other")
    agents.set(agent.id, { ...agent, nodeGeneration: 2 })
    await expect(changing).rejects.toThrow()
    expect(directory.selection(agent, "other")).toBeUndefined()
    db.exec("UPDATE employee_model_directory SET body='{'")
    expect(directory.read(agent)).toBeUndefined()
  } finally { await close() }
})
