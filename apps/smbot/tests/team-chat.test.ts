import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import { afterEach, expect, it } from "vitest"
import type { PlatformAccount } from "../src/admin/auth.js"
import { chatRoot, messageLimit } from "../src/admin/team-chat-contract.js"
import { registerProjectRoutes } from "../src/admin/projects.js"
import { registerTeamChatRoutes } from "../src/admin/team-chat.js"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "team-chat-"))
  const file = join(dir, "chat.db")
  let now = 500_000
  const people = ["小甲", "小乙", "小丙", "小乙停用", "小乙管理员"].map((name, i): PlatformAccount => ({
    id: i + 1, username: "user" + (i + 1), role: i === 4 ? "admin" : "user", name,
    enabled: i !== 3, email: "private@example.test", mustChangePassword: false,
  }))
  function start() {
    const app = Fastify()
    app.addHook("onRequest", async req => {
      const a = people[Number(req.headers.member) - 1]
      req.authUser = a ? { ...a, displayName: a.name! } : null
    })
    const auth = { listPlatformAccounts: () => people }
    const access = registerProjectRoutes(app, auth, join(dir, "projects.db"))
    registerTeamChatRoutes(app, auth, file, () => now, access)
    return app
  }
  let app = start()
  cleanup.push(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (id: number, action: string, data: object, origin?: string) => app.inject({
    method: "POST", url: chatRoot + "/" + action,
    headers: { member: String(id), ...(origin && { origin }) }, payload: { viewer: "user" + id, ...data },
  })
  const inbox = async (id: number, details = true) => (await post(id, "inbox", { details })).json()
  const send = (id: number, target: number, text: string, clientId = randomUUID()) =>
    post(id, "send", { peer: "user" + target, text, clientId })
  const history = async (id: number, target: number, page = {}) =>
    (await post(id, "messages", { peer: "user" + target, ...page })).json()
  const fetchFile = (id: number, fileId: string, origin?: string) => app.inject({
    method: "GET", url: chatRoot + "/files/" + fileId, headers: { member: String(id), ...(origin && { origin }) },
  })
  const project = (id: number, method: "POST" | "GET" | "DELETE", path: string, payload?: object) => app.inject({
    method, url: "/api/admin/projects" + path, headers: { member: String(id) }, ...(payload && { payload }),
  })
  return { file, people, post, inbox, send, history, fetchFile, project, tick: (ms: number) => { now += ms },
    restart: async () => { await app.close(); app = start() } }
}

it("初始列表为空，非空姓名和工号搜索排除自己、管理员、停用账号，只打开不会建会话", async () => {
  const { post, inbox, history } = setup()
  expect((await post(1, "search", { q: " " })).statusCode).toBe(400)
  for (const q of ["乙", "USER2"]) {
    const result = await post(1, "search", { q })
    expect(result.headers["cache-control"]).toBe("no-store")
    expect(result.json()).toEqual({ members: [{ username: "user2", name: "小乙", online: false }], more: false })
  }
  expect((await post(1, "search", { q: "甲" })).json().members).toEqual([])
  expect(await history(1, 2)).toEqual({ messages: [], more: false })
  expect(await inbox(1)).toEqual({ recent: [], unread: 0 })
  expect(await inbox(2)).toEqual({ recent: [], unread: 0 })
})

it("仅当前登录的普通成员本人可读写，拒绝跨站、旧标签页、首次改密和无效收件人", async () => {
  const { post, people, send, inbox } = setup()
  for (const id of [0, 4, 5]) {
    expect((await post(id, "inbox", { details: true })).statusCode).toBe(403)
    expect((await send(id, 1, "拒绝")).statusCode).toBe(403)
  }
  for (const id of [1, 4, 5, 6]) expect((await send(1, id, "拒绝")).statusCode).toBe(404)
  expect((await post(1, "inbox", { viewer: "user2", details: true })).statusCode).toBe(403)
  expect((await post(1, "search", { q: "乙" }, "https://elsewhere.example")).statusCode).toBe(403)
  for (const text of [" ", "a\u0000b", "x".repeat(messageLimit + 1)]) {
    expect((await send(1, 2, text)).statusCode).toBe(400)
  }
  people[0]!.mustChangePassword = true
  expect((await send(1, 2, "拒绝")).statusCode).toBe(403)
  expect((await inbox(2)).recent).toEqual([])
})

