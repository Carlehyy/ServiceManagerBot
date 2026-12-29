import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import Fastify from "fastify"
import { expect, it, onTestFinished, vi } from "vitest"
import type { PlatformAccount } from "../src/admin/auth.js"
import { teamChatStore } from "../src/admin/team-chat.js"
import { saveMessage } from "../src/admin/team-chat-files.js"
import { Registry } from "../src/personal-assistant/registry.js"
import { chatReceipt, teamChatProvider } from "../src/personal-assistant/team-chat.js"
import { replyContext } from "../src/personal-assistant/chat-style.js"
import { failure } from "../src/personal-assistant/chat-retry.js"
import { ChatDigests } from "../src/personal-assistant/chat-digests.js"
import { documentSchema } from "../src/model-config/contract.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { runtimeDataPath } from "../src/paths.js"
import { assistantPreviewFetch, seedAssistantModel } from "./fixtures/assistant-model.js"

function setup() {
  const root = mkdtempSync(join(tmpdir(), "assistant-chat-"))
  const server = Fastify()
  const store = teamChatStore(server, join(root, "chat.db"))
  onTestFinished(async () => {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const people = ["本人", "王明", "周舟", "李明", "李明", "停用", "管理"].map((name, i): PlatformAccount => ({
    id: i + 1, username: "user" + (i + 1), name, enabled: i !== 5, role: i === 6 ? "admin" : "user",
    mustChangePassword: false, email: null,
  }))
  const auth = { listPlatformAccounts: () => people, pluginIdentity: (id: number) => ({ owner: "owner" + id, id, credentialsVersion: 1 }) }
  const registry = (text?: string) => new Registry([teamChatProvider(auth, store, 1, text)!], () => {}, new AbortController().signal)
  const send = (sender: number, peer: number, text: string) => saveMessage(store(), sender, peer, Date.now(), { clientId: randomUUID(), text })
  return { root, people, store, auth, registry, send }
}

it("点名多人时先确认每人身份，账号变动整批取消，成功或重放每人均只有一封", async () => {
  const { registry, store, people } = setup()
  const request = registry("告诉王明、周舟，三点评审")
  await request.invoke("prepare_team_message", { recipients: ["王明", "周舟"], text: "三点评审" })
  const plan = request.plan()!
  expect(plan.steps[0]?.preview).toContain("王明（user2）、周舟（user3）")
  const rows = () => store().prepare("SELECT sender,recipient,text,unread FROM messages ORDER BY id").all()
  expect(rows()).toHaveLength(0)
  people[2]!.enabled = false
  await expect(registry().commit(plan)).rejects.toThrow("未找到")
  people[2]!.enabled = true
  people[2]!.id = 8
  await expect(registry().commit(plan)).rejects.toThrow("已变化")
  expect(rows()).toHaveLength(0)
  people[2]!.id = 3
  await registry().commit(plan)
  await registry().commit(plan)
  expect(chatReceipt(store(), 1, plan)).toBe(true)
  expect(chatReceipt(store(), 2, plan)).toBe(false)
  expect(rows()).toEqual([2, 3].map(recipient => ({ sender: 1, recipient, text: "三点评审", unread: 1 })))
  expect(store().prepare("SELECT * FROM recent").all()).toHaveLength(4)
})

it("不能选择自己、管理员、停用账号、同名成员或未点名的人，事务中途出错不提交", async () => {
  const { registry, store } = setup()
  for (const name of ["本人", "停用", "管理", "李明", "不存在"]) {
    const r = registry("私聊" + name)
    await expect(r.invoke("prepare_team_message", { recipients: [name], text: "一" })).rejects.toThrow(name === "李明" ? /@user4、@user5/ : /未找到/)
    expect(r.plan()).toBeUndefined()
  }
  const r = registry("告诉王明、周舟，开会")
  for (const recipients of [["user4"], ["王明", "王明"], []])
    await expect(r.invoke("prepare_team_message", { recipients, text: "一" })).rejects.toThrow()
  await r.invoke("prepare_team_message", { recipients: ["王明", "周舟"], text: "一" })
  store().exec("CREATE TRIGGER fail BEFORE INSERT ON messages WHEN new.recipient=3 BEGIN SELECT RAISE(ABORT, 'failed'); END")
  await expect(registry().commit(r.plan()!)).rejects.toThrow()
  expect(store().prepare("SELECT * FROM messages").all()).toEqual([])
  expect(store().prepare("SELECT * FROM recent").all()).toEqual([])
})

it("历史查询只读当前成员与点名同事的会话，可检索和翻页，保留未读", async () => {
  const { registry, send, store } = setup()
  send(2, 3, "其他人的评审")
  send(3, 1, "别的评审")
  send(2, 1, "第一条评审")
  for (let i = 0; i < 20; i++) send(1, 2, "无关")
  const r = registry("查看我和王明的聊天记录")
  const page = JSON.parse(await r.invoke("read_team_chat", { peer: "王明" }))
  expect(page.messages).toHaveLength(20)
  const previous = JSON.parse(await r.invoke("read_team_chat", { peer: "王明", before: page.nextBefore }))
  expect(previous.messages).toMatchObject([{ text: "第一条评审", unread: true }])
  expect(JSON.parse(await r.invoke("read_team_chat", { peer: "王明", keyword: "评审" }))).toEqual(previous)
  await expect(r.invoke("read_team_chat", { peer: "周舟" })).rejects.toThrow()
  expect(store().prepare("SELECT * FROM messages WHERE recipient=1 AND unread=1").all()).toHaveLength(2)
})

it("开启后离线概括新私聊，模型拿不到旧记录、其他人的消息或工具，已读清理，失败不重复调用", async () => {
  const { root, auth, send, store } = setup()
  seedAssistantModel(root, 1)
  const config = documentSchema.parse(new ModelStorage(runtimeDataPath(root, "modelConfig", "isolated")).read(1))
  const transport = vi.fn(assistantPreviewFetch)
  const doc = { version: 2 as const, owner: "owner1", modelRevision: config.revision,
    model: config.providers[0]!.id + "/0", chatSince: send(2, 1, "旧消息").id }
  const start = () => new ChatDigests(store, auth, id => id === 1 ? doc : undefined, () => config, transport)
  const queue = start()
  onTestFinished(() => queue.close())
  send(1, 2, "本人发出")
  send(3, 2, "无关消息")
  send(2, 1, "评审改到三点")
  const last = send(2, 1, "请确认").id
  queue.tick()
  const read = () => queue.notices(1, doc.chatSince)
  await vi.waitFor(() => expect(read()).toMatchObject([{ username: "user2", count: 2, summary: "同事提到评审改到三点、请确认" }]), { timeout: 10000 })
  const body = String(transport.mock.calls[0]![1]!.body)
  expect(body).not.toMatch(/旧消息|本人发出|无关消息/)
  expect(JSON.parse(body).tools ?? []).toEqual([])
  expect(store().prepare("SELECT unread FROM messages WHERE id=?").get(last)?.unread).toBe(1)
  queue.close()
  const again = start()
  onTestFinished(() => again.close())
  again.tick()
  expect(transport).toHaveBeenCalledTimes(1)
  store().prepare("UPDATE messages SET unread=0 WHERE id=?").run(last)
  expect(read()).toHaveLength(1)
  store().prepare("UPDATE messages SET unread=0 WHERE recipient=1 AND sender=2").run()
  expect(read()).toEqual([])
  transport.mockRejectedValueOnce(Error("offline"))
  send(3, 1, "模型故障")
  again.tick()
  await vi.waitFor(() => expect(read()).toMatchObject([{ username: "user3", summary: "" }]), { timeout: 10000 })
  again.tick()
  expect(transport).toHaveBeenCalledTimes(2)
}, 25000)

function drafts() {
  const env = setup()
  const { root, store, auth } = env
  seedAssistantModel(root, 1)
  const config = documentSchema.parse(new ModelStorage(runtimeDataPath(root, "modelConfig", "isolated")).read(1))
  const transport = vi.fn(assistantPreviewFetch)
  const doc = { version: 2 as const, owner: "owner1", modelRevision: config.revision,
    model: config.providers[0]!.id + "/0", chatSince: 0, replySince: 0 as number | undefined }
  let now = 1000
  const restart = () => {
    const service = new ChatDigests(store, auth, id => id === 1 ? doc : undefined, () => config, transport, () => now)
    onTestFinished(() => service.close())
    return service
  }
  const queue = restart()
  const advance = (ms: number) => { now += ms }
  const notices = () => queue.notices(1, doc.chatSince, doc.replySince)
  return { ...env, doc, queue, notices, transport, restart, advance, config }
}

it("拟回复只读与发件人最近的双向文字，已读后仍能编辑并确认一次，自动引用原文", async () => {
  const { doc, store, queue, send, notices, transport, people } = drafts()
  send(1, 2, "超过20条的秘密")
  for (let i = 0; i < 18; i++) send(1, 2, "早先的话" + i)
  send(2, 1, "之前定在银杏厅")
  send(1, 2, "我带打印稿")
  send(1, 3, "另一会话")
  send(2, 3, "别人的私聊")
  doc.chatSince = doc.replySince = queue.watermark()
  const last = send(2, 1, "你之前说带什么？").id
  queue.tick()
  await vi.waitFor(() => expect(notices()[0]).toMatchObject({ draft: "关于之前说的“我带打印稿”，我再核对一下。", last }), { timeout: 10000 })
  const body = JSON.parse(String(transport.mock.calls[0]![1]!.body))
  expect(body.tools ?? []).toEqual([])
  const input = body.messages.find((m: { role: string }) => m.role === "user").content
  expect(input).toContain("之前定在银杏厅")
  expect(input).not.toMatch(/另一会话|别人的私聊|超过20条的秘密/)
  const replies = () => store().prepare("SELECT text,reply FROM messages m JOIN message_links ON id=message WHERE m.sender=1 AND recipient=2").all()
  expect(replies()).toEqual([])
  store().prepare("UPDATE messages SET unread=0 WHERE id=?").run(last)
  expect(notices()[0]).toMatchObject({ count: 0, original: "你之前说带什么？" })
  const confirm = () => queue.decide(1, last, "user2", "王明", "我带打印稿。")
  people[1]!.enabled = false
  expect(confirm()).toBe(false)
  people[1]!.enabled = true
  expect(queue.decide(1, last, "user2", "其他人", "错误")).toBe(false)
  expect(confirm()).toBe(true)
  expect(confirm()).toBe(true)
  expect(replies()).toEqual([{ text: "我带打印稿。", reply: last }])
  expect(notices()).toEqual([])
}, 15000)

it("追发、自己先回复、关闭拟回复或丢弃草稿都不能再确认旧稿", async () => {
  const { store, queue, doc, send, notices } = drafts()
  for (const action of ["incoming", "outgoing", "disable", "dismiss"]) {
    const last = send(2, 1, action).id
    queue.tick()
    await vi.waitFor(() => expect(notices()[0]?.draft).toBeTruthy(), { timeout: 10000 })
    if (action === "incoming") send(2, 1, "等等")
    if (action === "outgoing") send(1, 2, "已经回复")
    if (action === "disable") doc.replySince = undefined
    if (action === "dismiss") expect(queue.decide(1, last, "user2", "王明")).toBe(true)
    expect(queue.decide(1, last, "user2", "王明", "旧稿")).toBe(false)
    expect(notices().some(n => n.draft)).toBe(false)
    doc.replySince = queue.watermark()
  }
  expect(store().prepare("SELECT text FROM messages WHERE sender=1").all()).toEqual([{ text: "已经回复" }])
}, 45000)

it("模型返回时会话已变化，或输出格式异常，均不暴露可发送的旧草稿", async () => {
  const { queue, send, notices, transport } = drafts()
  transport.mockImplementationOnce(async (...args) => {
    send(2, 1, "计划取消")
    return assistantPreviewFetch(...args)
  })
  send(2, 1, "请确认原计划")
  queue.tick()
  await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 10000 })
  expect(notices()[0]?.draft).toBeUndefined()
  transport.mockImplementationOnce(async (...args) => {
    const response = await assistantPreviewFetch(...args)
    return new Response((await response.text()).replaceAll("draft", "bad"))
  })
  queue.tick()
  await vi.waitFor(() => expect(notices()).toHaveLength(2), { timeout: 10000 })
  expect(notices().some(n => n.draft)).toBe(false)
}, 25000)

