import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { EventDispatcher } from "@larksuiteoapi/node-sdk"
import type { AdapterContext } from "../src/channels/types.js"
import { startFeishu, startDingtalk, probeFeishu, probeDingtalk } from "../src/channels/im.js"

const lark = vi.hoisted(() => ({ close: vi.fn(), start: vi.fn<(params: { eventDispatcher: EventDispatcher }) => Promise<void>>() }))
vi.mock("@larksuiteoapi/node-sdk", async importOriginal => ({
  EventDispatcher: (await importOriginal<typeof import("@larksuiteoapi/node-sdk")>()).EventDispatcher,
  WSClient: class {
    constructor(readonly opts: { onReady(): void }) {}
    async start(params: { eventDispatcher: EventDispatcher }) {
      this.opts.onReady()
      await lark.start(params)
    }
    close = lark.close
  },
}))

let socket: EventEmitter & { send: ReturnType<typeof vi.fn>; url: URL }
vi.mock("ws", () => ({
  default: class extends EventEmitter {
    static OPEN = 1
    readyState = 1
    send = vi.fn()
    constructor(readonly url: URL) {
      super()
      socket = this
    }
    terminate() {
      this.readyState = 3
      this.emit("close")
    }
  },
}))

function setup(appId: string) {
  const controller = new AbortController()
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal("fetch", fetch)
  const ctx = {
    signal: controller.signal,
    config: { appId, secret: "synthetic" },
    receive: vi.fn<AdapterContext["receive"]>().mockResolvedValue(undefined),
    status: vi.fn<AdapterContext["status"]>(),
  }
  return { ctx, fetch, stop: () => controller.abort() }
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("Feishu long connection", () => {
  const appId = "cli_1234567890abcdef"
  it("checks credentials and bot capability without starting a consumer", async () => {
    const { fetch, ctx } = setup(appId)
    fetch.mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: "synthetic", expire: 7200 }))
      .mockResolvedValueOnce(Response.json({ code: 999 }))
    await expect(probeFeishu(ctx.config, ctx.signal)).rejects.toThrow("Feishu probe failed")
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: "Bearer synthetic" })
    expect(lark.start).not.toHaveBeenCalled()
  })
  it("dispatches text via the real event parser, requires group mentions and replies to the originating message", async () => {
    const { fetch, ctx, stop } = setup(appId)
    fetch.mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: "synthetic", expire: 7200 }))
      .mockResolvedValueOnce(Response.json({ code: 0, bot: { open_id: "bot" } }))
      .mockResolvedValueOnce(Response.json({ code: 0 }))
    startFeishu(ctx)
    await vi.waitFor(() => expect(lark.start).toHaveBeenCalledOnce())
    const dispatcher = lark.start.mock.calls[0]![0].eventDispatcher
    const event = {
      message_id: "om_abc", message_type: "text", chat_type: "group", chat_id: "team",
      content: JSON.stringify({ text: "@_user_1 你好" }), create_time: String(Date.now()),
      mentions: [{ key: "@_user_1", id: { open_id: "bot" } }],
    }
    function receive(fields = {}, type = "user", id = appId) {
      return dispatcher.invoke({
        schema: "2.0", header: { event_type: "im.message.receive_v1", app_id: id },
        event: { sender: { sender_type: type, sender_id: { open_id: "member" } }, message: { ...event, ...fields } },
      }, { needCheck: false })
    }
    await receive({ mentions: [] })
    await receive({ create_time: String(Date.now() - 3600_000) })
    await receive({ content: "[" })
    await receive({}, "app")
    await receive({}, "user", "another")
    await receive()
    expect(ctx.receive).toHaveBeenCalledOnce()
    const message = ctx.receive.mock.calls[0]![0]
    expect(message).toMatchObject({ id: "om_abc", sender: "member", chat: "team", text: "你好" })
    await expect(message.reply("超时", AbortSignal.abort())).rejects.toThrow()
    await message.reply("回复")
    expect(fetch.mock.calls[2]?.[0]).toBe("https://open.feishu.cn/open-apis/im/v1/messages/om_abc/reply")
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ msg_type: "text", content: '{"text":"回复"}' })
    await receive({ chat_type: "p2p", mentions: [], message_id: "om_private" })
    expect(ctx.receive).toHaveBeenCalledTimes(2)
    stop()
    expect(lark.close).toHaveBeenCalledOnce()
    await receive()
    await expect(message.reply("取消后")).rejects.toThrow()
    expect(ctx.receive).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})

