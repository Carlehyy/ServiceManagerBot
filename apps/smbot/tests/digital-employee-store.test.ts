/**
 * 数字员工会话存储：owner 隔离、消息幂等键、事件游标、ASK requestId 原样保留、
 * 待答/已回答过滤，以及数据库重开时把「运行态」收敛为中断/取消。
 * 用注入时钟拿到确定的秒级时间戳；重开用例只在系统临时目录里落一个真实库文件，测试后删除。
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 临时目录里的真实库文件（不落在仓库内），由 afterEach 清理。 */
function tempDbFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-de-store-"))
  dirs.push(dir)
  return path.join(dir, "digital-employee.db")
}

/** 可推进的秒级时钟：同一时刻放心造并列，需要「更新更晚」时再 set。 */
function fakeClock(start = 1_000): { now: () => number; set: (value: number) => void } {
  let current = start
  return { now: () => current, set: (value: number): void => { current = value } }
}

describe("DigitalEmployeeStore owner 隔离", () => {
  it("列表只回自己的会话，读取他人会话视为不存在", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const mine = store.create(11, "agent-a", "我的会话")
    const theirs = store.create(22, "agent-b", "别人的会话")

    expect(store.list(11).map(conversation => conversation.id)).toEqual([mine.id])
    expect(store.list(22).map(conversation => conversation.id)).toEqual([theirs.id])
    expect(store.list(33)).toEqual([])

    expect(store.get(mine.id, 11)).toMatchObject({ ownerId: 11, agentId: "agent-a", title: "我的会话", status: "idle" })
    expect(store.get(mine.id, 22)).toBeNull()
    expect(store.get(theirs.id, 11)).toBeNull()
    expect(store.get("no-such-conversation", 11)).toBeNull()
  })

  it("列表按 updatedAt 倒序、同刻按 id 倒序，触达后排到最前", () => {
    const clock = fakeClock(1_000)
    const store = new DigitalEmployeeStore(null, clock.now)
    // create 内部读两次时钟拿到同一个值：三条会话 updatedAt 相同。
    const a = store.create(11, "agent-a")
    const b = store.create(11, "agent-a")
    const c = store.create(11, "agent-a")
    expect(new Set([a.updatedAt, b.updatedAt, c.updatedAt])).toEqual(new Set([1_000]))

    const tieOrder = [a.id, b.id, c.id].sort().reverse()
    expect(store.list(11).map(conversation => conversation.id)).toEqual(tieOrder)

    clock.set(2_000)
    store.touchConversation(a.id)
    expect(store.list(11).map(conversation => conversation.id)).toEqual([a.id, ...[b.id, c.id].sort().reverse()])

    clock.set(3_000)
    store.setConversationStatus(c.id, "interrupted")
    expect(store.list(11).map(conversation => conversation.id)).toEqual([c.id, a.id, b.id])
    expect(store.list(11).map(conversation => conversation.status)).toEqual(["interrupted", "idle", "idle"])
  })
})

describe("DigitalEmployeeStore 消息幂等键", () => {
  it("同一 clientMessageId 能查回原消息，重复写入被唯一约束挡住", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const other = store.create(11, "agent-a")

    const sent = store.addMessage(conversation.id, "user", "你好", "complete", "cmid-00000001")
    // addMessage 的返回值不回显幂等键，落库值通过 messages()/findClientMessage() 读。
    expect(sent.status).toBe("complete")
    expect(store.messages(conversation.id)).toHaveLength(1)
    expect(store.messages(conversation.id)[0]?.clientMessageId).toBe("cmid-00000001")

    const prior = store.findClientMessage(conversation.id, "cmid-00000001")
    expect(prior?.id).toBe(sent.id)
    expect(prior).toMatchObject({ conversationId: conversation.id, role: "user", content: "你好", status: "complete" })

    // 幂等键按会话隔离，未知键返回 null。
    expect(store.findClientMessage(conversation.id, "cmid-99999999")).toBeNull()
    expect(store.findClientMessage(other.id, "cmid-00000001")).toBeNull()

    // 同一键再写一次会撞 UNIQUE(conversation_id, client_message_id)，不会产生第二条消息。
    expect(() => store.addMessage(conversation.id, "user", "重复发送", "complete", "cmid-00000001")).toThrow()
    expect(store.messages(conversation.id)).toHaveLength(1)
    expect(store.messages(conversation.id).map(message => message.clientMessageId)).toEqual(["cmid-00000001"])

    // 没有幂等键的消息不受唯一约束限制（NULL 不参与去重）。
    store.addMessage(conversation.id, "assistant", "", "running")
    store.addMessage(conversation.id, "assistant", "", "running")
    expect(store.messages(conversation.id)).toHaveLength(3)
    expect(store.messages(conversation.id)[0]?.id).toBe(sent.id)
  })
})