it("拟稿时看过原消息不再提醒未读，仍保留草稿；中途关闭会丢弃在途结果", async () => {
  const { queue, doc, send, store, notices, transport } = drafts()
  const first = send(2, 1, "我等你回复").id
  transport.mockImplementationOnce(async (...args) => {
    store().prepare("UPDATE messages SET unread=0 WHERE id=?").run(first)
    return assistantPreviewFetch(...args)
  })
  queue.tick()
  await vi.waitFor(() => expect(notices()[0]).toMatchObject({ count: 0, draft: "收到，我先看一下。" }), { timeout: 10000 })
  send(2, 1, "还有个问题")
  transport.mockImplementationOnce(async (...args) => {
    doc.replySince = undefined
    return assistantPreviewFetch(...args)
  })
  queue.tick()
  await vi.waitFor(() => expect(doc.replySince).toBeUndefined(), { timeout: 10000 })
  await vi.waitFor(() => {
    queue.tick()
    expect(notices()[0]).toMatchObject({ count: 1, summary: "同事提到还有个问题" })
  }, { timeout: 10000 })
  expect(store().prepare("SELECT * FROM chat_replies").all()).toHaveLength(0)
}, 35000)

it("按收件人区分语气，不模仿来信、链接和批量通知，发相同问题得到不同草稿", async () => {
  const { queue, send, doc, transport, notices, registry } = drafts()
  for (const topic of ["方案", "资料", "时间"]) {
    send(1, 2, "好嘞，" + topic + "我来看看哈～😊")
    send(1, 3, "周工，麻烦您核对" + topic + "。")
    send(2, 1, "烦请确认。")
    send(1, 2, "劳烦，见 https://example.invalid")
  }
  const r = registry("告诉王明和周舟，提醒")
  await r.invoke("prepare_team_message", { recipients: ["王明", "周舟"], text: "统一通知，提醒" })
  await registry().commit(r.plan()!)
  doc.chatSince = doc.replySince = queue.watermark()
  send(2, 1, "帮忙看看？")
  send(3, 1, "帮忙看看？")
  queue.tick()
  await vi.waitFor(() => expect(notices()).toMatchObject([
    { username: "user3", draft: "周工，我先看一下。" }, { username: "user2", draft: "好嘞，我先看一下😊" },
  ]), { timeout: 10000 })
  expect(transport).toHaveBeenCalledTimes(2)
  const input = transport.mock.calls.map(([, init]) => {
    const request = JSON.parse(String(init!.body))
    const raw = request.messages.find((m: { role: string }) => m.role === "user").content
    return JSON.parse(raw.slice(raw.indexOf("\n") + 1))
  })
  const informal = input.find(i => i.style.openings[0] === "好嘞")
  expect(informal.style).toMatchObject({ sampleCount: 3, expressions: ["好嘞"], particles: ["哈"],
    punctuation: ["～"], emoji: ["😊"] })
  expect(JSON.stringify(informal)).not.toContain("周工")
  expect(informal.history.filter((m: { sample?: string }) => m.sample)).toHaveLength(3)
  expect(input.find(i => i.style.openings[0] === "周工").style).toMatchObject({
    sampleCount: 3, expressions: ["麻烦您"], punctuation: ["。"], emoji: [],
  })
}, 15000)