describe("DingTalk Stream", () => {
  it("rejects invalid connection destinations without forwarding the ticket", async () => {
    const { fetch, ctx } = setup("ding-app")
    fetch.mockResolvedValueOnce(Response.json({ endpoint: "wss://dingtalk.com.example.org/connect", ticket: "test" }))
    await expect(probeDingtalk(ctx.config, ctx.signal)).rejects.toThrow("DingTalk probe failed")
    expect(fetch).toHaveBeenCalledOnce()
  })

  it("handles ping, callbacks and disconnect, limits session replies to the provider and cancels pending sends", async () => {
    const { fetch, ctx, stop } = setup("ding-app")
    const endpoint = "wss://wss-open-connection.dingtalk.com/connect"
    const deadline = new AbortController()
    fetch.mockResolvedValueOnce(Response.json({ endpoint, ticket: "synthetic" }))
      .mockResolvedValueOnce(Response.json({ errcode: 0 }))
      .mockResolvedValueOnce(Response.json({ errcode: 0 }))
      .mockResolvedValueOnce(Response.json({ errcode: 1 }))
      .mockImplementationOnce(async () => {
        deadline.abort()
        return Response.json({ errcode: 0 })
      })
    startDingtalk(ctx)
    await vi.waitFor(() => expect(socket?.url.href).toBe(endpoint + "?ticket=synthetic"))
    socket.emit("open")
    expect(ctx.status).toHaveBeenLastCalledWith("connected")
    const ping = { type: "SYSTEM", headers: { topic: "ping" }, data: "ping-data" }
    socket.emit("message", JSON.stringify(ping))
    expect(JSON.parse(socket.send.mock.calls[0]![0])).toMatchObject({ code: 200, headers: ping.headers, data: ping.data })
    const msg = {
      msgtype: "text", msgId: "msg", text: { content: " test " }, senderId: "member", chatbotUserId: "bot",
      conversationId: "chat", conversationType: "1", createAt: Date.now(),
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=test",
      sessionWebhookExpiredTime: Date.now() + 60_000,
    }
    function receive(overrides = {}) {
      socket.emit("message", JSON.stringify({
        type: "CALLBACK", headers: { topic: "/v1.0/im/bot/messages/get", messageId: "frame" },
        data: JSON.stringify({ ...msg, ...overrides }),
      }))
    }
    socket.emit("message", "{")
    receive({ senderId: "bot" })
    receive({ conversationType: "2", isInAtList: false })
    receive({ sessionWebhook: "https://example.org/robot/sendBySession?session=test" })
    receive({ sessionWebhookExpiredTime: Date.now() - 10_000 })
    receive({ createAt: Date.now() - 3600_000 })
    receive({ msgtype: "file" })
    receive()
    expect(ctx.receive).toHaveBeenCalledOnce()
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({ code: 200, headers: { messageId: "frame" } })
    const message = ctx.receive.mock.calls[0]![0]
    expect(message).toMatchObject({ id: "msg", sender: "member", chat: "chat", text: "test" })
    await expect(message.reply("超时", AbortSignal.abort())).rejects.toThrow()
    await message.reply("🤖".repeat(4000) + "end")
    expect(fetch.mock.calls[1]?.[0]).toBe(msg.sessionWebhook)
    expect(fetch.mock.calls[2]?.[1]?.redirect).toBe("error")
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ msgtype: "text", text: { content: "end" } })
    await expect(message.reply("failure")).rejects.toThrow()
    await expect(message.reply("x".repeat(4001), deadline.signal)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(5)
    socket.emit("message", JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect" } }))
    await vi.waitFor(() => expect(ctx.status).toHaveBeenLastCalledWith("error"))
    stop()
    await expect(message.reply("取消后")).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it("closes the live socket on disable and never starts another one after an aborted handshake", async () => {
    const { fetch, ctx, stop } = setup("ding-app")
    const endpoint = "wss://wss-open-connection.dingtalk.com/connect"
    fetch.mockResolvedValueOnce(Response.json({ endpoint, ticket: "replacement" }))
    startDingtalk(ctx)
    await vi.waitFor(() => expect(socket?.url.href).toBe(endpoint + "?ticket=replacement"))
    const close = vi.fn()
    socket.once("close", close)
    stop()
    expect(close).toHaveBeenCalledOnce()
    startDingtalk(ctx)
    expect(fetch).toHaveBeenCalledOnce()
  })
})