describe("DigitalEmployeeStore 事件游标", () => {
  it("事件 id 单调递增，after 只回游标之后的事件", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const other = store.create(11, "agent-a")

    const e1 = store.appendEvent(conversation.id, "message", { step: 1 })
    const e2 = store.appendEvent(conversation.id, "status", { status: "running" })
    const e3 = store.appendEvent(conversation.id, "message", { step: 3 })
    const e4 = store.appendEvent(conversation.id, "error", { error: "boom" })
    const events = [e1, e2, e3, e4]

    expect(events.map(event => event.id)).toEqual([e1.id, e2.id, e3.id, e4.id])
    for (let index = 1; index < events.length; index += 1) expect(events[index]!.id).toBeGreaterThan(events[index - 1]!.id)
    expect(e1.payload).toEqual({ step: 1 })
    expect(e4.type).toBe("error")

    expect(store.events(conversation.id, 0).map(event => event.id)).toEqual(events.map(event => event.id))
    expect(store.events(conversation.id, e2.id).map(event => event.id)).toEqual([e3.id, e4.id])
    expect(store.events(conversation.id, e4.id)).toEqual([])
    // 负游标按 0 处理。
    expect(store.events(conversation.id, -10).map(event => event.id)).toEqual(events.map(event => event.id))
    // limit 至少 1 条，按游标顺序取。
    expect(store.events(conversation.id, 0, 0).map(event => event.id)).toEqual([e1.id])
    expect(store.events(conversation.id, 0, 2).map(event => event.id)).toEqual([e1.id, e2.id])

    // 游标不跨会话串台。
    const otherEvent = store.appendEvent(other.id, "status", { status: "idle" })
    expect(store.events(other.id, 0).map(event => event.id)).toEqual([otherEvent.id])
    expect(store.events(conversation.id, otherEvent.id)).toEqual([])
  })

  it("默认 200 条、上限 500 条", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    for (let index = 0; index < 501; index += 1) store.appendEvent(conversation.id, "status", { index })

    expect(store.events(conversation.id, 0)).toHaveLength(200)
    expect(store.events(conversation.id, 0, 10_000)).toHaveLength(500)
    expect(store.events(conversation.id, 0, 1)).toHaveLength(1)

    const all = store.events(conversation.id, 0, 500)
    for (let index = 1; index < all.length; index += 1) expect(all[index]!.id).toBeGreaterThan(all[index - 1]!.id)
  })
})