it("长期习惯只传统计，不扩大原文窗口；样本少不把单句当偏好", () => {
  const { store, send } = setup()
  const profile = () => replyContext(store(), 1, 2, [1001])
  send(1, 2, "好呀好呀好呀")
  send(1, 2, "哈哈，单次用词")
  expect(profile().style).toBeUndefined()
  for (let i = 0; i < 65; i++) send(1, 2, "独特旧称，辛苦啦～")
  for (let i = 0; i < 22; i++) send(2, 1, "确认收到此条")
  const ctx = profile()
  expect(ctx.history).toHaveLength(20)
  expect(ctx.style).toMatchObject({ sampleCount: 60, expressions: ["辛苦啦"], openings: [], punctuation: ["～"] })
  expect(JSON.stringify(ctx)).not.toContain("独特旧称")
  for (let i = 0; i < 22; i++) send(1, 2, "好的，今天确认。")
  expect(profile().style?.expressions[0]).toBe("好的")
})

it("只把发出的改稿作为新样本，取消、原样发送、改稿重试都不会重复学习", async () => {
  const { queue, send, store, notices } = drafts()
  for (const action of ["dismiss", "unchanged", "edit"]) {
    const last = send(2, 1, action).id
    queue.tick()
    await vi.waitFor(() => expect(notices()[0]?.draft).toBeTruthy(), { timeout: 10000 })
    const text = action === "dismiss" ? undefined : action === "edit" ? "好滴，等我一下哈" : notices()[0]!.draft
    expect(queue.decide(1, last, "user2", "王明", text)).toBe(true)
    if (text) {
      expect(queue.decide(1, last, "user2", "王明", text)).toBe(true)
      expect(queue.decide(1, last, "user2", "王明", text + "！")).toBe(false)
    }
  }
  const { history } = replyContext(store(), 1, 2, [1001])
  expect(history.filter(m => m.from === "我")).toHaveLength(2)
  expect(history.filter(m => m.sample)).toEqual([expect.objectContaining({ text: "好滴，等我一下哈", sample: "本人改稿" })])
}, 35000)

