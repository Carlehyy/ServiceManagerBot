import { setTimeout as wait } from "node:timers/promises"
import WebSocket from "ws"
import { z } from "zod"
import type { AdapterContext } from "./types.js"

const FEISHU = "https://open.feishu.cn/open-apis"
const silent = () => {}
const logger = { trace: silent, debug: silent, info: silent, warn: silent, error: silent }
const ROBOT_TOPIC = "/v1.0/im/bot/messages/get"
const identifier = z.string().trim().min(1).max(512)
const timestamp = z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number)
const fresh = timestamp.refine(value => Math.abs(Date.now() - value) <= 5 * 60_000)

// Never pass provider response text, URLs, credentials or SDK errors to UI or logs.
async function request(url: string, signal: AbortSignal, data?: unknown, token?: string): Promise<unknown> {
  signal.throwIfAborted()
  const response = await fetch(url, {
    method: data === undefined ? "GET" : "POST",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    redirect: "error",
    headers: { Accept: "application/json", "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(data),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("IM request failed")
  }
  return response.json()
}

// Socket callbacks ACK without waiting for the assistant. Queue limits and delivery
// failures belong to the gateway, independently of the transport's online status.
async function supervise(ctx: AdapterContext, connect: (ctx: AdapterContext) => Promise<void>) {
  let backoff = 1_000
  while (!ctx.signal.aborted) {
    ctx.status("connecting")
    const started = Date.now()
    try { await connect(ctx) } catch { /* connection errors are retried below */ }
    if (ctx.signal.aborted) return
    ctx.status("error")
    if (Date.now() - started > 60_000) backoff = 1_000
    await wait(backoff + Math.random() * 500, undefined, { signal: ctx.signal, ref: false }).catch(() => {})
    backoff = Math.min(60_000, backoff * 2)
  }
}

// Keep each token private to one channel generation. Merge concurrent refreshes.
function feishuAuth(config: Record<string, string>, signal: AbortSignal) {
  let expires = 0
  let pending: Promise<string> | undefined
  async function refresh() {
    const raw = await request(`${FEISHU}/auth/v3/tenant_access_token/internal`, signal, {
      app_id: config.appId, app_secret: config.secret,
    })
    const result = z.object({ code: z.literal(0), tenant_access_token: z.string().min(1), expire: z.number() }).parse(raw)
    expires = Date.now() + (result.expire - 120) * 1_000
    return result.tenant_access_token
  }
  function token() {
    if (!pending || expires <= Date.now()) {
      expires = Infinity
      pending = refresh().catch(error => { pending = undefined; throw error })
    }
    return pending
  }
  async function identity() {
    if (!/^cli_[0-9a-fA-F]{16}$/.test(config.appId ?? "")) throw new Error("Invalid App ID")
    const raw = await request(`${FEISHU}/bot/v3/info`, signal, undefined, await token())
    return z.object({ code: z.literal(0), bot: z.object({ open_id: identifier }) }).parse(raw).bot.open_id
  }
  return { token, identity }
}

export async function probeFeishu(config: Record<string, string>, signal: AbortSignal): Promise<void> {
  try { await feishuAuth(config, signal).identity() }
  catch { throw new Error("Feishu probe failed") }
}

const feishuEvent = z.object({
  app_id: identifier,
  sender: z.object({ sender_type: z.literal("user"), sender_id: z.object({ open_id: identifier }) }),
  message: z.object({
    message_id: identifier.regex(/^[\w-]+$/), chat_id: identifier,
    chat_type: z.enum(["p2p", "group"]), message_type: z.literal("text"),
    create_time: fresh, content: z.string(),
    mentions: z.array(z.object({ key: identifier, id: z.object({ open_id: z.string().optional() }) })).optional(),
  }),
})

// Split long answers without cutting surrogate pairs or changing the target.
function* parts(text: string) {
  const chars = Array.from(text)
  for (let i = 0; i < chars.length; i += 4000) yield chars.slice(i, i + 4000).join("")
}

async function connectFeishu(ctx: AdapterContext) {
  const { signal, config } = ctx
  const auth = feishuAuth(config, signal)
  const bot = await auth.identity()
  const { EventDispatcher, WSClient } = await import("@larksuiteoapi/node-sdk")
  signal.throwIfAborted()
  const eventDispatcher = new EventDispatcher({ logger }).register({
    "im.message.receive_v1": raw => {
      const event = feishuEvent.safeParse(raw).data
      if (signal.aborted || !event || event.app_id !== config.appId) return
      const { sender, message } = event
      if (sender.sender_id.open_id === bot) return
      const mention = message.mentions?.find(row => row.id.open_id === bot)
      if (message.chat_type === "group" && !mention) return
      let text: string
      try { text = z.object({ text: z.string() }).parse(JSON.parse(message.content)).text }
      catch { return }
      if (mention) text = text.replaceAll(mention.key, "")
      if (!text.trim()) return
      void ctx.receive({
        id: message.message_id, sender: sender.sender_id.open_id, chat: message.chat_id, text: text.trim(),
        async reply(answer, deadline?: AbortSignal) {
          const active = deadline ? AbortSignal.any([signal, deadline]) : signal
          for (const text of parts(answer)) {
            active.throwIfAborted()
            const result = await request(`${FEISHU}/im/v1/messages/${message.message_id}/reply`, active, {
              msg_type: "text", content: JSON.stringify({ text }),
            }, await auth.token())
            z.object({ code: z.literal(0) }).parse(result)
          }
        },
      }).catch(() => {})
    },
  })
  // Let the SDK handle protobuf framing, heartbeats and its own reconnect loop.
  // Only an exhausted/terminal connection returns to the outer supervisor.
  await new Promise<void>(resolve => {
    const ready = () => { if (!signal.aborted) ctx.status("connected") }
    const client = new WSClient({
      appId: config.appId!, appSecret: config.secret!, logger, handshakeTimeoutMs: 10_000,
      wsConfig: { pingTimeout: 15 }, onReady: ready, onReconnected: ready,
      onReconnecting: () => { if (!signal.aborted) ctx.status("connecting") },
      onError: stop,
    })
    function stop() {
      signal.removeEventListener("abort", stop)
      client.close({ force: true })
      resolve()
    }
    signal.addEventListener("abort", stop, { once: true })
    void client.start({ eventDispatcher }).catch(stop)
  })
}

export function startFeishu(ctx: AdapterContext): void {
  void supervise(ctx, connectFeishu)
}

async function dingEndpoint(config: Record<string, string>, signal: AbortSignal) {
  const response = await request("https://api.dingtalk.com/v1.0/gateway/connections/open", signal, {
    clientId: config.appId, clientSecret: config.secret, ua: "ServiceManagerBot/1.0",
    subscriptions: [{ type: "CALLBACK", topic: ROBOT_TOPIC }],
  })
  const { endpoint, ticket } = z.object({ endpoint: z.string(), ticket: z.string().min(1) }).parse(response)
  const url = new URL(endpoint)
  if (url.protocol !== "wss:" || !url.hostname.endsWith(".dingtalk.com") || url.username || url.password || url.port) {
    throw new Error("Invalid stream endpoint")
  }
  url.searchParams.set("ticket", ticket)
  return url
}

export async function probeDingtalk(config: Record<string, string>, signal: AbortSignal): Promise<void> {
  try { await dingEndpoint(config, signal) }
  catch { throw new Error("DingTalk probe failed") }
}

const dingEvent = z.object({
  msgtype: z.literal("text"), msgId: identifier, senderId: identifier, chatbotUserId: identifier,
  conversationId: identifier, conversationType: z.enum(["1", "2"]), isInAtList: z.boolean().optional(),
  createAt: fresh, text: z.object({ content: z.string().trim().min(1) }),
  sessionWebhook: z.string(), sessionWebhookExpiredTime: timestamp,
})

function receiveDing(ctx: AdapterContext, raw: unknown) {
  const msg = dingEvent.safeParse(raw).data
  if (!msg || msg.senderId === msg.chatbotUserId || msg.sessionWebhookExpiredTime <= Date.now()) return
  if (msg.conversationType === "2" && !msg.isInAtList) return
  const url = new URL(msg.sessionWebhook)
  if (url.origin !== "https://oapi.dingtalk.com" || url.pathname !== "/robot/sendBySession" ||
    url.username || url.password || !url.searchParams.get("session")) return
  void ctx.receive({
    id: msg.msgId, sender: msg.senderId, chat: msg.conversationId, text: msg.text.content,
    async reply(answer, deadline?: AbortSignal) {
      const active = deadline ? AbortSignal.any([ctx.signal, deadline]) : ctx.signal
      for (const content of parts(answer)) {
        if (msg.sessionWebhookExpiredTime <= Date.now()) throw new Error("Reply expired")
        const result = await request(url.href, active, { msgtype: "text", text: { content } })
        z.object({ errcode: z.literal(0) }).parse(result)
      }
    },
  }).catch(() => {})
}

async function connectDingtalk(ctx: AdapterContext) {
  const { signal } = ctx
  const endpoint = await dingEndpoint(ctx.config, signal)
  signal.throwIfAborted()
  await new Promise<void>(resolve => {
    const socket = new WebSocket(endpoint, { handshakeTimeout: 10_000, maxPayload: 512 * 1024 })
    const stop = () => socket.terminate()
    let alive = true
    const heartbeat = setInterval(() => {
      if (!alive) return stop()
      alive = false
      if (socket.readyState === WebSocket.OPEN) socket.ping()
    }, 20_000)
    signal.addEventListener("abort", stop, { once: true })
    socket.on("error", stop)
    socket.once("open", () => { if (!signal.aborted) ctx.status("connected") })
    socket.once("close", () => {
      clearInterval(heartbeat)
      signal.removeEventListener("abort", stop)
      resolve()
    })
    socket.on("pong", () => { alive = true })
    socket.on("message", raw => {
      if (signal.aborted || socket.readyState !== WebSocket.OPEN) return
      try {
        const { type, headers, data } = JSON.parse(raw.toString())
        if (type === "SYSTEM") {
          if (headers.topic === "disconnect") return stop()
          if (headers.topic === "ping") socket.send(JSON.stringify({ code: 200, message: "OK", headers, data }))
          return
        }
        if (type !== "CALLBACK" || headers.topic !== ROBOT_TOPIC || !identifier.safeParse(headers.messageId).success) return
        socket.send(JSON.stringify({ code: 200, message: "OK",
          headers: { messageId: headers.messageId, contentType: "application/json" }, data: "{}" }))
        receiveDing(ctx, JSON.parse(data))
      } catch { /* malformed Stream frame */ }
    })
  })
}

export function startDingtalk(ctx: AdapterContext): void {
  void supervise(ctx, connectDingtalk)
}