describe("DigitalEmployeeStore ASK", () => {
  it("requestId 以 JSON 原样保存，数字与同形字符串互不覆盖", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const other = store.create(11, "agent-a")
    const message = store.addMessage(conversation.id, "assistant", "", "running")

    const numeric = store.addAsk(conversation.id, message.id, 42, { fields: [{ name: "choice", type: "string" }] })
    const numericText = store.addAsk(conversation.id, message.id, "42", { fields: [] })
    const textual = store.addAsk(conversation.id, message.id, "req-7f3a", { fields: [] })
    const zero = store.addAsk(conversation.id, message.id, 0, { fields: [] })

    expect(numeric.requestId).toBe(42)
    expect(store.getAsk(numeric.id, conversation.id)).toMatchObject({ requestId: 42, status: "pending", messageId: message.id })
    expect(typeof store.getAsk(numeric.id, conversation.id)?.requestId).toBe("number")
    expect(store.getAsk(numeric.id, conversation.id)?.payload).toEqual({ fields: [{ name: "choice", type: "string" }] })

    expect(store.getAsk(numericText.id, conversation.id)?.requestId).toBe("42")
    expect(typeof store.getAsk(numericText.id, conversation.id)?.requestId).toBe("string")
    expect(store.getAsk(textual.id, conversation.id)?.requestId).toBe("req-7f3a")
    expect(store.getAsk(zero.id, conversation.id)?.requestId).toBe(0)

    // 同一个 message 上 42 与 "42" 是两条不同 ASK（UNIQUE(message_id, request_id_json)）。
    expect(store.asks(conversation.id)).toHaveLength(4)

    // ASK 读取按会话隔离。
    expect(store.getAsk(numeric.id, other.id)).toBeNull()
    expect(store.getAsk("no-such-ask", conversation.id)).toBeNull()
    expect(store.pendingAsks(other.id)).toEqual([])

    // addAsk 会把会话推进到 waiting_input。
    expect(store.get(conversation.id, 11)?.status).toBe("waiting_input")
  })

  it("pendingAsks 只回待答，finishAsk 只结算一次且保留历史", () => {
    const clock = fakeClock(1_000)
    const store = new DigitalEmployeeStore(null, clock.now)
    const conversation = store.create(11, "agent-a")
    const message = store.addMessage(conversation.id, "assistant", "", "running")
    clock.set(1_001)
    const first = store.addAsk(conversation.id, message.id, 7, {})
    clock.set(1_002)
    const second = store.addAsk(conversation.id, message.id, 8, {})
    clock.set(1_003)
    const third = store.addAsk(conversation.id, message.id, 9, {})

    expect(store.pendingAsks(conversation.id).map(ask => ask.id)).toEqual([first.id, second.id, third.id])
    expect(store.asks(conversation.id).map(ask => ask.status)).toEqual(["pending", "pending", "pending"])

    store.finishAsk(first.id, "answered")
    expect(store.pendingAsks(conversation.id).map(ask => ask.id)).toEqual([second.id, third.id])
    expect(store.asks(conversation.id).map(ask => ask.status)).toEqual(["answered", "pending", "pending"])
    expect(store.getAsk(first.id, conversation.id)?.status).toBe("answered")

    // 已结算的 ASK 再结算不会改状态（只更新 pending）。
    store.finishAsk(first.id, "cancelled")
    expect(store.getAsk(first.id, conversation.id)?.status).toBe("answered")

    store.finishAsk(second.id, "cancelled")
    expect(store.getAsk(second.id, conversation.id)?.status).toBe("cancelled")
    expect(store.pendingAsks(conversation.id).map(ask => ask.id)).toEqual([third.id])

    // 结算不删历史。
    expect(store.asks(conversation.id).map(ask => ask.id)).toEqual([first.id, second.id, third.id])
  })
})

