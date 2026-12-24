import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { probeDiscord, startDiscord } from "../src/channels/discord.js"
import { connectDiscord, type Session } from "../src/channels/discord-gateway.js"
import type { AdapterContext } from "../src/channels/types.js"

let socket: EventEmitter & { url: URL; frames: { op: number; d: unknown }[]; readyState: number }
vi.mock("ws", () => ({
  default: class extends EventEmitter {
    static OPEN = 1
    readyState = 1
    frames: { op: number; d: unknown }[] = []
    constructor(readonly url: URL) { super(); socket = this }
    send(raw: string) { this.frames.push(JSON.parse(raw)) }
    terminate() { this.readyState = 3; this.emit("close", 1006) }
  },
}))

const bot = "123456789012345678", user = "223456789012345678", chat = "323456789012345678"
const guild = "423456789012345678", id = "523456789012345678", parent = "623456789012345678"
const ready = { user: { id: bot, bot: true }, session_id: "session", resume_gateway_url: "wss://gateway-us-east1-b.discord.gg" }
const emit = (op: number, d: unknown, t?: string, s?: number) => socket.emit("message", Buffer.from(JSON.stringify({ op, d, t, s })))
const hello = () => emit(10, { heartbeat_interval: 41250 })
function send(overrides: object = {}) {
  emit(0, { type: 0, id, channel_id: chat, guild_id: guild, content: "<@!" + bot + "> 你好", mentions: [{ id: bot }],
    author: { id: user }, timestamp: new Date().toISOString(), ...overrides }, "MESSAGE_CREATE", 2)
}
const api = vi.fn<typeof fetch>()
let controller: AbortController
function setup(config: Record<string, string> = {}) {
  controller = new AbortController()
  vi.stubGlobal("fetch", api.mockReset())
  const ctx = {
    signal: controller.signal, config: { secret: randomUUID(), allowAllChannels: "true", ...config },
    receive: vi.fn<AdapterContext["receive"]>().mockResolvedValue(undefined), status: vi.fn<AdapterContext["status"]>(),
  }
  startDiscord(ctx)
  hello()
  emit(0, ready, "READY", 1)
  return ctx
}
afterEach(() => {
  controller?.abort()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it("probes until READY only, terminates on rejection, abort and untrusted resume URLs", async () => {
  const config = { secret: randomUUID() }
  controller = new AbortController()
  const probe = () => probeDiscord(config, controller.signal)
  const ok = probe()
  hello()
  expect(socket.url.hostname).toBe("gateway.discord.gg")
  expect(socket.frames[0]).toMatchObject({ op: 2, d: { token: config.secret, intents: 4608 } })
  emit(0, ready, "READY", 1)
  await ok
  expect(socket.readyState).toBe(3)
  const invalid = probe()
  hello()
  emit(0, { ...ready, resume_gateway_url: "wss://gateway.discord.gg.example.org" }, "READY", 1)
  await expect(invalid).rejects.toThrow("Discord login failed")
  const denied = probe()
  socket.emit("close", 4004)
  await expect(denied).rejects.toThrow("Discord login failed")
  const aborted = probe()
  controller.abort()
  await expect(aborted).rejects.toThrow("Discord login failed")
})

it("accepts only explicit human mentions in guilds and authorized DMs, never role pings or stale messages", async () => {
  const { receive, status } = setup({ userIds: user })
  expect(status).toHaveBeenLastCalledWith("connected")
  for (const bad of [{ content: "@everyone" }, { mentions: [] }, { author: { id: bot } }, { author: { id: user, bot: true } },
    { webhook_id: user }, { type: 7 }, { content: "<@" + bot + ">" }, { timestamp: "2020-01-01T00:00:00Z" },
    { channel_id: "../other" }, { guild_id: undefined, author: { id: parent } }]) send(bad)
  await Promise.resolve()
  expect(receive).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
  send({ guild_id: undefined, content: "私聊", mentions: [] })
  send({ type: 19 })
  await Promise.resolve()
  expect(receive).toHaveBeenCalledTimes(2)
  expect(receive.mock.calls[0]![0]).toMatchObject({ text: "私聊", sender: user, chat })
  expect(receive.mock.calls[1]![0]).toMatchObject({ id, sender: user, chat, text: "你好" })
})

it("keeps empty scopes closed, and permits a listed thread parent but never a category", async () => {
  const first = setup({ allowAllChannels: "false" })
  send()
  send({ guild_id: undefined })
  await Promise.resolve()
  expect(first.receive).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
  controller.abort()
  const { receive } = setup({ channelIds: parent, allowAllChannels: "false" })
  api.mockResolvedValueOnce(Response.json({ id: chat, guild_id: guild, type: 0, parent_id: parent }))
    .mockResolvedValueOnce(Response.json({ id, guild_id: guild, type: 11, parent_id: parent }))
  send()
  send({ channel_id: id })
  send({ channel_id: parent })
  await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2))
  expect(receive.mock.calls.map(([m]) => m.chat).sort()).toEqual([id, parent])
  expect(api).toHaveBeenCalledTimes(2)
})

