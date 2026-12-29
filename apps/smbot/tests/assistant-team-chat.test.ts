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
  const queue = new ChatDigests(store, auth, id => id === 1 ? doc : undefined, () => config, transport)
  onTestFinished(() => queue.close())
  const notices = () => queue.notices(1, doc.chatSince, doc.replySince)
  return { ...env, doc, queue, notices, transport }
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