it("离线消息重启后可见，双方各有一个会话，第三人无法读取、伪造发件人或确认别人的消息", async () => {
  const { post, inbox, send, history, restart, people } = setup()
  const key = randomUUID()
  const [a, b] = await Promise.all([send(1, 2, "交接", key), send(1, 2, "交接", key)])
  expect(a.statusCode).toBe(200)
  expect(a.json()).toEqual(b.json())
  expect((await send(1, 3, "交接", key)).statusCode).toBe(409)
  expect((await send(1, 2, "篡改", key)).statusCode).toBe(409)
  await restart()
  expect(await inbox(2, false)).toEqual({ unread: 1 })
  expect((await inbox(2)).recent).toMatchObject([{ username: "user1", preview: "交接", unread: 1 }])
  expect((await inbox(1)).recent).toMatchObject([{ username: "user2", preview: "交接", unread: 0 }])
  expect((await history(3, 1)).messages).toEqual([])
  expect((await history(3, 2)).messages).toEqual([])
  expect((await post(3, "send", { sender: 1, peer: "user2", text: "伪造", clientId: randomUUID() })).statusCode).toBe(400)
  await post(3, "read", { peer: "user1", through: a.json().id })
  expect((await inbox(2)).unread).toBe(1)
  await send(2, 1, "收到")
  expect((await history(1, 2)).messages).toMatchObject([{ mine: true, text: "交接" }, { mine: false, text: "收到" }])
  expect((await history(2, 1)).messages).toMatchObject([{ mine: false }, { mine: true }])
  people[1]!.enabled = false
  expect(await inbox(1)).toEqual({ recent: [], unread: 0 })
  expect((await post(1, "messages", { peer: "user2" })).statusCode).toBe(404)
})

it("按最新消息排序，已读截止点必须属于本对话，重复确认不吞掉并发新消息", async () => {
  const { inbox, send, post } = setup()
  const through = (await send(1, 2, "一")).json().id
  await send(1, 2, "二")
  const third = (await send(3, 2, "三")).json().id
  await post(2, "read", { peer: "user1", through: third })
  expect((await inbox(2)).unread).toBe(3)
  for (let i = 0; i < 2; i++) await post(2, "read", { peer: "user1", through })
  expect(await inbox(2)).toMatchObject({ unread: 2, recent: [
    { username: "user3", unread: 1 }, { username: "user1", unread: 1 },
  ] })
})

it("网页心跳跨页面有效，断开满一分钟离线，历史可向前翻页和断线补齐", async () => {
  const { inbox, send, history, tick } = setup()
  const first = (await send(1, 2, "首条")).json().id
  await inbox(1, false)
  tick(59_999)
  expect((await inbox(2)).recent[0].online).toBe(true)
  tick(1)
  expect((await inbox(2)).recent[0].online).toBe(false)
  for (let i = 1; i <= 51; i++) await send(1, 2, "消息" + i)
  const latest = await history(2, 1)
  expect(latest.more).toBe(true)
  expect(latest.messages.at(-1).text).toBe("消息51")
  expect((await history(2, 1, { before: latest.messages[0].id })).messages)
    .toMatchObject([{ text: "首条" }, { text: "消息1" }])
  const missed = await history(2, 1, { after: first })
  expect(missed.more).toBe(true)
  expect((await history(2, 1, { after: missed.messages.at(-1).id })).messages).toMatchObject([{ text: "消息51" }])
})

it("库损坏时拒绝读写且不泄露文件名", async () => {
  const { file, send } = setup()
  writeFileSync(file, "not sqlite")
  const result = await send(1, 2, "你好")
  expect(result.statusCode).toBe(503)
  expect(result.body).not.toContain(file)
})