it("拟稿超时或 JSON 无法解析时允许重试", () => {
  expect(failure(Error("aborted"), true)).toEqual({ reason: "timeout", retryable: true })
  expect(failure(new SyntaxError(), false)).toEqual({ reason: "json", retryable: true })
})

it("拟稿限流后无需新消息或网页，按退避时间自动重试并原地更新；重启不丢失进度", async () => {
  const { send, transport, queue, advance, restart, notices, store } = drafts()
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
  send(2, 1, "明天几点？")
  queue.tick()
  await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 10000 })
  expect(notices()[0]?.summary).toContain("将自动重试")
  queue.close()
  const next = restart()
  advance(5999)
  next.tick()
  await new Promise(resolve => setImmediate(resolve))
  expect(transport).toHaveBeenCalledTimes(1)
  advance(1)
  next.tick()
  await vi.waitFor(() => expect(notices()[0]?.draft).toBeTruthy(), { timeout: 10000 })
  expect(notices()).toMatchObject([{ summary: "同事提到明天几点？", count: 1 }])
  advance(100000)
  next.tick()
  expect(transport).toHaveBeenCalledTimes(2)
  expect(store().prepare("SELECT sender,unread FROM messages").all()).toEqual([{ sender: 2, unread: 1 }])
}, 18000)