it("splits long replies without cutting emoji, disables mentions, and never posts after stop", async () => {
  const { receive, config } = setup()
  send()
  await Promise.resolve()
  const { reply } = receive.mock.calls[0]![0]
  const answer = "字".repeat(1999) + "😀 @everyone"
  api.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}))
  await reply(answer)
  const parts = api.mock.calls.map(([url, init]) => {
    expect(url).toBe("https://discord.com/api/v10/channels/" + chat + "/messages")
    expect(init?.headers).toMatchObject({ Authorization: "Bot " + config.secret })
    const data = JSON.parse(String(init?.body))
    expect(data.allowed_mentions).toEqual({ parse: [], replied_user: false })
    expect(data.message_reference.message_id).toBe(id)
    return data.content
  })
  expect(parts).toEqual(["字".repeat(1999), "😀 @everyone"])
  controller.abort()
  await expect(reply("late")).rejects.toThrow()
  expect(api).toHaveBeenCalledTimes(2)
})

it("heartbeats with the sequence and resumes on the trusted regional gateway", async () => {
  controller = new AbortController()
  const session: Session = {}
  const listener = { connected: vi.fn(), message: vi.fn() }
  const secret = randomUUID()
  const connect = () => connectDiscord(secret, controller.signal, session, listener)
  const first = connect()
  hello()
  emit(0, ready, "READY", 1)
  emit(1, null)
  expect(socket.frames.at(-1)).toEqual({ op: 1, d: 1 })
  emit(11, null)
  emit(7, null)
  await first
  const second = connect()
  hello()
  expect(socket.url.origin).toBe(ready.resume_gateway_url)
  expect(socket.frames[0]).toEqual({ op: 6, d: { token: secret, session_id: "session", seq: 1 } })
  send()
  emit(0, {}, "RESUMED", 3)
  expect(listener.message).toHaveBeenCalledOnce()
  expect(listener.connected).toHaveBeenCalledTimes(2)
  controller.abort()
  await second
})

it("stops reconnecting on invalid credentials and disconnects when heartbeats go unanswered", async () => {
  vi.useFakeTimers()
  const { status } = setup()
  socket.emit("close", 4004)
  await vi.advanceTimersByTimeAsync(100_000)
  expect(status).toHaveBeenLastCalledWith("expired")
  controller.abort()
  setup()
  await vi.advanceTimersByTimeAsync(83_000)
  expect(socket.readyState).toBe(3)
})

it("shows typing only for slow authorized jobs and respects REST rate limits", async () => {
  vi.useFakeTimers()
  const { receive } = setup()
  let finish!: () => void
  receive.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  api.mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "1" } }))
    .mockResolvedValueOnce(Response.json({}))
  send()
  await vi.advanceTimersByTimeAsync(1500)
  expect(api.mock.calls[0]?.[0]).toBe("https://discord.com/api/v10/channels/" + chat + "/typing")
  const answer = receive.mock.calls[0]![0].reply("完成")
  await vi.advanceTimersByTimeAsync(999)
  expect(api).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  await answer
  finish()
  expect(api).toHaveBeenCalledTimes(3)
})