it("私聊附件可单独发或带文字，重启保留原件与顺序，重试比对内容，只有双方可读", async () => {
  const { post, history, restart, fetchFile, inbox, people, send } = setup()
  const image = { name: "截图.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=" }
  const file = { name: "说明.png", data: Buffer.from("纯文本").toString("base64") }
  const body = { peer: "user2", clientId: randomUUID(), files: [image, file], text: "" }
  await send(1, 2, "普通消息")
  const first = await post(1, "send", body)
  expect(first.statusCode).toBe(200)
  await restart()
  expect((await post(1, "send", body)).json()).toEqual(first.json())
  for (const files of [[file, image], [image], [image, { ...file, data: "eHl6" }]]) {
    expect((await post(1, "send", { ...body, files })).statusCode).toBe(409)
  }
  expect((await inbox(2)).recent[0]).toMatchObject({ unread: 2, preview: "[图片]" })
  const { messages } = await history(2, 1)
  expect(messages).toHaveLength(2)
  expect(messages[0].files).toBeUndefined()
  const [photo, note] = messages[1].files
  expect(photo).toMatchObject({ image: true, name: image.name })
  expect(note).toMatchObject({ image: false, name: file.name, bytes: 9 })
  expect(JSON.stringify(messages)).not.toContain(image.data)
  for (const id of [1, 2]) {
    const view = await fetchFile(id, photo.id)
    expect(view.headers["content-type"]).toBe("image/png")
    expect(view.headers["cache-control"]).toBe("no-store")
    expect(view.rawPayload.toString("base64")).toBe(image.data)
    const download = await fetchFile(id, note.id)
    expect(download.headers["content-disposition"]).toContain("attachment; filename*=UTF-8''" + encodeURIComponent(file.name))
    expect(download.headers["x-content-type-options"]).toBe("nosniff")
    expect(download.body).toBe("纯文本")
    expect((await fetchFile(id, photo.id + "?download=1")).headers["content-disposition"]).toContain("attachment")
  }
  expect((await fetchFile(3, photo.id)).statusCode).toBe(404)
  for (const id of [0, 4, 5]) expect((await fetchFile(id, note.id)).statusCode).toBe(403)
  expect((await fetchFile(2, photo.id, "https://other.example")).statusCode).toBe(403)
  await post(2, "send", { ...body, clientId: randomUUID(), peer: "user1", files: [file] })
  expect((await inbox(1)).recent[0].preview).toBe("[文件] 说明.png")
  await post(2, "send", { ...body, clientId: randomUUID(), peer: "user1", files: [image], text: "见图" })
  expect((await history(1, 2)).messages.at(-1)).toMatchObject({ text: "见图", files: [{ image: true }] })
  people[1]!.enabled = false
  expect((await fetchFile(1, note.id)).statusCode).toBe(404)
})

it("拒绝路径、空文件、非法编码、数量超限和合计超限，失败不产生会话", async () => {
  const { post, inbox } = setup()
  const file = { name: "计划.txt", data: "eHl6" }
  for (const files of [
    [{ ...file, name: "../资料" }], [{ ...file, name: "a\\b" }], [{ ...file, data: "" }],
    [file, { ...file, data: "xyz" }], Array(10).fill(file),
    [file, { ...file, data: Buffer.alloc(8 * 1024 * 1024).toString("base64") }],
  ]) {
    expect((await post(1, "send", { peer: "user2", clientId: randomUUID(), text: "也不发送", files })).statusCode).toBe(400)
  }
  expect(await inbox(2)).toEqual({ recent: [], unread: 0 })
})