it("草稿格式错误保留摘要，退避时已读的批次继续拟稿且不重复传入历史", async () => {
  const { send, transport, queue, advance, notices, store } = drafts()
  send(2, 1, "拟稿重试演练")
  send(2, 1, "后续问题")
  queue.tick()
  await vi.waitFor(() => expect(notices()[0]?.summary).toMatch(/正在演练私聊拟稿重试.*自动重试.*没有返回回复正文/), { timeout: 10000 })
  expect(notices()[0]?.draft).toBeUndefined()
  store().prepare("UPDATE messages SET unread=0").run()
  expect(notices()).toEqual([])
  advance(6000)
  queue.tick()
  await vi.waitFor(() => expect(notices()[0]).toMatchObject({ count: 0, draft: "收到，我先看一下。" }), { timeout: 10000 })
  const body = String(transport.mock.calls[1]![1]!.body)
  expect(body.match(/拟稿重试演练/g)).toHaveLength(1)
  expect(store().prepare("SELECT * FROM messages WHERE unread=1 OR sender=1").all()).toEqual([])
}, 25000)

it("连续失败最多尝试三次，第二次退避十八秒，重启也不重复，错误正文不进入状态", async () => {
  const { send, transport, queue, advance, restart, notices, store } = drafts()
  transport.mockImplementation(async () => new Response("上游错误详情", { status: 503 }))
  send(2, 1, "不应进入重试表的原文")
  const state = () => store().prepare("SELECT * FROM chat_reply_attempts").get()
  for (const [attempts, delay] of [[1, 0], [2, 6000], [3, 18000]] as const) {
    if (delay) {
      advance(delay - 1)
      queue.tick()
      await new Promise(resolve => setImmediate(resolve))
      expect(transport).toHaveBeenCalledTimes(attempts - 1)
      advance(1)
    }
    queue.tick()
    queue.tick()
    await vi.waitFor(() => expect(state()?.attempts).toBe(attempts), { timeout: 10000 })
  }
  expect(state()?.due).toBeNull()
  expect(notices()[0]?.replyError).toContain("已重试两次")
  expect(JSON.stringify([state(), notices()])).not.toMatch(/上游错误详情|不应进入重试表的原文/)
  queue.close()
  advance(100000)
  restart().tick()
  expect(transport).toHaveBeenCalledTimes(3)
  expect(store().prepare("SELECT * FROM messages WHERE sender=1").all()).toEqual([])
  store().prepare("UPDATE messages SET unread=0").run()
  const last = notices()[0]!.last
  expect(notices()[0]).toMatchObject({ count: 0, retryGeneration: 0 })
  expect(queue.retry(1, last, "user2", "王明", 0, true)).toBe(true)
  expect(state()).toBeUndefined()
  expect(notices()).toEqual([])
}, 35000)

