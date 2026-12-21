import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { createOpenBotRpc } from "../src/openbot.js"

async function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), "smb-openbot-"))
  const identity = randomUUID()
  const key = randomUUID()
  const requests: { route: string; write?: string; body: unknown }[] = []
  const messages = new Map<string, { id: string; text: string }>()
  let redirects = 0
  const server = createServer(async (req, res) => {
    const route = req.url!.replace("/api/v2/organizations/default", "")
    if (route === "/redirect") redirects++
    if (req.headers.authorization !== "Bearer " + key) {
      res.writeHead(401).end(key)
      return
    }
    if (route.startsWith("/api/v2/organizations/bad/")) {
      res.writeHead(302, { Location: "/redirect" }).end()
      return
    }
    let payload = ""
    for await (const data of req) payload += data
    const body = payload ? JSON.parse(payload) : undefined
    const write = req.headers["idempotency-key"] as string | undefined
    requests.push({ route, body, write })
    const id = route.split("/")[2] || write
    const conversation = { id, botIds: ["expert"], threadId: "thread-" + id }
    const send = (data: unknown) => res.end(JSON.stringify(data))
    if (route.startsWith("/bots")) {
      if (route.includes("cursor=next")) return send({ bots: [{ id: "b", name: "乙" }], nextCursor: null })
      return send({ bots: [{ id: "expert", name: "甲" }, { id: "h", name: "隐藏", hidden: true }], nextCursor: "next" })
    }
    if (route.endsWith("/join-tokens")) {
      const active = id === "a" && requests.filter(item => item.route === route).length > 1 ||
        id === "stream" && requests.filter(item => item.route === route).length === 1
      return send({ runId: active ? "run-" + id : null, lastRun: { outcome: active ? null : "succeeded" } })
    }
    if (route.includes("/runs/") || route.endsWith("/respond")) return send({})
    if (route.startsWith("/people/me/questions")) return send({ questions: [
      { threadId: "thread-q", id: "q1", question: "范围？" },
    ], nextCursor: null })
    if (id && route.endsWith("/messages")) {
      messages.set(id, body)
      return send({ queued: true })
    }
    if (id && route.includes("/messages?botId=expert")) {
      const m = messages.get(id)!
      if (id === "stream" && requests.filter(item => item.route === route).length >= 3) m.text = "完整正文"
      return send({ messages: [
        { role: "bot", botId: "expert", id: "reply", text: "回复" + m.text, status: id === "q" || id === "approval" ? "waiting" : "completed" },
        { role: "person", botId: null, status: "completed", ...m },
        { role: "bot", botId: "expert", id: "earlier", status: "completed", text: "上一轮回复" },
      ] })
    }
    return send({ conversation })
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("listen failed")
  const rpc = createOpenBotRpc(identity, home)
  const connect = { op: "connect", port: address.port, organization: "default", key }
  const { connectionId, bots } = await rpc(connect)
  expect(bots).toEqual([{ id: "expert", name: "甲" }, { id: "b", name: "乙" }])
  expect(connectionId).toBeTruthy()
  return { rpc, connect, requests, redirects: () => redirects, connectionId, identity, home }
}

it("同 Bot 的两个会话各自读取本轮消息，停止只命中指定会话的在途 run", async () => {
  const { rpc, connectionId, requests } = await fixture()
  const results = await Promise.all(["a", "b"].map(async requestId => {
    const target = { connectionId, botId: "expert" }
    const { conversationId } = await rpc({ op: "create", ...target, requestId })
    const turn = { ...target, conversationId, requestId: "msg-" + requestId }
    expect(await rpc({ op: "send", ...turn, text: requestId })).toEqual({})
    expect(await rpc({ op: "poll", ...turn, requestId: "unknown" })).toEqual({ done: false })
    return rpc({ op: "poll", ...turn })
  }))
  expect(results).toEqual([{ text: "回复a", done: true }, { text: "回复b", done: true }])
  expect(await rpc({ op: "stop", connectionId, conversationId: "a" })).toEqual({ done: true })
  expect(requests.filter(r => r.route.endsWith("/stop")).map(r => r.route)).toEqual(["/conversations/a/runs/run-a/stop"])
  expect(requests.find(r => r.route === "/conversations/b/messages")?.write).toBe("msg-b")
})

it("只允许回答当前线程待答的问题，不把工具审批当成问答", async () => {
  const { rpc, connectionId, requests } = await fixture()
  for (const conversationId of ["q", "approval"]) {
    const turn = { connectionId, conversationId, botId: "expert", requestId: randomUUID() }
    await rpc({ op: "send", ...turn, text: "测试" })
    const result = await rpc({ op: "poll", ...turn })
    const answer = await rpc({ op: "answer", connectionId, conversationId, questionId: "q1", text: "今天" })
    if (conversationId === "q") {
      expect(result.question).toEqual({ id: "q1", text: "范围？" })
      expect(answer).toEqual({})
    } else {
      expect(result.error).toContain("不会代为批准")
      expect(answer.error).toBeTruthy()
    }
  }
  expect(requests.filter(r => r.route.endsWith("/respond"))).toHaveLength(1)
  expect(requests.some(r => r.route.includes("/approvals"))).toBe(false)
})

it("重新配对后不可读旧连接，错误无凭据，拒绝跳转、路径越界与旧连接", async () => {
  const { rpc, connect, identity, home, connectionId, requests, redirects } = await fixture()
  expect((await rpc({ ...connect, key: randomUUID() })).error).toMatch(/^OpenBot 授权失效/)
  expect((await rpc({ ...connect, organization: "bad" })).error).toBeTruthy()
  expect(redirects()).toBe(0)
  expect((await createOpenBotRpc(identity, home)({ op: "list" })).connectionId).toBe(connectionId)
  expect((await createOpenBotRpc(randomUUID(), home)({ op: "list" })).error).toBeTruthy()
  const count = requests.length
  for (const invalid of [{ ...connect, port: 4080 }, { ...connect, organization: ".." },
    { op: "stop", connectionId, conversationId: "../other" }, { op: "stop", connectionId: randomUUID(), conversationId: "x" }]) {
    expect((await rpc(invalid)).error).toBeTruthy()
  }
  expect(requests).toHaveLength(count)
})

it("OpenBot 仍在生成时 completed 是快照，运行结束后重新读最终正文", async () => {
  const { rpc, connectionId } = await fixture()
  const turn = { connectionId, conversationId: "stream", botId: "expert", requestId: randomUUID() }
  await rpc({ op: "send", ...turn, text: "片段" })
  expect(await rpc({ op: "poll", ...turn })).toEqual({ done: false, text: "回复片段" })
  expect(await rpc({ op: "poll", ...turn })).toEqual({ done: true, text: "回复完整正文" })
})