it("55 条未读从第一条定位，只确认本人看到的消息，不能误清另一会话或较早未加载的消息", async () => {
  const { send, inbox, history, post } = setup()
  const foreign = (await send(3, 2, "其他会话")).json().id
  const ids = []
  for (let n = 1; n <= 55; n++) ids.push((await send(1, 2, "未读" + n)).json().id)
  expect((await inbox(2)).recent[0]).toMatchObject({ unread: 55, firstUnread: ids[0] })
  const page = await history(2, 1, { around: ids[0] })
  expect(page.messages[0]).toMatchObject({ text: "未读1", unread: true })
  expect(page.messages).toHaveLength(50)
  await post(2, "seen", { peer: "user1", ids: [ids[0],ids[54],foreign] })
  await post(2, "seen", { peer: "user1", ids: [ids[0]] })
  expect(await inbox(2)).toMatchObject({ unread: 54, recent: [{ unread: 53, firstUnread: ids[1] }, { unread: 1 }] })
  expect((await post(2,"messages",{peer:"user1",around:foreign})).statusCode).toBe(404)
})

it("分页通讯录与单方置顶，引用重试与消息、附件搜索只限会话双方", async () => {
  const { post, history, send, inbox, restart } = setup()
  const first = (await send(1,2,"确认报告")).json().id
  const body = { clientId: randomUUID(), text: "已收到", peer: "user1", reply: first,
    files: [{name:"报告.PDF", data:"eHl6"}] }
  expect((await post(2,"send",body)).statusCode).toBe(200)
  expect((await post(2,"send",body)).statusCode).toBe(200)
  expect((await post(2,"send",{...body,reply:undefined})).statusCode).toBe(409)
  expect((await post(3,"send",{...body,clientId:randomUUID()})).statusCode).toBe(404)
  await send(3,1,"别的对话")
  await post(1,"pin",{peer:"user2", pinned:true})
  await restart()
  expect((await inbox(1)).recent[0]).toMatchObject({ username:"user2", pinned:true })
  expect((await inbox(2)).recent[0].pinned).toBeFalsy()
  expect((await history(1,2)).messages[1].reply).toMatchObject({id:first,text:"确认报告",mine:true})
  const search = async (id:number, peer:string, q:string, files=false) =>
    (await post(id,"find",{peer,q,files})).json().messages
  expect(await search(1,"user2","报告")).toHaveLength(2)
  expect(await search(1,"user2","pdf",true)).toHaveLength(1)
  expect(await search(1,"user2","已收到",true)).toHaveLength(0)
  expect(await search(3,"user1","报告")).toEqual([])
  expect((await post(1,"directory",{})).json().members.map((m:{username:string})=>m.username).sort()).toEqual(["user2","user3"])
})

it("任务卡片随双方项目权限失效，私聊附件必须选定可写项目且只能由会话成员保存", async () => {
  const { post, history, project } = setup()
  const pid = (await project(1,"POST","",{name:"共同评审"})).json().id
  const task = (await project(1,"POST","/"+pid+"/tasks",{
    title:"核对",description:"",priority:"normal",assignee:"user2",due:"",start:"",
  })).json().id
  const body = { peer:"user2", text:"", task, clientId:randomUUID(), files:[{name:"记录.txt",data:"eHl6"}] }
  expect((await post(1,"send",{...body,peer:"user3"})).statusCode).toBe(404)
  expect((await post(1,"send",body)).statusCode).toBe(200)
  const [card] = (await history(2,1)).messages
  expect(card.task).toBe(task)
  const link = {peer:"user2",file:card.files[0].id,project:pid,task:""}
  expect((await post(3,"save-file",link)).statusCode).toBe(404)
  expect((await post(2,"save-file",{...link,peer:"user1"})).statusCode).toBe(404)
  expect((await post(1,"save-file",link)).statusCode).toBe(200)
  expect((await project(1,"GET","/"+pid+"/files")).json()).toMatchObject([{name:"记录.txt"}])
  expect((await project(1,"DELETE","/tasks/"+task,{revision:1})).statusCode).toBe(200)
  expect((await history(2,1)).messages[0].task).toBeNull()
  expect((await post(1,"send",{...body,clientId:randomUUID()})).statusCode).toBe(404)
})