it("认证问题提示检查配置，不重复调用", async () => {
  const { send, transport, queue, advance, notices } = drafts()
  transport.mockResolvedValueOnce(new Response(null, { status: 401 }))
  send(2, 1, "请处理")
  queue.tick()
  await vi.waitFor(() => expect(notices()[0]?.replyError).toContain("模型认证失败"), { timeout: 10000 })
  advance(100000)
  queue.tick()
  await new Promise(resolve => setImmediate(resolve))
  expect(transport).toHaveBeenCalledTimes(1)
  expect(notices()[0]?.draft).toBeUndefined()
}, 15000)

it.each(["自己已答", "新来信", "关闭拟稿", "对方停用", "换模型"])("%s后停止旧批次重试", async action => {
  const { queue, doc, send, advance, people, transport, store, notices } = drafts()
  transport.mockRejectedValueOnce(Error("offline"))
  send(2, 1, "待处理")
  queue.tick()
  await vi.waitFor(() => expect(notices()[0]?.summary).toContain("自动重试"), { timeout: 10000 })
  if (action === "自己已答") send(1, 2, "已答")
  if (action === "新来信") send(2, 1, "改约明天")
  if (action === "关闭拟稿") doc.replySince = undefined
  if (action === "对方停用") people[1]!.enabled = false
  if (action === "换模型") doc.modelRevision++
  advance(6000)
  queue.tick()
  expect(store().prepare("SELECT * FROM chat_reply_attempts").all()).toEqual([])
  if (action === "新来信") {
    await vi.waitFor(() => expect(notices()[0]?.draft).toBeTruthy(), { timeout: 10000 })
    expect(notices()[0]?.original).toBe("改约明天")
    expect(transport).toHaveBeenCalledTimes(2)
  } else {
    expect(transport).toHaveBeenCalledTimes(1)
    expect(notices().some(n => n.draft)).toBe(false)
  }
}, 25000)

it("重试耗尽后已读仍能查看服务状态码，手动拟稿去重，失败后可再次点击，成功不发送", async () => {
  const { send, transport, queue, advance, restart, notices, store, people, doc } = drafts()
  const last = send(2, 1, "会议调整").id
  for (const [attempt, delay] of [[1, 0], [2, 6000], [3, 18000]] as const) {
    advance(delay)
    transport.mockResolvedValueOnce(new Response("不可展示的内部信息", { status: 503 }))
    queue.tick()
    await vi.waitFor(() => expect(store().prepare("SELECT attempts FROM chat_reply_attempts").get()?.attempts)
      .toBe(attempt), { timeout: 10000 })
    if (attempt < 3) expect(queue.retry(1, last, "user2", "王明", 0)).toBe(false)
  }
  const retry = (generation = 0) => queue.retry(1, last, "user2", "王明", generation)
  expect(notices()[0]?.replyError).toContain("HTTP 503")
  expect(JSON.stringify(notices())).not.toContain("不可展示")
  store().prepare("UPDATE messages SET unread=0").run()
  expect(notices()[0]).toMatchObject({ count: 0, retryGeneration: 0 })
  expect(queue.retry(2, last, "user2", "王明", 0)).toBe(false)
  expect(queue.retry(1, last, "user3", "周舟", 0)).toBe(false)
  people[1]!.enabled = false
  expect(retry()).toBe(false)
  people[1]!.enabled = true
  doc.replySince = last
  expect(retry()).toBe(false)
  doc.replySince = 0
  expect(retry()).toBe(true)
  expect(retry()).toBe(false)
  expect(notices()[0]?.redrafting).toBe(true)
  queue.close()
  const service = restart()
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
  service.tick()
  await vi.waitFor(() => expect(notices()[0]).toMatchObject({ retryGeneration: 1, replyError: expect.stringContaining("HTTP 429") }), { timeout: 10000 })
  expect(service.retry(1, last, "user2", "王明", 0)).toBe(false)
  expect(service.retry(1, last, "user2", "王明", 1)).toBe(true)
  service.tick()
  await vi.waitFor(() => expect(notices()[0]?.draft).toBeTruthy(), { timeout: 10000 })
  expect(notices()[0]?.retryGeneration).toBeUndefined()
  expect(service.retry(1, last, "user2", "王明", 1)).toBe(false)
  expect(transport).toHaveBeenCalledTimes(5)
  expect(store().prepare("SELECT sender,unread FROM messages").all()).toEqual([{ sender: 2, unread: 0 }])
}, 55000)
