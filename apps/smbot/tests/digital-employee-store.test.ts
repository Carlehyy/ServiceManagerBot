/**
 * 数字员工会话存储：owner 隔离、消息幂等键、事件游标、ASK requestId 原样保留、
 * 待答/已回答过滤、会话列表的最近文本与已结束回复，以及数据库重开时把「运行态」收敛为中断/取消。
 * 用注入时钟拿到确定的秒级时间戳；重开用例只在系统临时目录里落一个真实库文件，测试后删除。
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DigitalEmployeeStore, type EmployeeMessage } from "../src/admin/digital-employee-store.js"

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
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

describe("DigitalEmployeeStore 会话列表的最近文本与已结束回复", () => {
  /** 开一轮并返回运行中的助手回复：这里的用例只关心开跑之后的列表，重放与忙碌分支另有用例。 */
  function start(store: DigitalEmployeeStore, conversationId: string, text: string, clientMessageId: string): EmployeeMessage {
    const turn = store.startTurn(conversationId, text, clientMessageId)
    if (turn.kind !== "started") throw new Error("用例里的会话应当可以开跑")
    return turn.replyMessage
  }

  it("preview 是最后一条非空消息折成的单行，lastReplyId 是最新的已结束回复；生成中的回复不算已结束", () => {
    const clock = fakeClock(1_000)
    const store = new DigitalEmployeeStore(null, clock.now)
    const conversation = store.create(11, "agent-a")
    const listed = () => store.list(11).find(item => item.id === conversation.id)!

    // 还没有消息：除了原有字段，不带 preview 与 lastReplyId。
    expect(listed()).toEqual({ id: conversation.id, ownerId: 11, agentId: "agent-a", title: "新会话", status: "idle", createdAt: 1_000, updatedAt: 1_000 })

    // 发送后回复还在生成、尚无正文：最近文本是用户这条消息；没有已结束的回复。
    clock.set(1_010)
    const first = start(store, conversation.id, "帮我整理\n\n本周的进展", "cmid-list-0001")
    expect(listed()).toMatchObject({ status: "running", preview: "帮我整理 本周的进展" })
    expect(listed()).not.toHaveProperty("lastReplyId")

    // 生成中有了正文：最近文本跟着变成正在生成的回复，它仍不算已结束。
    store.appendPartial(conversation.id, first.id, "好的，正在整理……")
    expect(listed()).toMatchObject({ preview: "好的，正在整理……" })
    expect(listed()).not.toHaveProperty("lastReplyId")

    // 本轮完成：最近文本是这条回复折成的单行，lastReplyId 是它的 id。
    clock.set(1_020)
    store.finishRun(conversation.id, first.id, "## 本周进展\n\n1. 完成 A\n2. 启动 B", "complete")
    expect(listed()).toMatchObject({ status: "idle", preview: "## 本周进展 1. 完成 A 2. 启动 B", lastReplyId: first.id })

    // 第二轮在生成：lastReplyId 仍是上一条已结束的回复；新回复还没有正文，最近文本是这一轮的提问。
    clock.set(1_030)
    const second = start(store, conversation.id, "继续", "cmid-list-0002")
    expect(listed()).toMatchObject({ preview: "继续", lastReplyId: first.id })

    // 只有空白的正文同样算没有内容：不会把它当成最近文本。
    store.appendPartial(conversation.id, second.id, "\n\n  \t\u3000")
    expect(listed()).toMatchObject({ preview: "继续", lastReplyId: first.id })
    store.appendPartial(conversation.id, second.id, "第二段回复的开头")
    expect(listed()).toMatchObject({ preview: "第二段回复的开头", lastReplyId: first.id })

    // 失败的回复也算已结束：id 换成它，最近文本是写给用户的失败原因。
    clock.set(1_040)
    store.finishRun(conversation.id, second.id, "助手未返回完整回复，请重新发送消息", "failed")
    expect(listed()).toMatchObject({ status: "idle", preview: "助手未返回完整回复，请重新发送消息", lastFailed: true, lastReplyId: second.id })

    // 被停止的回复同样算已结束；它没有留下正文，最近文本回到这一轮的提问。
    clock.set(1_050)
    const third = start(store, conversation.id, "再试一次", "cmid-list-0003")
    store.interrupt(conversation.id)
    expect(listed()).toMatchObject({ status: "interrupted", preview: "再试一次", lastReplyId: third.id })
    expect(store.messages(conversation.id).at(-1)).toMatchObject({ id: third.id, status: "interrupted" })
  })

  it("等待提问回答（waiting_input）的回复仍算生成中：lastReplyId 保持在上一轮的回复上，回答并完成后才换成它", () => {
    const clock = fakeClock(1_000)
    const store = new DigitalEmployeeStore(null, clock.now)
    const conversation = store.create(11, "agent-a")
    const listed = () => store.list(11)[0]!
    const first = start(store, conversation.id, "第一轮", "cmid-ask-0001")
    store.finishRun(conversation.id, first.id, "第一轮的回复", "complete")

    // 第二轮助手先提问：等待回答期间回复仍是运行中，lastReplyId 还是第一轮的回复，最近文本是这一轮的提问。
    clock.set(1_010)
    const second = start(store, conversation.id, "第二轮", "cmid-ask-0002")
    const ask = store.recordAsk(conversation.id, second.id, 7, { message: "请补充数量", fields: [] })
    expect(listed()).toMatchObject({ status: "waiting_input", preview: "第二轮", lastReplyId: first.id })

    // 回答后继续生成，同样不算已结束。
    store.answerAsk(conversation.id, ask.id, [["12"]])
    expect(listed()).toMatchObject({ status: "running", preview: "第二轮", lastReplyId: first.id })

    // 本轮完成后才纳入。
    store.finishRun(conversation.id, second.id, "已记录", "complete")
    expect(listed()).toMatchObject({ status: "idle", preview: "已记录", lastReplyId: second.id })
  })

  it("最近文本取自会话自己的消息：同一成员的多个会话各带各的，别的成员看不到", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const first = store.create(11, "agent-a")
    const second = store.create(11, "agent-a")
    const theirs = store.create(22, "agent-b")
    const firstReply = start(store, first.id, "第一个会话的问题", "cmid-own-0001")
    store.finishRun(first.id, firstReply.id, "第一个会话的回复", "complete")
    start(store, second.id, "第二个会话的问题", "cmid-own-0002")
    const theirReply = start(store, theirs.id, "别人的问题", "cmid-own-0003")
    store.finishRun(theirs.id, theirReply.id, "别人的回复", "complete")

    const mine = new Map(store.list(11).map(item => [item.id, item]))
    expect(mine.get(first.id)).toMatchObject({ ownerId: 11, agentId: "agent-a", preview: "第一个会话的回复", lastReplyId: firstReply.id })
    expect(mine.get(second.id)).toMatchObject({ ownerId: 11, agentId: "agent-a", preview: "第二个会话的问题" })
    expect(mine.get(second.id)).not.toHaveProperty("lastReplyId")
    expect(store.list(22).map(item => [item.id, item.preview, item.lastReplyId])).toEqual([[theirs.id, "别人的回复", theirReply.id]])
  })

  it("预览最多 100 个字符：去掉行首空白，多行折成一行，截断处不留行尾空白；库里的正文原样保留", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const reply = start(store, conversation.id, "长文", "cmid-long-0001")

    const content = "　　\n\n" + "第一行\n第二行\n" + "长".repeat(200)
    store.finishRun(conversation.id, reply.id, content, "complete")
    expect(store.list(11)[0]?.preview).toBe(("第一行 第二行 " + "长".repeat(200)).slice(0, 100))
    expect(store.messages(conversation.id).at(-1)?.content).toBe(content)

    // 截断正好落在空白上：折叠后只留一个空格。
    store.updateMessage(reply.id, "甲".repeat(60) + "\n\n" + "乙".repeat(60), "complete")
    expect(store.list(11)[0]?.preview).toBe("甲".repeat(60) + " " + "乙".repeat(38))

    // 截断处的空白在行尾：去掉，不以空格结尾。
    store.updateMessage(reply.id, "甲".repeat(98) + "\n\n" + "乙".repeat(60), "complete")
    expect(store.list(11)[0]?.preview).toBe("甲".repeat(98))
  })

  it("同一时刻的消息按写入先后（rowid）取最新，不按 id 的字典序", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    const conversation = store.create(11, "agent-a")
    const insert = store.db.prepare("INSERT INTO digital_employee_messages(id,conversation_id,client_message_id,role,content,status,created_at) VALUES(?,?,NULL,?,?,?,1000)")

    // id 的字典序与写入顺序相反：两条都已结束的回复里，后写入的才是最新的。
    insert.run("z-first-written", conversation.id, "assistant", "先写入的回复", "complete")
    insert.run("a-second-written", conversation.id, "assistant", "后写入的回复", "complete")
    expect(store.list(11)[0]).toMatchObject({ lastReplyId: "a-second-written", preview: "后写入的回复" })

    // 发送时会话的提问与运行中的回复同一时刻落库；提问后写入时，最近文本是这条提问。
    const asked = store.create(11, "agent-a")
    insert.run("a-reply-first", asked.id, "assistant", "同一时刻的回复", "complete")
    insert.run("z-question-last", asked.id, "user", "同一时刻后写入的提问", "complete")
    const listed = new Map(store.list(11).map(item => [item.id, item]))
    expect(listed.get(asked.id)).toMatchObject({ lastReplyId: "a-reply-first", preview: "同一时刻后写入的提问" })
  })

  it("列表由一条语句取齐：查库次数不随会话数量增加，取消息的子查询走会话消息索引且不做全量排序", () => {
    const store = new DigitalEmployeeStore(null, fakeClock().now)
    for (let index = 0; index < 12; index += 1) {
      const conversation = store.create(11, "agent-a")
      const reply = start(store, conversation.id, `问题 ${index}`, `cmid-plan-${index}`)
      store.finishRun(conversation.id, reply.id, `回复 ${index}`, "complete")
    }

    const prepare = vi.spyOn(store.db, "prepare")
    const listed = store.list(11)
    expect(listed).toHaveLength(12)
    expect(listed.every(item => item.preview?.startsWith("回复 ") && item.lastReplyId)).toBe(true)
    // 只编译执行了一条语句：没有逐个会话再查库。
    expect(prepare).toHaveBeenCalledTimes(1)

    const sql = String(prepare.mock.calls[0]![0])
    const plan = (store.db.prepare("EXPLAIN QUERY PLAN " + sql).all(11) as Array<{ detail: string }>).map(row => row.detail)
    // 最近文本、回复状态与已结束回复三个子查询都按会话走 idx_de_message_conversation_created，从最新一条往回找；
    // 没有对会话消息的整表扫描，也没有对整个会话消息的排序（同一时刻写入的几条才需要在内存里分先后）。
    const indexLookups = plan.filter(line => line.includes("idx_de_message_conversation_created"))
    expect(indexLookups).toHaveLength(5)
    for (const line of indexLookups) expect(line).toMatch(/^SEARCH m USING INDEX /)
    expect(plan.some(line => /^SCAN m\b/.test(line) || /TEMP B-TREE FOR ORDER BY/.test(line))).toBe(false)

    // 跳过空白消息所认的空白字符与 JavaScript 的 \s 是同一份：被跳过的消息折成单行后一定为空，不会漏判。
    const codePoints = sql.match(/char\(([\d,]+)\)/)![1]!.split(",").map(Number)
    const javaScriptBlanks: number[] = []
    for (let code = 0; code <= 0xffff; code += 1) if (/\s/.test(String.fromCharCode(code))) javaScriptBlanks.push(code)
    expect(codePoints).toEqual(javaScriptBlanks)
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

describe("DigitalEmployeeStore 重命名、删除与接续取数", () => {
  const started = (result: ReturnType<DigitalEmployeeStore["startTurn"]>) => {
    if (result.kind !== "started") throw new Error("用例里的开跑应当成功")
    return result
  }

  it("rename 只改标题：更新时间、状态与列表排序都不变；不是本人的会话返回 null", () => {
    const clock = fakeClock()
    const store = new DigitalEmployeeStore(null, clock.now)
    const mine = store.create(1, "agent-a", "新会话")
    clock.set(2_000)
    const later = store.create(1, "agent-a", "后建的会话")

    expect(store.rename(mine.id, 1, "季度复盘")).toMatchObject({ id: mine.id, title: "季度复盘", status: "idle", updatedAt: 1_000 })
    expect(store.get(mine.id, 1)?.title).toBe("季度复盘")
    // 重命名不算一次更新：最近更新的会话仍排在前面。
    expect(store.list(1).map(item => [item.id, item.title])).toEqual([[later.id, "后建的会话"], [mine.id, "季度复盘"]])

    expect(store.rename(mine.id, 2, "改别人的")).toBeNull()
    expect(store.rename("missing", 1, "不存在")).toBeNull()
    expect(store.get(mine.id, 1)?.title).toBe("季度复盘")
  })

  it("delete 清掉会话与它的全部消息、提问、事件；不是本人时一行都不动；删除后读不到", () => {
    const store = new DigitalEmployeeStore(null)
    const mine = store.create(1, "agent-a", "待删除")
    const theirs = store.create(2, "agent-a", "别人的会话")
    for (const conversation of [mine, theirs]) {
      const turn = started(store.startTurn(conversation.id, "你好", `cmid-${conversation.id}`))
      store.finishRun(conversation.id, turn.replyMessage.id, "回答", "complete")
      const stuck = store.addMessage(conversation.id, "assistant", "", "running")
      store.addAsk(conversation.id, stuck.id, 7, { fields: [] })
    }
    const tables = ["digital_employee_messages", "digital_employee_asks", "digital_employee_events"]
    const counts = (conversationId: string) => tables.map(table =>
      (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id=?`).get(conversationId) as { n: number }).n)
    // 每个会话：一问一答加一条运行中的回复共 3 条消息、1 个提问、4 条事件（用户消息、运行中与完成的回复、状态）。
    expect(counts(mine.id)).toEqual([3, 1, 4])
    const theirsBefore = counts(theirs.id)

    // 不是本人的会话：删不掉，子记录也都在。
    expect(store.delete(mine.id, 2)).toBe(false)
    expect(store.get(mine.id, 1)).not.toBeNull()
    expect(counts(mine.id)).toEqual([3, 1, 4])

    expect(store.delete(mine.id, 1)).toBe(true)
    expect(store.get(mine.id, 1)).toBeNull()
    expect(counts(mine.id)).toEqual([0, 0, 0])
    expect(store.messages(mine.id)).toEqual([])
    expect(store.events(mine.id, 0)).toEqual([])
    expect(store.list(1)).toEqual([])
    // 别人的会话原样保留。
    expect(store.get(theirs.id, 2)?.title).toBe("别人的会话")
    expect(counts(theirs.id)).toEqual(theirsBefore)
    // 已经删除的会话再删一次：没有记录可删。
    expect(store.delete(mine.id, 1)).toBe(false)
  })

  it("recentMessages 只取锚点之前的消息并由新到旧；同一时刻按写入先后；锚点不存在或不属于本会话时为空", () => {
    const clock = fakeClock()
    const store = new DigitalEmployeeStore(null, clock.now)
    const conversation = store.create(1, "agent-a", "会话")
    const id = conversation.id
    // 时钟不推进：两轮消息的写入时间完全相同，先后只看写入顺序。
    const first = started(store.startTurn(id, "第一问", "cmid-recent-0001"))
    store.finishRun(id, first.replyMessage.id, "第一答", "complete")
    const second = started(store.startTurn(id, "第二问", "cmid-recent-0002"))
    const other = store.create(1, "agent-b", "另一个会话")
    started(store.startTurn(other.id, "别处的消息", "cmid-recent-0003"))

    // 以第二轮的用户消息为锚：之前只有第一轮的一问一答，且不包含锚点本身与正在生成的回复。
    expect(store.recentMessages(id, second.userMessage.id, 10).map(message => [message.role, message.content, message.status]))
      .toEqual([["assistant", "第一答", "complete"], ["user", "第一问", "complete"]])
    expect(store.recentMessages(id, second.userMessage.id, 1).map(message => message.content)).toEqual(["第一答"])
    // 上限按条数计，非法的上限被夹到 1 条。
    expect(store.recentMessages(id, second.userMessage.id, 0)).toHaveLength(1)
    expect(store.recentMessages(id, "missing-message", 10)).toEqual([])
    // 别的会话里的消息不会混进来：另一个会话自己的第一条消息之前什么都没有。
    expect(store.recentMessages(other.id, "别处没有锚点", 10)).toEqual([])
    // 以第一答为锚：只剩第一问。
    expect(store.recentMessages(id, first.replyMessage.id, 10).map(message => message.content)).toEqual(["第一问"])
  })
})

it("附件路径不占用会话标题，重新打开仍保留归档和模型", () => {
  const file = tempDbFile()
  const store = new DigitalEmployeeStore(file)
  const id = store.create(1, "agent").id
  const input = "附件（工作目录相对路径）：附件/11223344-abcd-abcd-abcd-123456789012/报告.pdf\n请总结报告"
  try {
    store.startTurn(id, input, "file-check-01")
    store.preference(id, 1, "model", "demo")
    store.preference(id, 1, "archived", true)
  } finally { store.close() }
  const next = new DigitalEmployeeStore(file)
  try {
    expect(next.list(1)[0]).toMatchObject({ title: "请总结报告", archived: true, model: "demo" })
    expect(next.messages(id)[0]?.content).toBe(input)
  } finally { next.close() }
})

it("引用只定位本会话，嵌套分支重映射消息，删源保留子树", () => {
  const s = new DigitalEmployeeStore(null)
  const source = s.create(11, "worker")
  const other = s.create(22, "worker")
  const message = s.addMessage(source.id, "assistant", "内容", "complete")
  const text = "> 引用 · 助手 ⟦" + message.id + "⟧\n> 内容\n\n补充"
  const turn = s.startTurn(source.id, text, "quote-123")
  const outside = s.startTurn(other.id, text, "quote-456")
  if (turn.kind !== "started" || outside.kind !== "started") throw Error()
  expect(outside.userMessage.quoteId).toBeUndefined()
  expect(turn.userMessage.quoteId).toBe(message.id)
  expect(turn.userMessage.content).not.toContain(message.id)
  const copy = s.branch(source, turn.userMessage.id)!
  const items = s.messages(copy.id)
  expect(items[1]?.quoteId).toBe(items[0]?.id)
  expect(copy).toMatchObject({ parentId: source.id, forkId: turn.userMessage.id })
  const nested = s.branch(copy, items[1]!.id)!
  s.delete(source.id, 11)
  expect(s.get(copy.id, 11)?.parentId).toBeUndefined()
  expect(s.list(11).find(c => c.id === nested.id)?.parentId).toBe(copy.id)
  s.close()
})

it("旧库开启过模型取名也只按首问命名，后续回复和追问保留手动标题", () => {
  const file = tempDbFile()
  const old = new DigitalEmployeeStore(file)
  old.db.exec(`ALTER TABLE employee_roster ADD COLUMN smart_title INTEGER;
    ALTER TABLE digital_employee_conversations ADD COLUMN auto_title_id TEXT;
    INSERT INTO employee_roster(owner_id,agent_id,smart_title,group_name) VALUES(11,'worker',1,'日常')`)
  const existing = old.create(11, "worker", "旧标题")
  old.close()
  const s = new DigitalEmployeeStore(file)
  try {
    expect(s.roster(11, "worker")).toEqual({ group: "日常" })
    expect(s.get(existing.id, 11)?.title).toBe("旧标题")
    const { id } = s.create(11, "worker")
    const turn = s.startTurn(id, "请帮我比较本季度", "question")
    if (turn.kind !== "started") throw Error()
    expect(s.get(id, 11)?.title).toBe("比较本季度")
    expect(s.db.prepare("SELECT auto_title_id FROM digital_employee_conversations WHERE id=?").get(id)?.auto_title_id).toBeNull()
    s.rename(id, 11, "手动标题")
    s.finishRun(id, turn.replyMessage.id, "投诉有所下降", "complete")
    expect(s.startTurn(id, "继续", "follow-up").kind).toBe("started")
    expect(s.get(id, 11)?.title).toBe("手动标题")
  } finally { s.close() }
})

it("首次升级交付文件前备份旧会话库，重开时不重复备份", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const file = tempDbFile()
  const old = new DigitalEmployeeStore(file)
  const c = old.create(11, "agent", "历史会话")
  old.db.exec("DROP TABLE employee_deliveries; ALTER TABLE digital_employee_messages DROP COLUMN files_indexed")
  old.close()
  const snapshots = () => readdirSync(path.dirname(file)).filter(name => name.includes(".pre-deliveries-"))
  expect(snapshots()).toHaveLength(0)
  new DigitalEmployeeStore(file).close()
  new DigitalEmployeeStore(file).close()
  expect(snapshots()).toHaveLength(1)
  const copy = new DatabaseSync(path.join(path.dirname(file), snapshots()[0]!, "backup.db"), { readOnly: true })
  try {
    expect(copy.prepare("SELECT id FROM digital_employee_conversations").get()?.id).toBe(c.id)
    expect(copy.prepare("PRAGMA table_info(digital_employee_messages)").all().some(col => col.name === "files_indexed")).toBe(false)
    expect(copy.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok")
  } finally { copy.close() }
})

it("imports one verified desktop pair atomically across reconnect, revocation and replay", () => {
  const db = tempDbFile()
  let store = new DigitalEmployeeStore(db)
  const { id } = store.create(42, "agent")
  store.bind(id, "scope")
  const revision = store.configureSync(id, "scope", true, null)!
  const pair = { id: crypto.randomUUID(), question: "local", answer: "reply" }
  const cursor = { revision }
  expect(store.importDesktop(id, "other", cursor, pair)).toBe(false)
  expect(store.importDesktop(id, "scope", cursor, pair)).toBe(true)
  store.close()
  store = new DigitalEmployeeStore(db)
  expect(store.importDesktop(id, "scope", cursor, pair)).toBe(false)
  expect(store.importDesktop(id, "scope", { revision, ack: pair.id }, pair)).toBe(false)
  expect(store.configureSync(id, "scope", false, null)).toBeUndefined()
  expect(store.configureSync(id, "scope", false, revision)).toBeTruthy()
  expect(store.importDesktop(id, "scope", { revision, ack: pair.id }, { ...pair, id: crypto.randomUUID() })).toBe(false)
  expect(store.messages(id).every(m => m.desktop && !m.clientMessageId)).toBe(true)
  expect(store.portraitMessages(42,["agent"])).toEqual([])
  expect(store.messages(id).map(m => [m.role,m.content])).toEqual([["user","local"],["assistant","reply"]])
  expect(store.queue(id)).toEqual([])
  expect(store.pendingTurns()).toEqual([])
  store.close()
})

it("rolls back both desktop messages, their events and the ack on an interrupted import",()=>{
  const s=new DigitalEmployeeStore()
  try {
    const {id}=s.create(1,"agent")
    s.bind(id,"scope")
    const revision=s.configureSync(id,"scope",true,null)!
    const pair={id:crypto.randomUUID(),question:"first",answer:"second"}
    const before=s.latestEventId(id)
    s.db.exec("CREATE TRIGGER reject_answer BEFORE INSERT ON digital_employee_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT,'full'); END;")
    expect(()=>s.importDesktop(id,"scope",{revision},pair)).toThrow("full")
    expect(s.messages(id)).toEqual([])
    expect(s.latestEventId(id)).toBe(before)
    expect(s.collaboration(id)?.ack).toBeUndefined()
    s.db.exec("DROP TRIGGER reject_answer")
    expect(s.importDesktop(id,"scope",{revision},pair)).toBe(true)
    expect(s.messages(id)).toHaveLength(2)
  } finally {s.close()}
})

it("keeps same-turn additions before the reply on restart, and rejects stale or conflicting replay", () => {
  const file = tempDbFile()
  let store = new DigitalEmployeeStore(file)
  const { id } = store.create(42, "agent")
  store.bind(id, "scope")
  const revision = store.configureSync(id, "scope", true, null)!
  const turn = store.startTurn(id, "main", "main-request")
  if (turn.kind !== "started") throw Error()
  const replyId = turn.replyMessage.id
  const inputs = ["a", "b"].map((key) => ({ key: key.repeat(64), text: "also" }))
  const settled = { replyId, inputs }
  const apply = () => store.importCodexInputs(id, "scope", { revision }, settled)
  expect(apply()).toBe(false)
  store.finishRun(id, replyId, "answer", "complete")
  expect(store.importCodexInputs(id, "scope", { revision: crypto.randomUUID() }, settled)).toBe(false)
  expect(apply()).toBe(true)
  store.close()
  store = new DigitalEmployeeStore(file)
  expect(apply()).toBe(true)
  expect(store.importCodexInputs(id, "scope", { revision }, { replyId, inputs: inputs.slice(1) })).toBe(false)
  expect(store.messages(id).map((m) => m.content)).toEqual(["main", "also", "also", "answer"])
  expect(
    store.importDesktop(
      id,
      "scope",
      { revision },
      { id: crypto.randomUUID(), question: "next", additions: inputs, outcome: "interrupted", answer: "stopped" },
    ),
  ).toBe(true)
  expect(
    store
      .messages(id)
      .slice(-4)
      .map((m) => m.content),
  ).toEqual(["next", "also", "also", "stopped"])
  expect(store.messages(id).at(-1)?.status).toBe("interrupted")
  store.close()
})
