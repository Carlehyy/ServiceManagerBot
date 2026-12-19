/**
 * 数字员工会话存储的事务方法：发送开跑、本轮收尾、ASK 登记与回答、取消收敛、游标定位。
 * 重点验证两件事：多步写入要么全部生效、要么全部不生效（用 SQLite 触发器模拟写入中途失败）；
 * 库里的记录损坏时读取不抛错。全部使用内存库，不落盘。
 */
import { describe, expect, it } from "vitest"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"

const OWNER = 11
const clock = (): number => 1_000

/** 在指定表上装一个触发器，让满足条件的写入以约束错误失败；返回拆除函数。 */
function failInsertOn(store: DigitalEmployeeStore, table: "messages" | "events", when: string): () => void {
  store.db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON digital_employee_${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`)
  return () => store.db.exec("DROP TRIGGER synthetic_failure")
}

const eventShape = (store: DigitalEmployeeStore, conversationId: string) =>
  store.events(conversationId, 0).map(event => [event.type, event.type === "status" ? (event.payload as { status: string }).status : ""] as const)

describe("DigitalEmployeeStore startTurn（发送开跑）", () => {
  it("一次写入用户消息、两条消息事件与运行中的回复，并把会话置为 running", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")

    const turn = store.startTurn(conversation.id, "你好", "cmid-00000001")

    expect(turn.kind).toBe("started")
    if (turn.kind !== "started") return
    expect(turn.userMessage).toMatchObject({ conversationId: conversation.id, role: "user", content: "你好", status: "complete" })
    expect(turn.replyMessage).toMatchObject({ conversationId: conversation.id, role: "assistant", content: "", status: "running" })
    expect(store.messages(conversation.id).map(message => [message.role, message.status])).toEqual([["user", "complete"], ["assistant", "running"]])
    expect(store.findClientMessage(conversation.id, "cmid-00000001")?.id).toBe(turn.userMessage.id)
    expect(store.events(conversation.id, 0).map(event => event.type)).toEqual(["message", "message"])
    expect(store.get(conversation.id, OWNER)?.status).toBe("running")
  })

  it("同一 clientMessageId 重放只返回已有消息；会话运行中或等待输入时返回 busy 且不写入", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const first = store.startTurn(conversation.id, "你好", "cmid-00000001")

    const replay = store.startTurn(conversation.id, "你好（重放）", "cmid-00000001")
    expect(replay.kind).toBe("replayed")
    if (replay.kind !== "replayed" || first.kind !== "started") return
    expect(replay.userMessage).toMatchObject({ id: first.userMessage.id, content: "你好", status: "complete" })
    expect(store.messages(conversation.id)).toHaveLength(2)

    // 会话仍在运行：换了幂等键的新消息也不开跑。
    expect(store.startTurn(conversation.id, "第二条", "cmid-00000002")).toEqual({ kind: "busy" })
    expect(store.messages(conversation.id)).toHaveLength(2)
    expect(store.events(conversation.id, 0)).toHaveLength(2)

    // 等待输入同样算未结束。
    const reply = store.messages(conversation.id)[1]!
    store.addAsk(conversation.id, reply.id, 7, { fields: [] })
    expect(store.get(conversation.id, OWNER)?.status).toBe("waiting_input")
    expect(store.startTurn(conversation.id, "第三条", "cmid-00000003")).toEqual({ kind: "busy" })
  })

  it("写入中途失败时整轮回滚：不留下用户消息、事件或运行中的回复，幂等键也没被占用", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const remove = failInsertOn(store, "messages", "NEW.role='assistant'")

    expect(() => store.startTurn(conversation.id, "你好", "cmid-00000001")).toThrow("synthetic write failure")
    expect(store.messages(conversation.id)).toEqual([])
    expect(store.events(conversation.id, 0)).toEqual([])
    expect(store.get(conversation.id, OWNER)?.status).toBe("idle")
    expect(store.findClientMessage(conversation.id, "cmid-00000001")).toBeNull()

    // 故障排除后，同一个幂等键可以正常开跑。
    remove()
    expect(store.startTurn(conversation.id, "你好", "cmid-00000001").kind).toBe("started")
    expect(store.messages(conversation.id)).toHaveLength(2)
  })
})

describe("DigitalEmployeeStore finishRun（本轮收尾）", () => {
  function running(overrides: Partial<{ status: "failed" | "interrupted" | "complete" }> = {}) {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const turn = store.startTurn(conversation.id, "你好", `cmid-${Math.random()}`)
    if (turn.kind !== "started") throw new Error("开跑失败")
    return { store, conversation, reply: turn.replyMessage, ...overrides }
  }

  it("完成：回复写入终态文本，追加消息事件与 idle 状态事件，会话回到 idle", () => {
    const { store, conversation, reply } = running()

    store.finishRun(conversation.id, reply.id, "这是回答", "complete")

    expect(store.messages(conversation.id)[1]).toMatchObject({ id: reply.id, content: "这是回答", status: "complete" })
    expect(store.get(conversation.id, OWNER)?.status).toBe("idle")
    expect(eventShape(store, conversation.id)).toEqual([["message", ""], ["message", ""], ["message", ""], ["status", "idle"]])
    expect(store.events(conversation.id, 0)[2]?.payload).toMatchObject({ id: reply.id, content: "这是回答", status: "complete" })
  })

  it("失败：回复标为 failed、追加 error 事件，会话回到 idle，仍在等待的 ASK 一并取消", () => {
    const { store, conversation, reply } = running()
    const ask = store.addAsk(conversation.id, reply.id, 7, { fields: [] })

    store.finishRun(conversation.id, reply.id, "助手运行失败，请检查 Agent 状态与目标电脑连接后重试", "failed")

    expect(store.messages(conversation.id)[1]).toMatchObject({ status: "failed" })
    expect(store.get(conversation.id, OWNER)?.status).toBe("idle")
    expect(store.getAsk(ask.id, conversation.id)?.status).toBe("cancelled")
    expect(store.events(conversation.id, 0).map(event => event.type)).toEqual(["message", "message", "message", "error", "status"])
    expect(store.events(conversation.id, 0)[3]?.payload).toEqual({ error: "助手运行失败，请检查 Agent 状态与目标电脑连接后重试" })
  })

  it("中断：回复与会话都标为 interrupted", () => {
    const { store, conversation, reply } = running()

    store.finishRun(conversation.id, reply.id, "本轮已停止", "interrupted")

    expect(store.messages(conversation.id)[1]).toMatchObject({ content: "本轮已停止", status: "interrupted" })
    expect(store.get(conversation.id, OWNER)?.status).toBe("interrupted")
    expect(store.events(conversation.id, 0).at(-1)?.payload).toEqual({ status: "interrupted" })
  })

  it("写入中途失败时整笔回滚：回复与会话保持运行中，不出现半截收尾", () => {
    const { store, conversation, reply } = running()
    const ask = store.addAsk(conversation.id, reply.id, 7, { fields: [] })
    const remove = failInsertOn(store, "events", "NEW.type='error'")

    expect(() => store.finishRun(conversation.id, reply.id, "失败", "failed")).toThrow("synthetic write failure")
    expect(store.messages(conversation.id)[1]).toMatchObject({ content: "", status: "running" })
    expect(store.get(conversation.id, OWNER)?.status).toBe("waiting_input")
    expect(store.getAsk(ask.id, conversation.id)?.status).toBe("pending")
    expect(store.events(conversation.id, 0).some(event => event.type === "error")).toBe(false)

    remove()
    store.finishRun(conversation.id, reply.id, "失败", "failed")
    expect(store.get(conversation.id, OWNER)?.status).toBe("idle")
  })
})

describe("DigitalEmployeeStore recordAsk / answerAsk", () => {
  it("登记 ASK 时一并写入 ask 事件并把会话置为 waiting_input；回答后置为已回答并回到 running", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const turn = store.startTurn(conversation.id, "你好", "cmid-00000001")
    if (turn.kind !== "started") throw new Error("开跑失败")

    const ask = store.recordAsk(conversation.id, turn.replyMessage.id, 42, { message: "请选择", fields: [{ name: "choice", type: "string", required: true }] })

    expect(ask).toMatchObject({ conversationId: conversation.id, messageId: turn.replyMessage.id, requestId: 42, status: "pending" })
    expect(store.get(conversation.id, OWNER)?.status).toBe("waiting_input")
    expect(eventShape(store, conversation.id).slice(2)).toEqual([["ask", ""], ["status", "waiting_input"]])
    expect(store.events(conversation.id, 0)[2]?.payload).toMatchObject({ id: ask.id, requestId: 42 })

    store.answerAsk(conversation.id, ask.id, [["已回答"]])

    expect(store.getAsk(ask.id, conversation.id)?.status).toBe("answered")
    expect(store.pendingAsks(conversation.id)).toEqual([])
    expect(store.get(conversation.id, OWNER)?.status).toBe("running")
    expect(store.events(conversation.id, 0).at(-1)?.payload).toEqual({ status: "running" })
  })

  it("登记或回答写入中途失败时整笔回滚，不出现「会话在等待输入、问题却查不到」", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const reply = store.addMessage(conversation.id, "assistant", "", "running")
    const remove = failInsertOn(store, "events", "NEW.type='ask'")

    expect(() => store.recordAsk(conversation.id, reply.id, 42, { fields: [] })).toThrow("synthetic write failure")
    expect(store.asks(conversation.id)).toEqual([])
    expect(store.get(conversation.id, OWNER)?.status).toBe("running")

    remove()
    const ask = store.recordAsk(conversation.id, reply.id, 42, { fields: [] })
    const removeStatus = failInsertOn(store, "events", "NEW.type='status'")
    expect(() => store.answerAsk(conversation.id, ask.id, [["已回答"]])).toThrow("synthetic write failure")
    expect(store.getAsk(ask.id, conversation.id)?.status).toBe("pending")
    expect(store.get(conversation.id, OWNER)?.status).toBe("waiting_input")
  })
})

describe("DigitalEmployeeStore interrupt（取消收敛）", () => {
  it("把运行中的回复、待答 ASK 与会话状态一次改为中断，并追加对应事件", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const user = store.addMessage(conversation.id, "user", "你好", "complete", "cmid-00000001")
    const first = store.addMessage(conversation.id, "assistant", "", "running")
    const second = store.addMessage(conversation.id, "assistant", "", "running")
    const ask = store.addAsk(conversation.id, second.id, 7, { fields: [] })
    const before = store.latestEventId(conversation.id)

    const converged = store.interrupt(conversation.id)

    expect(converged.map(message => message.id)).toEqual([first.id, second.id])
    expect(store.messages(conversation.id).map(message => [message.id, message.status])).toEqual([[user.id, "complete"], [first.id, "interrupted"], [second.id, "interrupted"]])
    expect(store.getAsk(ask.id, conversation.id)?.status).toBe("cancelled")
    expect(store.get(conversation.id, OWNER)?.status).toBe("interrupted")
    const appended = store.events(conversation.id, before)
    expect(appended.map(event => [event.type, (event.payload as { id?: string; status: string }).id ?? null, (event.payload as { status: string }).status]))
      .toEqual([["message", first.id, "interrupted"], ["message", second.id, "interrupted"], ["status", null, "interrupted"]])
  })

  it("会话状态已是 interrupted 但回复仍挂在运行中时，只收敛这些回复", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const stuck = store.addMessage(conversation.id, "assistant", "", "running")
    store.setConversationStatus(conversation.id, "interrupted")

    expect(store.interrupt(conversation.id).map(message => message.id)).toEqual([stuck.id])
    expect(store.messages(conversation.id)[0]?.status).toBe("interrupted")
  })

  it("没有遗留的运行态时不写入任何内容", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    store.addMessage(conversation.id, "user", "你好", "complete", "cmid-00000001")
    const before = store.latestEventId(conversation.id)

    expect(store.interrupt(conversation.id)).toEqual([])
    expect(store.latestEventId(conversation.id)).toBe(before)
    expect(store.get(conversation.id, OWNER)?.status).toBe("idle")
  })
})

describe("DigitalEmployeeStore 游标定位与损坏记录", () => {
  it("latestEventId 返回本会话的最大事件 id，没有事件时为 0，不受其他会话影响", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const other = store.create(OWNER, "agent-b")

    expect(store.latestEventId(conversation.id)).toBe(0)
    const own = store.appendEvent(conversation.id, "status", { status: "running" })
    store.appendEvent(other.id, "status", { status: "idle" })
    expect(store.latestEventId(conversation.id)).toBe(own.id)
    expect(store.latestEventId(other.id)).toBe(own.id + 1)
  })

  it("ASK 的 requestId 或 payload 解码损坏时读取不抛错：requestId 为 null、payload 为 null", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const message = store.addMessage(conversation.id, "assistant", "", "running")
    const broken = store.addAsk(conversation.id, message.id, 7, { fields: [] })
    const shapeless = store.addAsk(conversation.id, message.id, 8, { fields: [] })
    const brokenPayload = store.addAsk(conversation.id, message.id, 9, { fields: [] })
    const intact = store.addAsk(conversation.id, message.id, 10, { fields: [] })
    const update = store.db.prepare("UPDATE digital_employee_asks SET request_id_json=?, payload_json=? WHERE id=?")
    update.run("{broken", JSON.stringify({ fields: [] }), broken.id)
    update.run(JSON.stringify({ id: 7 }), JSON.stringify({ fields: [] }), shapeless.id)
    update.run("42", "not json", brokenPayload.id)

    expect(store.getAsk(broken.id, conversation.id)).toMatchObject({ id: broken.id, requestId: null, status: "pending" })
    expect(store.getAsk(shapeless.id, conversation.id)?.requestId).toBeNull()
    expect(store.getAsk(brokenPayload.id, conversation.id)).toMatchObject({ requestId: 42, payload: null })
    expect(store.getAsk(intact.id, conversation.id)).toMatchObject({ requestId: 10, payload: { fields: [] } })
    // 整表读取（消息接口与收尾都会用到）同样不抛错，四条都还在。
    expect(store.pendingAsks(conversation.id)).toHaveLength(4)
    expect(store.asks(conversation.id)).toHaveLength(4)
  })

  it("事件 payload 解码损坏时该条事件的 payload 为 null，读取不抛错", () => {
    const store = new DigitalEmployeeStore(null, clock)
    const conversation = store.create(OWNER, "agent-a")
    const broken = store.appendEvent(conversation.id, "status", { status: "running" })
    store.db.prepare("UPDATE digital_employee_events SET payload_json=? WHERE id=?").run("{broken", broken.id)

    expect(store.events(conversation.id, 0)).toEqual([{ id: broken.id, type: "status", payload: null, createdAt: 1_000 }])
  })
})