describe("DigitalEmployeeStore 重开数据库", () => {
  it("running/waiting_input 会话标中断、running 消息标中断、pending ASK 标取消", () => {
    const file = tempDbFile()
    const clock = fakeClock(5_000)
    const before = new DigitalEmployeeStore(file, clock.now)

    const running = before.create(11, "agent-running", "运行中的会话")
    const runningMessage = before.addMessage(running.id, "assistant", "", "running")

    const waiting = before.create(11, "agent-waiting", "等待输入的会话")
    const waitingMessage = before.addMessage(waiting.id, "assistant", "上一轮回答", "complete")
    const pendingAsk = before.addAsk(waiting.id, waitingMessage.id, 7, { fields: [] })

    const answered = before.create(11, "agent-answered", "已回答的会话")
    const answeredMessage = before.addMessage(answered.id, "assistant", "", "running")
    const answeredAsk = before.addAsk(answered.id, answeredMessage.id, "req-1", {})
    before.finishAsk(answeredAsk.id, "answered")

    const idle = before.create(11, "agent-idle", "空闲的会话")
    const idleMessage = before.addMessage(idle.id, "user", "你好", "complete", "cmid-idle-0001")

    expect(before.get(running.id, 11)?.status).toBe("running")
    expect(before.get(waiting.id, 11)?.status).toBe("waiting_input")
    before.close()

    // 同一个库文件重开：构造时收敛未完成的运行态。
    const after = new DigitalEmployeeStore(file, clock.now)

    expect(after.get(running.id, 11)?.status).toBe("interrupted")
    expect(after.messages(running.id).map(message => message.status)).toEqual(["interrupted"])
    expect(after.messages(running.id)[0]?.id).toBe(runningMessage.id)

    expect(after.get(waiting.id, 11)?.status).toBe("interrupted")
    expect(after.messages(waiting.id).map(message => message.status)).toEqual(["complete"])
    expect(after.getAsk(pendingAsk.id, waiting.id)?.status).toBe("cancelled")
    expect(after.pendingAsks(waiting.id)).toEqual([])

    // 已回答的 ASK 不因重开被改写。
    expect(after.get(answered.id, 11)?.status).toBe("interrupted")
    expect(after.getAsk(answeredAsk.id, answered.id)?.status).toBe("answered")

    // 空闲会话与已完成消息原样保留，重开不是清库。
    expect(after.get(idle.id, 11)?.status).toBe("idle")
    expect(after.messages(idle.id).map(message => message.status)).toEqual(["complete"])
    expect(after.messages(idle.id)[0]?.clientMessageId).toBe("cmid-idle-0001")
    expect(after.findClientMessage(idle.id, "cmid-idle-0001")?.id).toBe(idleMessage.id)
    expect(after.list(11).map(conversation => conversation.id).sort()).toEqual([running.id, waiting.id, answered.id, idle.id].sort())
    expect(after.asks(waiting.id)).toHaveLength(1)

    after.close()
  })
})

describe("DigitalEmployeeStore close", () => {
  it("close 幂等，关闭后不再接受读写", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    store.appendEvent(conversation.id, "status", { status: "idle" })

    store.close()
    expect(() => store.close()).not.toThrow()
    expect(() => store.list(11)).toThrow()
    expect(() => store.appendEvent(conversation.id, "status", { status: "idle" })).toThrow()
  })
})

describe("DigitalEmployeeStore 问答记录", () => {
  it("回答与「已回答」状态、带回答的 ask 事件在同一事务里落库，刷新后仍能读回", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const message = store.addMessage(conversation.id, "assistant", "", "running")
    const ask = store.recordAsk(conversation.id, message.id, 7, { message: "请补充", fields: [{ name: "q", type: "string" }] })
    expect(ask.answers).toEqual([])
    expect(store.get(conversation.id, 11)?.status).toBe("waiting_input")

    store.answerAsk(conversation.id, ask.id, [["打印机报错"], ["-3"]])
    expect(store.getAsk(ask.id, conversation.id)).toMatchObject({ status: "answered", answers: [["打印机报错"], ["-3"]] })
    expect(store.get(conversation.id, 11)?.status).toBe("running")
    expect(store.pendingAsks(conversation.id)).toEqual([])
    const events = store.events(conversation.id, 0)
    const answeredEvent = events.find(event => event.type === "ask" && (event.payload as { status?: string }).status === "answered")
    expect(answeredEvent).toBeDefined()
    expect((answeredEvent!.payload as { answers?: unknown }).answers).toEqual([["打印机报错"], ["-3"]])
    store.close()
  })

  it("回答列损坏时按没有回答处理，不影响提问本身", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const message = store.addMessage(conversation.id, "assistant", "", "running")
    const ask = store.recordAsk(conversation.id, message.id, 8, { fields: [] })
    store.db.prepare("UPDATE digital_employee_asks SET answers_json=? WHERE id=?").run("{broken", ask.id)
    const reopened = store.getAsk(ask.id, conversation.id)
    expect(reopened).toMatchObject({ id: ask.id, answers: [] })
    store.close()
  })
})
