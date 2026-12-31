/**
 * 智能路由运行库的不变量（临时目录与内存库，不起服务）。
 * 覆盖：revision 乐观锁、通道密钥加密保护、事件幂等与内容冲突、属主隔离、排队过期、启动收敛、待办去重。
 */
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { hashToken } from "../src/smart-routing/keys.js"
import { PAGE_SIZE, QUEUE_TTL_MS, RoutingError, eventDigest, type RoutingEvent, type RoutingRule } from "../src/smart-routing/models.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"
import { events } from "../src/smart-routing/ledger.js"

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
  it("重启后保留原经办权限交集，策略变更、其他成员和旧版保存不能沿用授权", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "handoff-"))
    dirs.push(dir)
    const file = path.join(dir, "routing.db")
    const db = open(file)
    const valid = { agentId: "network", capability: "网络" }
    const old = db.saveAssistant(OWNER, { ...db.assistant(OWNER), enabled: true, agentId: "lead",
      principles: "承诺先问", delegates: [valid, { agentId: "removed", capability: "已停用" }] })
    const current = db.saveAssistant(OWNER, { ...old, agentId: "@personal", delegates: [valid] })
    stores.pop()!.close()
    const restored = open(file)
    expect(restored.assignedAssistant(OWNER, old.revision)).toEqual({ ...old, delegates: [valid] })
    expect(() => restored.assignedAssistant(OTHER, old.revision)).toThrow(RoutingError)
    expect(() => restored.saveAssistant(OWNER, old)).toThrow(RoutingError)
    restored.saveAssistant(OWNER, { ...current, principles: "只整理资料" })
    expect(() => restored.assignedAssistant(OWNER, old.revision)).toThrow(RoutingError)
  })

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
  it("入站仍按摘要验证，明文不出现在列表里，按哈希能查到属主", () => {
    const store = open()
    const { key, token } = store.createKey(OWNER, "值班系统", 3)
    expect(token.startsWith("smrt_")).toBe(true)
    const row = store.db.prepare("SELECT token_hash FROM smart_routing_keys WHERE id=?").get(key.id) as { token_hash: string }
    expect(row.token_hash).toBe(hashToken(token))
    expect(JSON.stringify(store.listKeys(OWNER))).not.toContain(token)
    expect(store.findKey(hashToken(token))).toMatchObject({ id: key.id, ownerId: OWNER, version: 3 })
  })

  it("重启可查看当前密钥，密文损坏和旧版仅摘要通道均不泄漏或误轮换", () => {
    const dir = mkdtempSync(path.join(tmpdir(),"hub-keys-"))
    dirs.push(dir)
    const file = path.join(dir,"test.db")
    const {key,token} = open(file).createKey(OWNER,"通道",3)
    stores.pop()!.close()
    const store = open(file)
    expect(store.revealKey(OWNER,3,key.id,0) === token).toBe(true)
    expect(() => store.revealKey(OWNER,4,key.id,0)).toThrow(RoutingError)
    expect(JSON.stringify(store.db.prepare("SELECT * FROM sr_channel_secrets").all())).not.toContain(token)
    store.db.exec("UPDATE sr_channel_secrets SET sealed='invalid'")
    expect(() => store.revealKey(OWNER,3,key.id,0)).toThrow()
    store.db.exec("DELETE FROM sr_channel_secrets")
    expect(() => store.revealKey(OWNER,3,key.id,0)).toThrow(/旧版/)
    expect(store.findKey(hashToken(token))?.id).toBe(key.id)
    const rotated=store.rotate(OWNER,3,key.id,0)
    expect(store.revealKey(OWNER,3,key.id,1) === rotated.token).toBe(true)
    store.deleteKey(OWNER,key.id)
    expect(store.db.prepare("SELECT 1 FROM sr_channel_secrets").get()).toBeUndefined()
  })

  it("保护文件丢失时拒绝读取和轮换，不更换入站摘要或通道版本", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-master-"))
    dirs.push(dir)
    const file = path.join(dir, "test.db")
    const {key,token} = open(file).createKey(OWNER, "通道", 1)
    stores.pop()!.close()
    rmSync(path.join(file + ".channels", "master.key"))
    const store = open(file)
    expect(() => store.revealKey(OWNER,1,key.id,0)).toThrow()
    expect(() => store.rotate(OWNER,1,key.id,0)).toThrow()
    expect(store.findKey(hashToken(token))?.id).toBe(key.id)
    expect(store.listKeys(OWNER)[0]?.revision).toBe(0)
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

it("收件箱总数与分页共用属主、任务、标题、待同步和归档筛选，原文过期仍有记录", () => {
  const { db } = open()
  const inbox = db.prepare(`INSERT INTO sr_inbox(ref,owner,channel,event_id,source,received,item,task,final)
    VALUES(?,?,'',?,'tickets',1,?,?,?)`)
  for (let i = 0; i < 23; i++) inbox.run("r" + i, OWNER, "n" + i, "i" + i, i ? "t" : "other", i < 3 ? "ignored" : null)
  inbox.run("outside", OTHER, "outside", "i1", "t", "ignored")
  db.exec(`INSERT INTO smart_routing_events(id,owner_id,source,event_id,digest,payload_json,received_at)
      VALUES('r1',11,'tickets','n1','d','{"title":"sample title"}',1);
    INSERT INTO sr_task_ops(id,item,state) VALUES('a','i1','pending'),('b','i1','pending'),('c','i2','synced')`)
  const page = events(db, OWNER, 2, "")
  expect(page.total).toBe(23)
  expect(page.items).toHaveLength(3)
  expect(events(db, OWNER, 1, "", "t").total).toBe(22)
  expect(events(db, OWNER, 1, "", "t", false, true).total).toBe(2)
  expect(events(db, OWNER, 1, "", undefined, true).total).toBe(1)
  expect(events(db, OWNER, 1, "TITLE", "t", true, true)).toMatchObject({ total: 1, items: [{ ref: "r1", pending: 1 }] })
  expect(events(db, OWNER, 1, "n2", "other").total).toBe(0)
})

describe("事件受理与投递", () => {
  const accept = (store: SmartRoutingStore, input: { event?: RoutingEvent; rule?: RoutingRule | null; enabled?: boolean; ownerId?: number } = {}) => {
    const target = input.event ?? event
    return store.accept({
      ownerId: input.ownerId ?? OWNER, event: target, digest: eventDigest(target), enabled: input.enabled ?? true,
      rule: input.rule === undefined ? rule : input.rule, revision: "r1", agentName: "助手",
    })
  }

  it("本人决定可越过近期后台投递，不能挤掉等了一分钟的旧消息或绕过成员串行", () => {
    let now = 1_800_000_000_000
    const store = open(null, () => now)
    const saved = store.saveRules(OWNER, [rule], store.settings(OWNER).revision)
    store.saveEnabled(OWNER, true, saved.revision)
    const send = (name: string) => {
      const e = { ...event, event_id: name }
      return store.accept({ ownerId: OWNER, event: e, digest: eventDigest(e), enabled: true,
        rule, revision: saved.revision, agentName: "助手" }).id
    }
    const request = send("request")
    store.startRun(request, "fp")
    store.settle(request, { status: "decision", summary: "批准？", options: ["先核对", "批准"] })
    const old = send("older")
    now += 45_000
    const recent = send("recent")
    now += 15_000
    store.answer(OWNER, store.listAttention(OWNER, 1).items[0]!.id, "先核对")
    expect(store.nextAccepted([OWNER])).toBeNull()
    expect(store.nextAccepted([])?.id).toBe(old)
    store.startRun(old, "fp")
    store.settle(old, { status: "completed", summary: "核对", options: [] })
    const resumed = store.nextAccepted([])!
    expect(resumed.event.event_id).toBe("request")
    expect(resumed.context).toContain("先核对")
    store.startRun(resumed.id, "fp")
    store.settle(resumed.id, { status: "completed", summary: "已处理", options: [] })
    expect(store.nextAccepted([])?.id).toBe(recent)
  })

  it("清理正文后跨重启仍能识别 30 天内的重放，不延长有效期、不串成员或来源", () => {
    let now = 1_800_000_000_000
    const day = 86400000
    const dir = mkdtempSync(path.join(tmpdir(), "routing-replay-"))
    dirs.push(dir)
    const file = path.join(dir, "routing.db")
    const store = open(file, () => now)
    const { id } = accept(store)
    store.startRun(id, "fp")
    store.settle(id, { status: "completed", summary: "已核对", options: [] })
    now += 8 * day
    accept(store, { event: { ...event, event_id: "cleanup" } })
    expect(store.getRun(OWNER, id)).toBeNull()
    store.close()
    const restored = open(file, () => now)
    for (let i = 0; i < 100; i++) expect(accept(restored)).toEqual({ id, status: "ignored", replayed: true })
    expect(() => accept(restored, { event: { ...event, title: "变更" } })).toThrow(/内容已变化/)
    expect(restored.items.list(OWNER, 1, "all").total).toBe(1)
    expect(accept(restored, { ownerId: OTHER }).replayed).toBe(false)
    expect(accept(restored, { event: { ...event, source: "alerts" } }).replayed).toBe(false)
    now += 23 * day
    expect(accept(restored).replayed).toBe(false)
  })

  it("百条跟进后进展仍可核对原始要求、最近问答与最新消息", () => {
    const store = open()
    accept(store)
    const id = String(store.items.list(OWNER, 1, "all").items[0]!.id)
    store.items.log(id, "result", "改期？")
    store.items.log(id, "answer", "同意改期")
    store.items.log(id, "result", "草稿已备好")
    for (let i = 0; i < 110; i++) store.items.log(id, "event", "复测" + i)
    const rows = store.items.detail(OWNER, id).history
    expect(rows[0]?.text).toContain(event.title)
    expect(rows.slice(1, 4).map(r => r.text)).toEqual(["改期？", "同意改期", "草稿已备好"])
    expect(rows.at(-1)?.text).toBe("复测109")
  })

  it("先按本人事项汇总，筛选后再分页，最近复查时间跨页有效", () => {
    const store = open(null, () => 1_000_000)
    const create = (key: string) => accept(store, { event: { ...event, event_id: key } }).id
    for (const minutes of [2, 5]) {
      const id = create(`later-${minutes}`)
      store.startRun(id, "fp")
      store.settle(id, { status: "waiting", summary: "复查", options: [], checkAfterMinutes: minutes })
    }
    store.startRun(create("started"), "fp")
    for (let i = 0; i < PAGE_SIZE; i++) create(`queue-${i}`)
    const done = create("done")
    store.startRun(done, "fp")
    store.settle(done, { status: "completed", summary: "已处理", options: [] })
    accept(store, { ownerId: OTHER, event: { ...event, source: "other" } })
    const page = store.items.list(OWNER, 2, "following")
    expect(page.items.map(item => item.status)).toEqual(["running", "waiting", "waiting"])
    expect(page.total).toBe(PAGE_SIZE + 3)
    expect(page.overview).toMatchObject({
      all: PAGE_SIZE + 4, nextWakeAt: 1_120_000, following: PAGE_SIZE + 3,
      counts: { waiting: 2, running: 1, queued: PAGE_SIZE, completed: 1 },
      sources: [{ source: "tickets", count: PAGE_SIZE + 4 }],
    })
    expect(store.items.list(OWNER, 1, "completed")).toMatchObject({ total: 1, overview: page.overview })
  })

  it("处理动态以本人的最后更新时间分桶，近期事项不随搜索变化，搜索按字面量匹配", () => {
    const hour = 3_600_000
    let now = 1_700_000_000_000
    const store = open(null, () => now)
    const old = accept(store, { event: { ...event, event_id: "old", title: "旧事项" } })
    store.startRun(old.id, "fp")
    store.settle(old.id, { status: "waiting", summary: "复核", options: [], checkAfterMinutes: 60 })
    now += 167 * hour
    const done = accept(store, { event: { ...event, event_id: "done", title: "确认 VPN 100%" } })
    store.startRun(done.id, "fp")
    store.settle(done.id, { status: "completed", summary: "完成", options: [] })
    now += hour
    accept(store, { event: { ...event, event_id: "last", title: "网络巡检" } })
    accept(store, { ownerId: OTHER, event: { ...event, event_id: "other", title: "其他人的 VPN" } })
    const page = store.items.list(OWNER, 1, "all", "vpn")
    expect(page.total).toBe(1)
    expect(page.items[0]?.title).toBe("确认 VPN 100%")
    expect(page.overview).toMatchObject({ all: 3, messages: 3, asOf: now, hours: [
      { age: 0, following: 1, completed: 0 }, { age: 1, following: 0, completed: 1 },
    ] })
    expect(page.overview.recent.map(item => item.title)).toEqual(["网络巡检", "确认 VPN 100%", "旧事项"])
    expect(store.items.list(OWNER, 1, "all", "%").total).toBe(1)
    expect(store.items.list(OWNER, 1, "following", "vpn")).toMatchObject({ total: 0, items: [], overview: page.overview })
    expect(store.items.list(OWNER, 1, "all", "TICKETS").total).toBe(3)
    expect(store.items.list(OWNER, 1, "all", "助手").total).toBe(3)
  })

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

  it("升级旧模型调用表不改写原决策卡，缺失的档位不参加统计", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sr-attempts-"))
    dirs.push(dir)
    const file = path.join(dir, "routing.db")
    const first = new SmartRoutingStore(file)
    const { id } = accept(first)
    first.startRun(id, "fp")
    first.settle(id, { status: "decision", summary: "是否重新排期？", options: ["改期", "保留"] })
    const original = first.listAttention(OWNER, 1).items[0]!
    first.db.exec(`ALTER TABLE sr_model_attempts DROP COLUMN profile;
      INSERT INTO sr_model_attempts(step,ordinal,role,elapsed,action)
      SELECT seq,1,'主模型',1250,'完成' FROM sr_steps WHERE kind='开始办理'`)
    first.close()
    const next = open(file)
    expect(next.listAttention(OWNER, 1).items[0]).toEqual(original)
    expect(next.db.prepare("SELECT profile,elapsed FROM sr_model_attempts").get()).toEqual({profile:null,elapsed:1250})
    expect(next.items.list(OWNER,1).overview.analysis).toEqual([])
  })

  it("重开旧库时撤下已被同毫秒新消息覆盖的方案，后续重启不重复更换待办", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sr-decision-"))
    dirs.push(dir)
    const file = path.join(dir, "routing.db")
    const first = new SmartRoutingStore(file, () => 12345)
    const { id } = accept(first)
    first.startRun(id, "fp")
    first.settle(id, { status: "decision", summary: "分批吗？", options: ["分批", "延期"] })
    const original = first.listAttention(OWNER, 1).items[0]!
    // 旧版本只追加进展，保留原卡。
    first.items.log(original.itemId!, "event", "客户拒绝分批")
    first.close()
    const second = new SmartRoutingStore(file)
    const updated = second.listAttention(OWNER, 1).items[0]!
    second.close()
    expect(updated.id).not.toBe(original.id)
    expect(updated).toMatchObject({ itemId: original.itemId, options: [] })
    expect(open(file).listAttention(OWNER, 1).items).toEqual([updated])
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

describe("持续跟进", () => {
  function submit(store: SmartRoutingStore, n: number, keyId = "one") {
    const target = { ...event, thread_id: "inc-42", event_id: String(n), title: "补充" + n }
    return store.accept({ ownerId: OWNER, event:target, digest:eventDigest(target), rule, enabled:true, revision:"v1", agentName:"助手", keyId })
  }

  it("正在处理时的多次更新只补跑一轮，另一密钥同编号不共用上下文", () => {
    const store = open()
    const first = submit(store, 1)
    store.startRun(first.id, "fp")
    submit(store, 2)
    submit(store, 3)
    expect(store.nextAccepted([])).toBeNull()
    store.settle(first.id, { status:"completed", summary:"首轮分析", options:[] })
    const next = store.nextAccepted([])!
    expect(next.context).toContain("补充2")
    expect(next.event.title).toBe("补充3")
    expect(next.context).not.toContain("补充3")
    const item = store.items.list(OWNER, 1).items[0]!
    expect(store.items.detail(OWNER, String(item.id)).history.filter(h => h.kind === "event").map(h => h.text))
      .toEqual(["补充1", "补充2", "补充3"])
    store.startRun(next.id, "fp")
    expect(store.nextAccepted([])).toBeNull()
    submit(store, 4, "two")
    expect(store.items.list(OWNER, 1).total).toBe(2)
    expect(store.nextAccepted([])?.context).toBe("")
  })

  it("服务重启后到期复查仅启动一次，手工结束则取消后续复查", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sr-wake-"))
    dirs.push(dir)
    const file = path.join(dir, "test.db")
    let now = 10_000
    const first = new SmartRoutingStore(file, () => now)
    const run = submit(first, 1)
    first.startRun(run.id, "fp")
    const waiting = {status:"waiting" as const,summary:"等待",options:[],checkAfterMinutes:1}
    first.settle(run.id, waiting)
    first.close()
    now += 60_000
    const store = open(file, () => now)
    store.wakeDue()
    store.wakeDue()
    const next = store.nextAccepted([])!
    expect(next.context).toContain("到期复查")
    store.startRun(next.id, "fp")
    expect(store.nextAccepted([])).toBeNull()
    store.settle(next.id, waiting)
    const item = store.items.list(OWNER,1).items[0]!
    store.closeItem(OWNER,String(item.id),now)
    now += 60_000
    store.wakeDue()
    expect(store.nextAccepted([])).toBeNull()
  })
})

describe("事项升级与输入边界", () => {
  it("从旧库升级只接管排队工作，保留旧待办和规则", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sr-upgrade-"))
    dirs.push(dir)
    const file = path.join(dir, "test.db")
    const old = new SmartRoutingStore(file)
    const saved = old.saveRules(OWNER, [rule], old.settings(OWNER).revision)
    const input = {ownerId: OWNER, event, digest:eventDigest(event), rule, enabled:true, revision:saved.revision, agentName:"助手"}
    const prior = old.accept(input)
    old.startRun(prior.id, "fp")
    old.settle(prior.id, { status:"decision",summary:"请决定",options:[] })
    const other = {...event,event_id:"second"}
    const queued = old.accept({...input,event:other,digest:eventDigest(other)})
    old.db.exec(`DROP VIEW sr_active_items; DROP TRIGGER sr_dispatch; DROP TRIGGER sr_result; DROP TRIGGER sr_decide; DROP TABLE sr_history; DROP TABLE sr_items; DROP INDEX idx_sr_item; DROP INDEX idx_sr_event;
      ALTER TABLE smart_routing_runs DROP COLUMN item_id; PRAGMA user_version=1`)
    old.close()
    const store = open(file)
    expect(store.settings(OWNER).rules).toEqual([rule])
    expect(store.nextAccepted([])?.id).toBe(queued.id)
    const backups = readdirSync(dir).filter(name => name.startsWith("test.db.pre-v4-"))
    expect(backups).toHaveLength(1)
    const snapshot = new DatabaseSync(path.join(dir, backups[0]!, "backup.db"), { readOnly: true })
    try {
      expect(snapshot.prepare("PRAGMA user_version").get()?.user_version).toBe(1)
      expect(snapshot.prepare("SELECT status FROM smart_routing_runs WHERE id=?").get(queued.id)?.status).toBe("accepted")
      expect(snapshot.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok")
    } finally { snapshot.close() }
    expect(store.items.list(OWNER,1).total).toBe(1)
    const card = store.listAttention(OWNER,1).items[0]!
    expect(card.itemId).toBeUndefined()
    expect(store.updateAttention(OWNER,card.id,"handled")).toBe(true)
  })

  it("排队合并时保留最新消息完整正文，损坏的规则不执行", () => {
    const store = open()
    const saved = store.saveRules(OWNER, [rule], store.settings(OWNER).revision)
    for (const n of [1,2]) {
      const target = {...event,event_id:String(n),thread_id:"ticket",body:"x".repeat(5000)+n}
      store.accept({ownerId: OWNER, event:target, digest:eventDigest(target), rule, enabled:true, revision:saved.revision, agentName:"助手"})
    }
    expect(store.nextAccepted([])?.event.body).toEqual("x".repeat(5000)+"2")
    store.db.exec("UPDATE smart_routing_settings SET rules_json='[]'")
    expect(() => store.settings(OWNER)).toThrow(RoutingError)
  })
})

it("第二版库升级保留规则与开关，第三版语义规则只读归档，不自动授权", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sr-judge-"))
  dirs.push(dir)
  const file = path.join(dir, "test.db")
  const old = new SmartRoutingStore(file)
  const initial = old.saveRules(OWNER, [rule], old.settings(OWNER).revision)
  old.saveEnabled(OWNER, true, initial.revision)
  old.db.exec("DROP TABLE sr_judgments; PRAGMA user_version=2")
  old.close()
  const upgraded = open(file)
  expect(upgraded.settings(OWNER)).toMatchObject({ enabled:true, rules:[rule], revision:initial.revision })
  const semantic = { ...rule, semantic:"客户不满", judgeId:"judge" }
  const saved = upgraded.saveRules(OWNER,[semantic],initial.revision)
  upgraded.saveEnabled(OWNER,false,saved.revision)
  upgraded.saveEnabled(OWNER,true,saved.revision)
  expect(upgraded.settings(OWNER).revision).toBe(saved.revision)
  upgraded.db.exec("PRAGMA user_version=3")
  upgraded.close()
  const store = open(file)
  expect(store.assistant(OWNER)).toMatchObject({ enabled:false,agentId:"",delegates:[] })
  expect(store.legacyRules(OWNER)).toEqual([semantic])
  expect(store.legacyRules(OTHER)).toEqual([])
  store.saveRules(OWNER,[rule],saved.revision)
  expect(store.legacyRules(OWNER)).toEqual([semantic])
})

it("通道最近十个来源不截断日收件量，日统计和周来源分别过期", () => {
  let now = 1_800_000_000_000
  const store = open(null, () => now)
  const { key } = store.createKey(OWNER, "告警", 1)
  for (let i = 0; i < 12; i++) {
    now += 1000
    const target = { ...event, source: "source-" + i }
    store.accept({ ownerId: OWNER, keyId: key.id, event: target, digest: eventDigest(target),
      enabled: false, rule: null, revision: store.settings(OWNER).revision, agentName: null })
  }
  const latest = Array.from({ length: 10 }, (_, i) => "source-" + (11 - i))
  expect(store.listKeys(OWNER)[0]).toMatchObject({ sources: latest, received24h: 12 })
  now += 86_400_000
  expect(store.listKeys(OWNER)[0]).toMatchObject({ sources: latest, received24h: 0 })
  now += 6 * 86_400_000
  expect(store.listKeys(OWNER)[0]).toMatchObject({ sources: [], received24h: 0 })
})

it("两库分段提交后重开，登记与回写均可恢复，人工进度和权限不被覆盖", async () => {
  const { projectService } = await import("../src/admin/projects.js")
  const dir = mkdtempSync(path.join(tmpdir(), "hub-recovery-"))
  dirs.push(dir)
  const file = path.join(dir, "routing.db")
  const projects = projectService(
    { listPlatformAccounts: () => [OWNER, OTHER].map(id => ({ id, username: "member" + id, enabled: true, role: "user" })) as never },
    path.join(dir, "projects.db"),
  )
  const access = projects.access(OWNER)
  let db = open(file)
  const r = { ...rule, goal: "draft" as const }
  const input = { ownerId: OWNER, event, digest: eventDigest(event), enabled: true, revision: "r", rule: r, agentName: "测试" }
  const first = db.accept(input)
  const run = db.nextAccepted([])!
  // Reject the acknowledgement after the independent project commit.
  db.db.exec("CREATE TRIGGER lose_ack BEFORE INSERT ON sr_task_ops BEGIN SELECT RAISE(ABORT,'lost'); END")
  expect(() => db.register(run, projects)).toThrow("lost")
  const original = access.workspace().projects[0]!.tasks[0]!
  db.db.exec("DROP TRIGGER lose_ack")
  stores.pop()!.close()
  projects.close()
  db = open(file)
  const resumed = db.nextAccepted([])!
  db.register(resumed, projects)
  expect(resumed.ticket?.task).toBe(original.id)
  expect(access.workspace().projects[0]!.tasks).toHaveLength(1)
  expect(() =>
    access.saveTask("POST", resumed.ticket!.project, {
      title: "转派",
      assignee: "member22",
      description: "",
      due: "",
      start: "",
      priority: "normal",
    }),
  ).toThrow(/不能转派/)
  expect(db.startRun(first.id, "test")).toBe(true)
  db.settle(first.id, { status: "completed", summary: "草稿", evidence: true, options: [] })
  access.progress(original.id, { revision: 1, progress: 40, note: "人工确认到这里" })
  db.db.exec("CREATE TRIGGER lost_result BEFORE UPDATE ON sr_task_ops WHEN NEW.state='synced' BEGIN SELECT RAISE(ABORT,'lost'); END")
  db.flush(projects)
  expect(access.results(original.id)).toHaveLength(1)
  db.db.exec("DROP TRIGGER lost_result; UPDATE sr_task_ops SET due=0")
  stores.pop()!.close()
  projects.close()
  db = open(file)
  db.flush(projects)
  expect(db.db.prepare("SELECT state FROM sr_task_ops").get()?.state).toBe("synced")
  expect(access.results(original.id)).toHaveLength(1)
  expect(access.workspace().projects[0]!.tasks[0]!.progress).toBe(40)
  expect(db.accept(input).replayed).toBe(true)
  expect(db.nextAccepted([])).toBeNull()
  projects.close()
})

it("超过百步的真实轮次按顺序翻页，快进七、三十与九十天保留边界清晰", async () => {
  const { trace, events } = await import("../src/smart-routing/ledger.js")
  const day = 86400000
  let clock = day
  const db = open(null, () => clock)
  const submit = (n: number, archive = false) => {
    const e = { ...event, thread_id: "thread42", event_id: "e" + n }
    return db.accept({
      ownerId: OWNER,
      event: e,
      digest: eventDigest(e),
      enabled: true,
      revision: "r",
      rule: archive ? null : rule,
      agentName: "测试",
    })
  }
  for (let n = 0; n < 55; n++) {
    const { id } = submit(n)
    expect(db.startRun(id, "test")).toBe(true)
    db.settle(id, { status: "completed", summary: "反馈", options: [] })
  }
  const ref = String(db.db.prepare("SELECT ref FROM sr_inbox WHERE event_id='e0'").get()?.ref)
  let cursor = 0
  const seq = []
  do {
    const result = trace(db.db, OWNER, ref, cursor)!
    seq.push(...result.steps.map(row => row.seq))
    cursor = Number(result.next)
  } while (cursor)
  expect(seq.length).toBe(110)
  expect(new Set(seq).size).toBe(110)
  expect(trace(db.db, OTHER, ref, 0)).toBeNull()
  expect(events(db.db, OWNER, 3, "").items).toHaveLength(15)
  clock += 7 * day
  submit(80, true)
  expect(trace(db.db, OWNER, ref, 0)?.payload).toBeTruthy()
  clock++
  submit(81, true)
  expect(trace(db.db, OWNER, ref, 0)?.payload).toBeNull()
  expect(submit(0).replayed).toBe(true)
  clock = 31 * day
  expect(submit(0).replayed).toBe(true)
  clock++
  expect(submit(0).replayed).toBe(false)
  clock = 91 * day + 1
  submit(82, true)
  expect(trace(db.db, OWNER, ref, 0)).toBeNull()
})

it("从 v4 与项目 v1 的停写副本升级，拒绝损坏数据，恢复两份备份后仍能识别原记录", async () => {
  const { projectService } = await import("../src/admin/projects.js")
  const { copyFileSync } = await import("node:fs")
  const dir = mkdtempSync(path.join(tmpdir(), "hub-upgrade-"))
  dirs.push(dir)
  const file = path.join(dir, "routing.db"),
    project = path.join(dir, "project.db")
  const old = open(file)
  const key = old.createKey(OWNER, "旧接入", 1)
  const input = {
    ownerId: OWNER,
    event,
    digest: eventDigest(event),
    enabled: false,
    rule: null,
    revision: "v",
    agentName: null,
    keyId: key.key.id,
  }
  const run = old.accept(input)
  stores.pop()!.close()
  const raw = new DatabaseSync(file)
  raw.exec(`PRAGMA foreign_keys=OFF;
    DROP TRIGGER sr_dispatch; DROP TRIGGER sr_result; DROP TRIGGER sr_decide; DROP VIEW sr_active_items;
    DROP TABLE sr_inbox; DROP TABLE sr_steps; DROP TABLE sr_inputs; DROP TABLE sr_task_ops;
    CREATE TABLE old_events(id TEXT PRIMARY KEY,owner_id INTEGER NOT NULL,source TEXT NOT NULL,event_id TEXT NOT NULL,
      digest TEXT NOT NULL,payload_json TEXT NOT NULL,received_at REAL NOT NULL,UNIQUE(owner_id,source,event_id));
    INSERT INTO old_events SELECT id,owner_id,source,event_id,digest,payload_json,received_at FROM smart_routing_events;
    DROP TABLE smart_routing_events; ALTER TABLE old_events RENAME TO smart_routing_events; PRAGMA user_version=4;`)
  raw.close()
  const service = projectService(
    { listPlatformAccounts: () => [{ id: OWNER, username: "owner", enabled: true, role: "user" }] as never },
    project,
  )
  const p = service.access(OWNER)
  const id = p.create({ name: "旧项目" }).id
  service.close()
  const db = new DatabaseSync(project)
  db.exec(`DROP TRIGGER inbox_INSERT; DROP TRIGGER inbox_UPDATE; DROP TABLE event_inboxes;
    DROP TABLE event_bindings; DROP TABLE event_work; DROP TABLE event_receipts; DROP TABLE event_results;
    DROP INDEX tasks_current; DROP INDEX tasks_current_member; ALTER TABLE tasks DROP COLUMN eventArchived;
    DROP INDEX event_task_links; PRAGMA user_version=1;`)
  db.close()
  const upgraded = open(file)
  expect(upgraded.findKey(hashToken(key.token))?.id).toBe(key.key.id)
  expect(upgraded.accept(input)).toMatchObject({ id: run.id, replayed: true })
  expect(upgraded.nextAccepted([])).toBeNull()
  expect(p.workspace().projects[0]?.id).toBe(id)
  expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  service.close()
  stores.pop()!.close()
  for (const [name, v] of [
    ["routing.db", 4],
    ["project.db", 1],
  ] as const) {
    const backup = readdirSync(dir).find(f => f.startsWith(name + ".pre-"))!
    const rollback = path.join(dir, name + ".restored")
    copyFileSync(path.join(dir, backup, "backup.db"), rollback)
    const restored = new DatabaseSync(rollback)
    expect(restored.prepare("PRAGMA user_version").get()?.user_version).toBe(v)
    expect(restored.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok")
    expect(restored.prepare(v === 4 ? "SELECT id FROM smart_routing_runs" : "SELECT id FROM projects").get()?.id).toBe(
      v === 4 ? run.id : id,
    )
    restored.close()
  }
})

it("子进程在项目提交后路由确认前退出，重新打开两库按回执取回同一任务",async()=>{
  const {spawnSync}=await import("node:child_process")
  const {projectService}=await import("../src/admin/projects.js")
  const dir=mkdtempSync(path.join(tmpdir(),"hub-crash-"))
  dirs.push(dir)
  const file=path.join(dir,"routing.db"), project=path.join(dir,"projects.db")
  const before=open(file)
  const accepted=before.accept({ownerId:OWNER,event,digest:eventDigest(event),enabled:true,revision:"v",rule,agentName:"助手"})
  stores.pop()!.close()
  const child=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {SmartRoutingStore} from "./apps/smbot/src/smart-routing/store.ts"
    import {projectService} from "./apps/smbot/src/admin/projects.ts"
    const store=new SmartRoutingStore(process.argv[1])
    const projects=projectService({listPlatformAccounts:()=>[{id:11,username:"m",enabled:true,role:"user"}]},process.argv[2])
    const run=store.nextAccepted([])
    store.db.exec("CREATE TEMP TRIGGER stop_ack BEFORE INSERT ON sr_task_ops BEGIN SELECT crash(); END")
    store.db.function("crash",()=>process.exit(74))
    store.register(run,projects)
  `,file,project],{encoding:"utf8",timeout:12000})
  expect(child.status,child.stderr).toBe(74)
  const projects=projectService({listPlatformAccounts:()=>[{id:OWNER,username:"m",role:"user",enabled:true}] as never},project)
  try{
    const access=projects.access(OWNER)
    const original=access.workspace().projects[0]!.tasks[0]!
    const recovered=open(file)
    const run=recovered.nextAccepted([])!
    expect(run.id).toBe(accepted.id)
    recovered.register(run,projects)
    expect(run.ticket?.task).toBe(original.id)
    expect(recovered.startRun(run.id,"fake")).toBe(true)
    expect(recovered.startRun(run.id,"fake")).toBe(false)
    recovered.settle(run.id,{status:"completed",summary:"仅此一次",options:[]})
    recovered.flush(projects)
    expect(access.results(original.id)).toHaveLength(1)
    expect(access.workspace().projects[0]!.tasks).toHaveLength(1)
  }finally{projects.close()}
},15000)
