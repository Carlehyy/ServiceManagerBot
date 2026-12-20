/**
 * 智能路由运行库的不变量（临时目录与内存库，不起服务）。
 * 覆盖：revision 乐观锁、密钥只存哈希、事件幂等与内容冲突、属主隔离、排队过期、启动收敛、待办去重。
 */
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { hashToken } from "../src/smart-routing/keys.js"
import { QUEUE_TTL_MS, RoutingError, eventDigest, type RoutingEvent, type RoutingRule } from "../src/smart-routing/models.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"

const OWNER = 11
const OTHER = 22
const dirs: string[] = []
const stores: SmartRoutingStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function open(file: string | null = null, now?: () => number): SmartRoutingStore {
  const store = new SmartRoutingStore(file, now)
  stores.push(store)
  return store
}

const event: RoutingEvent = { event_id: "ticket-17", source: "tickets", type: "created", title: "待跟进" }
const rule: RoutingRule = {
  id: randomUUID(), name: "检查新工单", enabled: true, source: "tickets", eventType: "", keyword: "",
  agentId: "helper", attention: "needed",
}

describe("智能路由设置与规则", () => {
  it("没有设置时默认暂停且规则为空，保存规则后 revision 变化", () => {
    const store = open()
    const empty = store.settings(OWNER)
    expect(empty).toMatchObject({ enabled: false, rules: [] })
    const saved = store.saveRules(OWNER, [rule], empty.revision)
    expect(saved.rules).toEqual([rule])
    expect(saved.revision).not.toBe(empty.revision)
    expect(store.settings(OWNER).rules).toEqual([rule])
  })

  it("并发保存返回 409，不静默覆盖别人的改动", () => {
    const store = open()
    const first = store.settings(OWNER).revision
    store.saveRules(OWNER, [rule], first)
    expect(() => store.saveRules(OWNER, [], first)).toThrow(RoutingError)
    expect(() => store.saveEnabled(OWNER, true, first)).toThrow(RoutingError)
    expect(store.settings(OWNER).rules).toEqual([rule])
  })

  it("总开关与规则互不影响：暂停后规则仍在，重新启用不需要重存规则", () => {
    const store = open()
    const saved = store.saveRules(OWNER, [rule], store.settings(OWNER).revision)
    const paused = store.saveEnabled(OWNER, false, saved.revision)
    expect(paused).toMatchObject({ enabled: false, rules: [rule] })
    expect(store.saveEnabled(OWNER, true, paused.revision).enabled).toBe(true)
  })

  it("规则按属主隔离", () => {
    const store = open()
    store.saveRules(OWNER, [rule], store.settings(OWNER).revision)
    expect(store.settings(OTHER).rules).toEqual([])
  })
})

describe("Webhook 密钥", () => {
  it("只存哈希：明文不出现在库里，按哈希能查到属主", () => {
    const store = open()
    const { key, token } = store.createKey(OWNER, "值班系统", 3)
    expect(token.startsWith("smrt_")).toBe(true)
    const row = store.db.prepare("SELECT token_hash FROM smart_routing_keys WHERE id=?").get(key.id) as { token_hash: string }
    expect(row.token_hash).toBe(hashToken(token))
    expect(JSON.stringify(store.listKeys(OWNER))).not.toContain(token)
    expect(store.findKey(hashToken(token))).toMatchObject({ id: key.id, ownerId: OWNER, version: 3 })
  })

  it("每账号最多 5 把；撤销只作用于本人", () => {
    const store = open()
    for (let i = 0; i < 5; i += 1) store.createKey(OWNER, `密钥${i}`, 1)
    expect(() => store.createKey(OWNER, "第六把", 1)).toThrow(RoutingError)
    const other = store.createKey(OTHER, "别人的密钥", 1)
    expect(store.deleteKey(OWNER, other.key.id)).toBe(false)
    expect(store.listKeys(OTHER)).toHaveLength(1)
    expect(store.deleteKey(OTHER, other.key.id)).toBe(true)
    expect(store.listKeys(OTHER)).toHaveLength(0)
  })
})

