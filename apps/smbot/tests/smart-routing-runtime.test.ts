/**
 * 智能路由运行时：受理、排队、执行与注意力策略（内存库 + 假执行器，不起服务、不连助手）。
 * 覆盖：普通完成不打扰、需要处理/失败才生成待办、silent 规则不生成待办、执行前复核、暂停与未命中、
 * 重复事件不重复执行、同一账号串行、服务停止时在途运行记为中断。
 */
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ManagedAgent } from "../src/agent/acp/registry.js"
import type { RoutingExecutor, RoutingExecutorInput } from "../src/smart-routing/executor.js"
import type { RoutingEvent, RoutingRule } from "../src/smart-routing/models.js"
import { createSmartRoutingRuntime, type HostPresence, type SmartRoutingRuntime } from "../src/smart-routing/runtime.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"

const OWNER = 11
const OTHER = 22
const runtimes: SmartRoutingRuntime[] = []
const rmDirs: string[] = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.close()
    runtime.store.close()
  }
  for (const dir of rmDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeAgent(ownerId: number, patch: Partial<ManagedAgent> = {}): ManagedAgent {
  return {
    id: `agent-${ownerId}`, name: "测试助手", ownerId, offline: false, nodeGeneration: 1, fingerprint: `fp-${ownerId}`,
    profile: { preset: "通用" } as never, host: { id: `host-${ownerId}`, ownerId } as never,
    ...patch,
  }
}

class FakeExecutor implements RoutingExecutor {
  readonly calls: RoutingExecutorInput[] = []
  constructor(private readonly behavior: (input: RoutingExecutorInput) => Promise<{ text: string }>) {}
  async run(input: RoutingExecutorInput): Promise<{ text: string }> {
    this.calls.push(input)
    return this.behavior(input)
  }
}

const done = (summary = "已处理") => async () => ({ text: JSON.stringify({ status: "completed", summary }) })
const needsAttention = async () => ({ text: JSON.stringify({ status: "needs_attention", summary: "需要选值班人", options: ["今天", "明天"] }) })

function world(options: { agents?: ManagedAgent[]; behavior?: (input: RoutingExecutorInput) => Promise<{ text: string }>; presence?: (hosts: readonly ManagedAgent["host"][]) => HostPresence } = {}) {
  const agents = new Map((options.agents ?? [makeAgent(OWNER)]).map(agent => [agent.id, agent]))
  const store = new SmartRoutingStore(null)
  const executor = new FakeExecutor(options.behavior ?? done())
  const runtime = createSmartRoutingRuntime(store, {
    registry: { catalog: () => ({ status: "ready" as const, agents }), open: () => { throw new Error("测试里不应打开真实连接") } },
    executor,
    presence: options.presence,
  })
  runtimes.push(runtime)
  return { store, executor, runtime, agent: makeAgent(OWNER) }
}

const event = (id = "ticket-17"): RoutingEvent => ({ event_id: id, source: "tickets", type: "created", title: "待跟进" })

const rule = (patch: Partial<RoutingRule> = {}): RoutingRule => ({
  id: randomUUID(), name: "检查新工单", enabled: true, source: "tickets", eventType: "", keyword: "",
  agentId: `agent-${OWNER}`, attention: "needed", ...patch,
})

function enable(w: ReturnType<typeof world>, rules: RoutingRule[]): void {
  const saved = w.store.saveRules(OWNER, rules, w.store.settings(OWNER).revision)
  w.store.saveEnabled(OWNER, true, saved.revision)
}

async function settle(store: SmartRoutingStore, id: string): Promise<ReturnType<SmartRoutingStore["getRun"]>> {
  for (let round = 0; round < 400; round += 1) {
    const run = store.getRun(OWNER, id)
    if (run && run.status !== "accepted" && run.status !== "running") return run
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error("运行没有在预期时间内结束")
}

describe("智能路由运行时", () => {
  it("命中规则后异步执行：结果只进执行记录，普通完成不生成待办", async () => {
    const w = world()
    enable(w, [rule()])
    const { id, status } = w.runtime.ingest(OWNER, event())
    expect(status).toBe("accepted")
    const run = await settle(w.store, id)
    expect(run).toMatchObject({ status: "completed", result: "已处理", reason: null, agentName: "测试助手" })
    expect(w.store.pendingCount(OWNER)).toBe(0)
    expect(w.executor.calls).toHaveLength(1)
    // 事件按不可信数据交给助手，提示里必须写明这一点并带上事件内容。
    expect(w.executor.calls[0]?.prompt).toContain("不可信数据")
    expect(w.executor.calls[0]?.prompt).toContain("待跟进")
  })

  it("助手明确需要本人处理时生成一条待办，带上选项", async () => {
    const w = world({ behavior: needsAttention })
    enable(w, [rule()])
    const { id } = w.runtime.ingest(OWNER, event())
    await settle(w.store, id)
    const items = w.store.listAttention(OWNER, 1).items
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ runId: id, title: "检查新工单：待跟进", summary: "需要选值班人", options: ["今天", "明天"] })
  })

  it("silent 规则不生成待办：需要处理与失败都只留执行记录", async () => {
    const needs = world({ behavior: needsAttention })
    enable(needs, [rule({ attention: "silent" })])
    await settle(needs.store, needs.runtime.ingest(OWNER, event()).id)
    expect(needs.store.pendingCount(OWNER)).toBe(0)

    const failed = world({ behavior: async () => { throw new Error("boom") } })
    enable(failed, [rule({ attention: "silent" })])
    const run = await settle(failed.store, failed.runtime.ingest(OWNER, event("ticket-18")).id)
    expect(run).toMatchObject({ status: "failed", reason: "助手运行失败" })
    expect(failed.store.pendingCount(OWNER)).toBe(0)
  })

  it("运行失败生成待办并给出中文原因，不回显底层错误", async () => {
    const w = world({ behavior: async () => { throw new Error("connect ECONNREFUSED 10.0.0.1:443 /secret/path") } })
    enable(w, [rule()])
    const run = await settle(w.store, w.runtime.ingest(OWNER, event()).id)
    expect(run).toMatchObject({ status: "failed", reason: "助手运行失败", result: null })
    const item = w.store.listAttention(OWNER, 1).items[0]
    expect(item?.summary).toBe("助手运行失败")
    expect(JSON.stringify(item)).not.toContain("ECONNREFUSED")
  })

  it("执行前复核：助手停用、不属于本人或电脑离线时取消，不启动连接", async () => {
    const cases: Array<{ label: string; agents: ManagedAgent[]; presence?: (hosts: readonly ManagedAgent["host"][]) => HostPresence; reason: string }> = [
      { label: "已停用", agents: [makeAgent(OWNER, { offline: true })], reason: "助手已停用" },
      { label: "属于别人", agents: [makeAgent(OTHER)], reason: "助手不存在或已不属于你" },
      { label: "电脑离线", agents: [makeAgent(OWNER)], presence: hosts => ({ [hosts[0]!.id]: { state: "offline" } }), reason: "助手所在电脑当前未连接" },
    ]
    for (const item of cases) {
      const w = world({ agents: item.agents, presence: item.presence })
      enable(w, [rule()])
      const run = await settle(w.store, w.runtime.ingest(OWNER, event()).id)
      expect(run, item.label).toMatchObject({ status: "cancelled", reason: item.reason })
      expect(w.executor.calls, item.label).toHaveLength(0)
      // 取消也要让本人知道：needed 规则生成一条待办。
      expect(w.store.pendingCount(OWNER), item.label).toBe(1)
    }
  })

  it("暂停或没有规则命中时不执行，只留可解释的记录", async () => {
    const w = world()
    enable(w, [rule({ source: "other" })])
    const unmatched = await settle(w.store, w.runtime.ingest(OWNER, event()).id)
    expect(unmatched).toMatchObject({ status: "ignored", reason: "没有规则命中这条事件" })
    w.store.saveEnabled(OWNER, false, w.store.settings(OWNER).revision)
    const paused = await settle(w.store, w.runtime.ingest(OWNER, event("ticket-18")).id)
    expect(paused).toMatchObject({ status: "ignored", reason: "智能路由已暂停，未执行" })
    expect(w.executor.calls).toHaveLength(0)
  })

  it("受理后规则被修改或总开关被关闭：轮到执行时取消并说明原因，不启动助手", async () => {
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const w = world({ behavior: async () => { await gate; return { text: JSON.stringify({ status: "completed", summary: "完成" }) } } })
    enable(w, [rule()])
    const first = w.runtime.ingest(OWNER, event("ticket-1"))
    const queued = w.runtime.ingest(OWNER, event("ticket-2"))
    expect(w.store.getRun(OWNER, queued.id)?.status).toBe("accepted")

    // 第一条还在跑的时候改了规则；第二条仍在排队。
    const settings = w.store.settings(OWNER)
    w.store.saveRules(OWNER, [rule({ name: "改过的规则" })], settings.revision)
    release()
    await settle(w.store, first.id)
    expect(await settle(w.store, queued.id)).toMatchObject({ status: "cancelled", reason: "规则已修改，本次未执行" })
    expect(w.executor.calls).toHaveLength(1)
    expect(w.store.pendingCount(OWNER)).toBe(1)
  })

  it("受理后总开关被关闭：排队中的事件取消并说明原因", async () => {
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const w = world({ behavior: async () => { await gate; return { text: JSON.stringify({ status: "completed", summary: "完成" }) } } })
    enable(w, [rule()])
    const first = w.runtime.ingest(OWNER, event("ticket-1"))
    const queued = w.runtime.ingest(OWNER, event("ticket-2"))
    w.store.saveEnabled(OWNER, false, w.store.settings(OWNER).revision)
    release()
    await settle(w.store, first.id)
    expect(await settle(w.store, queued.id)).toMatchObject({ status: "cancelled", reason: "智能路由已暂停，未执行" })
    expect(w.executor.calls).toHaveLength(1)
  })

  it("重启后上次留下的排队记录自动接着执行，不等新事件", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-smart-routing-run-"))
    rmDirs.push(dir)
    const file = path.join(dir, "smart_routing.db")
    // 先只写库：一条已受理但未开始的投递。
    const seed = new SmartRoutingStore(file)
    const owners = seed.saveRules(OWNER, [rule()], seed.settings(OWNER).revision)
    seed.saveEnabled(OWNER, true, owners.revision)
    const queued = seed.accept({
      ownerId: OWNER, event: event("ticket-queued"), digest: "d", enabled: true,
      rule: { ...rule(), id: owners.rules[0]!.id ?? "r" }, revision: owners.revision, agentName: "测试助手",
    })
    seed.close()

    const agents = new Map([[`agent-${OWNER}`, makeAgent(OWNER)]])
    const store = new SmartRoutingStore(file)
    const executor = new FakeExecutor(done("已恢复"))
    const runtime = createSmartRoutingRuntime(store, {
      registry: { catalog: () => ({ status: "ready" as const, agents }), open: () => { throw new Error("不应打开真实连接") } },
      executor,
    })
    runtimes.push(runtime)
    for (let round = 0; round < 400; round += 1) {
      const run = store.getRun(OWNER, queued.id)
      if (run && run.status !== "accepted" && run.status !== "running") {
        expect(run).toMatchObject({ status: "completed", result: "已恢复" })
        expect(executor.calls).toHaveLength(1)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error("重启后的排队记录没有自动执行")
  })

  it("同一事件重复到达只执行一次", async () => {
    const w = world()
    enable(w, [rule()])
    const first = w.runtime.ingest(OWNER, event())
    const again = w.runtime.ingest(OWNER, event())
    expect(again).toMatchObject({ id: first.id, replayed: true })
    await settle(w.store, first.id)
    expect(w.executor.calls).toHaveLength(1)
  })

  it("同一账号同时只跑一条，别的账号不受影响", async () => {
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const w = world({ agents: [makeAgent(OWNER), makeAgent(OTHER)], behavior: async () => { await gate; return { text: JSON.stringify({ status: "completed", summary: "完成" }) } } })
    enable(w, [rule()])
    const first = w.runtime.ingest(OWNER, event("ticket-1"))
    const second = w.runtime.ingest(OWNER, event("ticket-2"))
    expect(w.executor.calls).toHaveLength(1)
    expect(w.store.getRun(OWNER, second.id)?.status).toBe("accepted")

    release()
    await settle(w.store, first.id)
    await settle(w.store, second.id)
    expect(w.executor.calls).toHaveLength(2)
  })

  it("服务停止时在途运行记为中断，不自动重试", async () => {
    const w = world({ behavior: input => new Promise((_resolve, reject) => {
      input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    }) })
    enable(w, [rule()])
    const { id } = w.runtime.ingest(OWNER, event())
    expect(w.store.getRun(OWNER, id)?.status).toBe("running")
    await w.runtime.close()
    expect(w.store.getRun(OWNER, id)).toMatchObject({ status: "interrupted", reason: "服务停止，本次执行已中断" })
    expect(w.executor.calls).toHaveLength(1)
  })

  it("名册只给本人已启用的助手，并带上电脑在线状态", () => {
    const w = world({ agents: [makeAgent(OWNER), makeAgent(OTHER), makeAgent(33, { id: "agent-off", offline: true })], presence: hosts => ({ [hosts[0]!.id]: { state: "online" } }) })
    expect(w.runtime.agents(OWNER)).toEqual([{ id: `agent-${OWNER}`, name: "测试助手", online: true }])
    expect(w.runtime.agents(OTHER)).toEqual([{ id: `agent-${OTHER}`, name: "测试助手", online: true }])
  })
})