describe("事件受理与投递", () => {
  const accept = (store: SmartRoutingStore, input: { event?: RoutingEvent; rule?: RoutingRule | null; enabled?: boolean; ownerId?: number } = {}) => {
    const target = input.event ?? event
    return store.accept({
      ownerId: input.ownerId ?? OWNER, event: target, digest: eventDigest(target), enabled: input.enabled ?? true,
      rule: input.rule === undefined ? rule : input.rule, revision: "r1", agentName: "助手",
    })
  }

  it("命中规则才受理；暂停或未命中留下可解释的忽略记录，不进入排队", () => {
    let now = 1_000
    const store = open(null, () => (now += 1))
    const accepted = accept(store)
    const unmatched = accept(store, { event: { ...event, event_id: "ticket-18" }, rule: null })
    const paused = accept(store, { event: { ...event, event_id: "ticket-19" }, rule: null, enabled: false })
    expect(accepted).toMatchObject({ status: "accepted", replayed: false })
    expect(unmatched).toMatchObject({ status: "ignored" })
    expect(paused).toMatchObject({ status: "ignored" })
    const runs = store.listRuns(OWNER, 1)
    expect(runs.total).toBe(3)
    // 最新的在前：暂停、未命中、已受理。
    expect(runs.items.map(run => run.reason)).toEqual(["智能路由已暂停，未执行", "没有规则命中这条事件", null])
    expect(store.nextAccepted([])?.id).toBe(accepted.id)
  })

  it("同一事件重复到达只受理一次；内容变了返回 409 且不覆盖旧事件", () => {
    const store = open()
    const first = accept(store)
    const again = accept(store)
    expect(again).toMatchObject({ id: first.id, replayed: true })
    expect(store.listRuns(OWNER, 1).total).toBe(1)
    const changed = { ...event, title: "改过的标题" }
    expect(() => store.accept({ ownerId: OWNER, event: changed, digest: eventDigest(changed), enabled: true, rule, revision: "r1", agentName: "助手" })).toThrow(RoutingError)
    expect(store.listRuns(OWNER, 1).items[0]?.title).toBe("待跟进")
  })

  it("同一事件编号在不同属主下互不干扰", () => {
    const store = open()
    accept(store)
    expect(accept(store, { ownerId: OTHER })).toMatchObject({ replayed: false })
    expect(store.listRuns(OTHER, 1).total).toBe(1)
  })

  it("执行记录按属主隔离：他人看详情与不存在同形", () => {
    const store = open()
    const { id } = accept(store)
    expect(store.getRun(OWNER, id)?.title).toBe("待跟进")
    expect(store.getRun(OTHER, id)).toBeNull()
    expect(store.listRuns(OTHER, 1).total).toBe(0)
  })

  it("排队超过时限不再执行，并交回给上层决定是否提醒", () => {
    let now = 1_000_000
    const store = open(null, () => now)
    const { id } = accept(store)
    expect(store.expireStale()).toEqual([])
    now += QUEUE_TTL_MS + 1
    expect(store.expireStale()).toEqual([{ id, ownerId: OWNER, attention: "needed", ruleName: "检查新工单", title: "待跟进" }])
    expect(store.getRun(OWNER, id)).toMatchObject({ status: "failed", reason: "排队超时，未执行" })
    expect(store.expireStale()).toEqual([])
  })

  it("已开始的运行不重试：重启后 running 收敛为中断，accepted 仍可排队", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-smart-routing-"))
    dirs.push(dir)
    const file = path.join(dir, "smart_routing.db")
    const first = new SmartRoutingStore(file)
    const started = accept(first)
    const queued = accept(first, { event: { ...event, event_id: "ticket-18" } })
    expect(first.startRun(started.id, "fp-1")).toBe(true)
    first.close()

    const second = open(file)
    expect(second.getRun(OWNER, started.id)).toMatchObject({ status: "interrupted", reason: "服务重启，本次执行已中断" })
    expect(second.nextAccepted([])?.id).toBe(queued.id)
  })

  it("投递状态只能前进一次：结束后不会被迟到的收尾改写", () => {
    const store = open()
    const { id } = accept(store)
    store.startRun(id, "fp-1")
    store.finishRun(id, "completed", null, "已完成")
    store.finishRun(id, "failed", "agent_failed", null)
    expect(store.getRun(OWNER, id)).toMatchObject({ status: "completed", result: "已完成", reason: null })
  })
})

describe("注意力事项", () => {
  it("一次投递最多一条待办，重复登记不新增", () => {
    const store = open()
    const { id } = store.accept({ ownerId: OWNER, event, digest: eventDigest(event), enabled: true, rule, revision: "r1", agentName: "助手" })
    expect(store.addAttention({ ownerId: OWNER, runId: id, title: "需要选值班人", summary: "请选择", options: ["今天", "明天"] })).toBe(true)
    expect(store.addAttention({ ownerId: OWNER, runId: id, title: "重复", summary: "重复", options: [] })).toBe(false)
    const page = store.listAttention(OWNER, 1)
    expect(page.total).toBe(1)
    expect(page.items[0]).toMatchObject({ runId: id, title: "需要选值班人", options: ["今天", "明天"] })
    expect(store.pendingCount(OWNER)).toBe(1)
  })

  it("待办按属主隔离，处理后不再出现在待处理列表", () => {
    const store = open()
    const { id } = store.accept({ ownerId: OWNER, event, digest: eventDigest(event), enabled: true, rule, revision: "r1", agentName: "助手" })
    store.addAttention({ ownerId: OWNER, runId: id, title: "需要处理", summary: "请处理", options: [] })
    const item = store.listAttention(OWNER, 1).items[0]!
    expect(store.listAttention(OTHER, 1).total).toBe(0)
    expect(store.updateAttention(OTHER, item.id, "handled")).toBe(false)
    expect(store.updateAttention(OWNER, item.id, "handled")).toBe(true)
    expect(store.updateAttention(OWNER, item.id, "ignored")).toBe(false)
    expect(store.pendingCount(OWNER)).toBe(0)
  })
})
