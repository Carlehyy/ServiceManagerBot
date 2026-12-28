import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import Fastify from "fastify"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ManagedAgent } from "../src/agent/acp/registry.js"
import type { AcpConnection } from "../src/agent/acp/stdio.js"
import { OperationsHistory } from "../src/operations-history.js"
import { Channels } from "../src/channels/runtime.js"
import { registerChannels, registerWebhook } from "../src/channels/routes.js"
import type { AdapterContext } from "../src/channels/types.js"

const root = "/api/admin/channels"
const draft = { revision: null, enabled: true, config: {}, agentId: "mine", model: "demo/fast" }
const msg = { id: "m1", sender: "a", text: "question" }
function agent(id: string, ownerId: number, offline = false): ManagedAgent {
  return {
    id, ownerId, name: id, fingerprint: id, offline, nodeGeneration: 1,
    profile: { id, ownerId, name: id, preset: "codex", cwd: "/example", hostId: id },
    host: { id, ownerId, name: id, os: "linux", kind: "daemon" },
  }
}
async function fixture() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "channels-"))
  const directory = path.join(baseDir, "channels")
  const agents = new Map([agent("mine", 1), agent("other", 2), agent("off", 1, true)].map(a => [a.id, a]))
  const prompt = vi.fn(async (_id: string, _text: string) => ({ text: "answer", stopReason: "end_turn" }))
  const close = vi.fn()
  const open = vi.fn((_agent: ManagedAgent) => ({
    initialize: async () => {}, newSession: async () => "session", prompt, close,
  }) as unknown as AcpConnection)
  const contexts: AdapterContext[] = []
  const probe = vi.fn(async () => {})
  const state = { version: 1, online: true }
  const historyFile = path.join(baseDir, "history.db")
  const history = new OperationsHistory(historyFile)
  const create = (storage = history) => new Channels(directory, {
    history: storage,
    stamp: () => state.version,
    presence: hosts => Object.fromEntries(hosts.map(h => [h.id, { state: state.online ? "online" : "offline" }])),
    registry: { open, catalog: () => ({ status: "ready", agents }) },
    adapter: async () => ({ start(ctx) { contexts.push(ctx); ctx.status("connected") }, probe }),
  })
  const service = create()
  service.start()
  const app = Fastify()
  app.decorateRequest("authUser", null)
  app.addHook("preHandler", async req => {
    const who = req.headers["x-test"]
    if (who !== "none") req.authUser = { id: who === "other" ? 2 : 1, username: "demo", role: who === "admin" ? "admin" : "user", displayName: "", mustChangePassword: false }
  })
  registerChannels(app, baseDir, service)
  registerWebhook(app, service)
  await app.ready()
  return { history, historyFile, service, create, contexts, app, state, agents, prompt, open, close, baseDir, directory, probe }
}
let f: Awaited<ReturnType<typeof fixture>>
beforeEach(async () => { f = await fixture() })
afterEach(async () => {
  vi.unstubAllGlobals()
  await f.app.close()
  f.service.close()
  f.history.close()
  rmSync(f.baseDir, { force: true, recursive: true })
})

describe("channel ownership and transport", () => {
  it("accepts only member sessions, enabled personal ACP profiles and strict input", async () => {
    for (const headers of [{ "x-test": "admin" }, { "x-test": "none" }, { authorization: "Bearer " + randomUUID() }]) {
      expect((await f.app.inject({ url: root, headers })).statusCode).toBe(403)
    }
    const put = (payload: object) => f.app.inject({ method: "PUT", url: root + "/webhook", payload })
    for (const patch of [{ ownerId: 2 }, { agentId: "other" }, { agentId: "off" }, { cwd: "/" }, { model: "--invalid" }, { config: { url: "dest" } }]) {
      expect((await put({ ...draft, ...patch })).statusCode).toBeGreaterThanOrEqual(400)
    }
    const saved = (await put(draft)).json()
    expect(saved.token).toBeTruthy()
    expect(saved.agents.map((a: ManagedAgent) => a.id)).toEqual(["mine"])
    expect((await put(draft)).statusCode).toBe(409)
    expect((await f.app.inject({ url: root, headers: { "x-test": "other" } })).json().channels).toEqual([])
    expect((await f.app.inject({ url: root })).body).not.toContain(saved.token)
    const url = "/api/channel-hooks/" + saved.channels[0].id
    const post = (payload: object, token = saved.token) => f.app.inject({ method: "POST", url, payload, headers: { authorization: "Bearer " + token } })
    expect((await post(msg, "unused")).statusCode).toBe(401)
    expect((await post({ ...msg, agentId: "other" })).statusCode).toBe(400)
    expect((await post({ ...msg, text: " " })).statusCode).toBe(400)
    expect((await post({ ...msg, text: "a".repeat(90000) })).statusCode).toBe(413)
    expect(f.open).not.toHaveBeenCalled()
    expect((await post(msg)).json()).toEqual({ id: msg.id, text: "answer" })
    expect(f.open.mock.calls[0]![0].profile).toMatchObject({ model: draft.model, cwd: "/example" })
    expect(f.agents.get("mine")!.profile.model).toBeUndefined()
    expect((await post(msg)).statusCode).toBe(409)
    expect(f.service.view(1).channels[0]).toMatchObject({ duplicates: 1, outcome: "sent" })
    const rotate = await put({ ...draft, revision: saved.channels[0].revision, rotate: true })
    expect(rotate.json().token).not.toBe(saved.token)
    expect((await post(msg)).statusCode).toBe(401)
    f.state.version++
    expect((await post(msg, rotate.json().token)).statusCode).toBe(401)
    expect(f.prompt).toHaveBeenCalledTimes(1)
  })

  it("retains Discord IDs and credentials across edits, probes changed credentials and keeps ownership isolated", async () => {
    const secret = randomUUID()
    const url = root + "/discord"
    const put = (config: object, revision: string | null = null) =>
      f.app.inject({ method: "PUT", url, payload: { ...draft, config, revision } })
    for (const invalid of [{ secret: " " }, { secret, channelIds: "1e18" }, { secret, userIds: "18446744073709551616" },
      { secret, allowAllChannels: "yes" }, { secret, url: "https://example.org" }]) {
      expect((await put(invalid)).statusCode).toBe(400)
    }
    const a = "1111111111111111111", b = "1111111111111111112"
    const saved = await put({ secret, channelIds: a + "，" + b + "\n" + a })
    expect(saved.statusCode).toBe(200)
    expect(saved.body).not.toContain(secret)
    const row = saved.json().channels[0]
    expect(row).toMatchObject({ kind: "discord", hasSecret: true, config: { channelIds: a + "," + b, allowAllChannels: "true" } })
    expect(f.service.view(1).agents).toMatchObject([{ id: "mine", hostId: "mine" }])
    expect(f.service.view(2).agents).toMatchObject([{ id: "other", hostId: "other" }])
    expect(f.service.view(2).channels).toEqual([])
    expect(f.contexts[0]?.config.secret).toBe(secret)
    const changed = await put({ ...row.config, allowAllChannels: "false", userIds: b }, row.revision)
    expect(f.contexts[0]?.signal.aborted).toBe(true)
    const current = changed.json().channels[0]
    expect(f.contexts[1]?.config).toMatchObject({ secret, userIds: b, allowAllChannels: "false" })
    expect((await put(row.config, row.revision)).statusCode).toBe(409)
    const probe = (config: object) => f.app.inject({ method: "POST", url: url + "/probe", payload: { ...draft, revision: current.revision, config } })
    expect((await probe(current.config)).statusCode).toBe(200)
    expect(f.probe).not.toHaveBeenCalled()
    f.probe.mockRejectedValueOnce(new Error(secret))
    const failed = await probe({ ...current.config, secret: randomUUID() })
    expect(failed.json().code).toBe("discord_probe_failed")
    expect(failed.body).not.toContain(secret)
    expect(f.prompt).not.toHaveBeenCalled()
    f.service.close()
    f.service = f.create()
    f.service.start()
    expect(f.service.view(1).channels[0]?.config).toEqual(current.config)
    expect(f.service.view(1).channels[0]?.config.secret).toBeUndefined()
  })

  it("persists deduplication across restart, fails closed when encrypted configuration is damaged", async () => {
    const { channels, token } = f.service.save(1, "webhook", draft)
    const { id } = channels[0]!
    await f.service.webhook(id, token!, msg)
    f.service.close()
    f.service = f.create()
    f.service.start()
    await expect(f.service.webhook(id, token!, msg)).rejects.toMatchObject({ code: "duplicate" })
    const file = path.join(f.directory, "1.enc")
    expect(readFileSync(file, "utf8")).not.toContain(token!)
    writeFileSync(file, "broken")
    await expect(f.service.webhook(id, token!, { ...msg, id: "m2" })).rejects.toMatchObject({ status: 401 })
    expect(() => f.service.save(1, "webhook", draft)).toThrow()
    expect(readFileSync(file, "utf8")).toBe("broken")
  })

  it("keeps QR credentials on the server, consumes login only for its owner, and stops the original transport", async () => {
    const secret = randomUUID()
    const ticket = randomUUID()
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ qrcode: ticket, qrcode_img_content: "scan" }))
      .mockResolvedValueOnce(Response.json({ status: "confirmed", ilink_bot_id: "im.bot", bot_token: secret }))
      .mockRejectedValue(new Error("unexpected"))
    vi.stubGlobal("fetch", fetcher)
    const login = await f.app.inject({ method: "POST", url: root + "/wechat/login", payload: {} })
    const { loginId } = login.json()
    expect(login.body).not.toContain(ticket)
    const poll = (who: string) => f.app.inject({ method: "POST", url: root + "/wechat/poll", headers: { "x-test": who }, payload: { loginId } })
    expect((await poll("other")).statusCode).toBe(409)
    expect((await poll("mine")).json()).toEqual({ status: "confirmed", appId: "im.bot" })
    const result = await f.app.inject({ method: "PUT", url: root + "/wechat", payload: { ...draft, loginId } })
    expect(result.statusCode).toBe(200)
    expect(result.body).not.toContain(secret)
    expect((await poll("mine")).statusCode).toBe(409)
    expect(f.contexts[0]?.config.secret).toBe(secret)
    const revision = result.json().channels[0].revision
    const stopped = await f.app.inject({ method: "PATCH", url: root + "/wechat", payload: { revision, enabled: false } })
    expect(f.contexts[0]?.signal.aborted).toBe(true)
    expect(stopped.json().channels[0].state).toBe("disabled")
    const removed = await f.app.inject({ method: "DELETE", url: root + "/wechat", payload: { revision: stopped.json().channels[0].revision } })
    expect(removed.json().channels).toEqual([])
  })

  it("uses the confirmed scan or the live WeChat reader for the handshake, without a typing ticket", async () => {
    const secret = randomUUID()
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ qrcode: randomUUID(), qrcode_img_content: "scan" }))
      .mockResolvedValueOnce(Response.json({ status: "confirmed", ilink_bot_id: "bot@im.bot", ilink_user_id: "owner@im.wechat", bot_token: secret })))
    f.probe.mockRejectedValue(new Error("no typing ticket " + secret))
    const post = (route: string, payload: object) => f.app.inject({ method: "POST", url: root + "/wechat/" + route, payload })
    const { loginId } = (await post("login", {})).json()
    const scanned = { ...draft, loginId }
    expect((await post("probe", scanned)).statusCode).toBe(400)
    expect(f.open).not.toHaveBeenCalled()
    expect((await post("poll", { loginId })).json().status).toBe("confirmed")
    expect((await post("probe", scanned)).statusCode).toBe(200)
    expect(f.open.mock.calls[0]?.[0].profile.model).toBe(draft.model)
    expect(f.contexts).toHaveLength(0)
    expect(f.prompt).not.toHaveBeenCalled()
    f.open.mockImplementationOnce(() => { throw new Error(secret) })
    expect((await post("probe", scanned)).json().code).toBe("agent_failed")
    const saved = await f.app.inject({ method: "PUT", url: root + "/wechat", payload: scanned })
    const current = { ...draft, revision: saved.json().channels[0].revision }
    expect((await post("probe", scanned)).statusCode).toBe(409)
    expect((await post("probe", current)).statusCode).toBe(200)
    expect(f.probe).not.toHaveBeenCalled()
    expect(f.contexts).toHaveLength(1)
    f.contexts[0]!.status("error")
    const failed = await post("probe", current)
    expect(failed.json().code).toBe("wechat_probe_failed")
    expect(failed.body).not.toContain(secret)
    expect(f.probe).toHaveBeenCalledOnce()
    f.contexts[0]!.status("expired")
    expect((await post("probe", current)).json().code).toBe("wechat_expired")
    expect(f.open).toHaveBeenCalledTimes(3)
  })

  it("starts the five-minute save window at confirmation and never extends it through probes", async () => {
    const clock = vi.spyOn(Date, "now")
    try {
      const start = Date.now()
      clock.mockReturnValue(start)
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({ qrcode: randomUUID(), qrcode_img_content: "scan" }))
        .mockResolvedValueOnce(Response.json({ status: "confirmed", ilink_bot_id: "bot@im.bot", bot_token: randomUUID() })))
      const post = (route: string, payload: object) => f.app.inject({ method: "POST", url: root + "/wechat/" + route, payload })
      const { loginId } = (await post("login", {})).json()
      clock.mockReturnValue(start + 90_000)
      expect((await post("poll", { loginId })).json().status).toBe("confirmed")
      clock.mockReturnValue(start + 389_000)
      expect((await post("probe", { ...draft, loginId })).statusCode).toBe(200)
      clock.mockReturnValue(start + 390_000)
      const save = await f.app.inject({ method: "PUT", url: root + "/wechat", payload: { ...draft, loginId } })
      expect(save.json().code).toBe("expired")
      expect(f.service.view(1).channels).toEqual([])
    } finally { clock.mockRestore() }
  })

  it("never forwards a retained broker password when the destination changes, probes without prompt", async () => {
    const config = { broker: "mqtts://example.org", username: "demo", secret: randomUUID(), subscribeTopic: "in", publishTopic: "out" }
    const saved = f.service.save(1, "mqtt", { ...draft, config })
    const row = saved.channels[0]!
    expect(JSON.stringify(row)).not.toContain(config.secret)
    await f.service.probe(1, "mqtt", { ...draft, config: row.config, revision: row.revision })
    expect(f.prompt).not.toHaveBeenCalled()
    expect(f.close).toHaveBeenCalledOnce()
    expect(() => f.service.save(1, "mqtt", { ...draft, config: { ...row.config, broker: "mqtt://example.org" }, revision: row.revision })).toThrow()
  })
})

describe("dispatch", () => {
  it("serializes each conversation, allows independent speakers, bounds waiting jobs and isolates history", async () => {
    const { token, channels } = f.service.save(1, "webhook", draft)
    let resume!: () => void
    const wait = new Promise<void>(done => { resume = done })
    f.prompt.mockImplementationOnce(async () => { await wait; return { text: "first answer", stopReason: "end_turn" } })
    const send = (id: string, sender = "a") => f.service.webhook(channels[0]!.id, token!, { ...msg, id, sender, text: id })
    const first = send("first")
    const second = send("second")
    await send("independent", "b")
    expect(f.prompt).toHaveBeenCalledTimes(2)
    expect(f.prompt.mock.calls[1]![1]).not.toContain("first")
    const more = Array.from({ length: 15 }, (_, i) => send("extra-" + i))
    await expect(send("overflow")).rejects.toMatchObject({ status: 429 })
    expect(f.service.history(1).days).toMatchObject([{ accepted: 18, sent: 1, failed: 0, busy: 1 }])
    resume()
    await Promise.all([first, second, ...more])
    expect(f.prompt.mock.calls[2]![1]).toContain("first answer")
    expect(f.prompt.mock.calls[2]![1]).not.toContain("independent")
    expect(f.close).toHaveBeenCalledTimes(18)
    expect(f.service.history(1).days).toMatchObject([{ accepted: 18, sent: 18, failed: 0, busy: 1 }])
  })

  it("limits a burst across accounts and does not dispatch queued jobs after disable", async () => {
    let resume!: () => void
    const wait = new Promise<void>(done => { resume = done })
    f.prompt.mockImplementation(async () => { await wait; return { text: "done", stopReason: "end_turn" } })
    const rows = Array.from({ length: 5 }, (_, index) => {
      const owner = index + 1
      const agentId = "agent" + owner
      f.agents.set(agentId, agent(agentId, owner))
      const saved = f.service.save(owner, "webhook", { ...draft, agentId })
      return { owner, channel: saved.channels[0]!, token: saved.token! }
    })
    const requests = rows.flatMap(({ channel, token }) => Array.from({ length: 4 }, (_, i) =>
      f.service.webhook(channel.id, token, { ...msg, id: String(i), sender: String(i) })))
    const results = Promise.allSettled(requests)
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(8))
    const last = rows.at(-1)!
    f.service.change(last.owner, "webhook", last.channel.revision, false)
    resume()
    const settled = await results
    expect(settled.filter(r => r.status === "fulfilled")).toHaveLength(16)
    expect(f.open.mock.calls.some(([agent]) => agent.ownerId === last.owner)).toBe(false)
    expect(f.close).toHaveBeenCalledTimes(16)
  })

  it.each(["stop", "transfer", "disable", "offline", "stamp"])("drops a late reply after %s", async cause => {
    const { channels } = f.service.save(1, "dingtalk", { ...draft, config: { appId: "dingtest", secret: randomUUID() } })
    const reply = vi.fn()
    await Promise.resolve()
    f.prompt.mockImplementationOnce(async () => {
      if (cause === "stop") f.service.change(1, "dingtalk", channels[0]!.revision, false)
      if (cause === "transfer") f.agents.set("mine", agent("mine", 2))
      if (cause === "disable") f.agents.get("mine")!.offline = true
      if (cause === "offline") f.state.online = false
      if (cause === "stamp") f.state.version++
      return { text: "late", stopReason: "end_turn" }
    })
    await expect(f.contexts[0]!.receive({ ...msg, chat: "room", reply })).rejects.toThrow()
    expect(reply).not.toHaveBeenCalled()
    expect(f.close).toHaveBeenCalledOnce()
  })
})

describe("通道历史", () => {
  it.each(["sent", "failed"])("重启后同一账号可查看最近一次 %s 的结果和原时间，停用仍保留", async outcome => {
    const { token, channels: [channel] } = f.service.save(1, "webhook", draft)
    if (outcome === "failed") f.prompt.mockRejectedValueOnce(new Error("test prompt failed"))
    const message = f.service.webhook(channel!.id, token!, msg)
    if (outcome === "failed") await expect(message).rejects.toThrow("test prompt failed")
    else await expect(message).resolves.toMatchObject({ text: "answer" })
    const { last } = f.service.view(1).channels[0]!
    expect(last).toEqual(expect.any(Number))
    f.service.close()
    f.history.close()

    f.history = new OperationsHistory(f.historyFile)
    f.service = f.create(f.history)
    f.service.start()
    expect(f.service.view(1).channels[0]).toMatchObject({ last, outcome })
    expect(f.service.view(2).channels).toEqual([])
    expect(f.service.history(1).days).toMatchObject([{ accepted: 1 }])
    const saved = f.service.change(1, "webhook", channel!.revision, false).channels[0]!
    expect(saved).toMatchObject({ last, outcome, state: "disabled" })
    f.service.change(1, "webhook", saved.revision)
    expect(f.service.view(1).channels).toEqual([])
  })

  it("按本人现存通道统计受理与结果，排除无效请求、探测、重复和已删除的通道", async () => {
    const { token, channels } = f.service.save(1, "webhook", draft)
    const { id, revision } = channels[0]!
    const url = root + "/history"
    const read = () => f.app.inject({ url })
    await f.service.probe(1, "webhook", { ...draft, revision })
    await expect(f.service.webhook(id, token!, { ...msg, text: "" })).rejects.toThrow()
    expect((await read()).json().days).toEqual([])
    await f.service.webhook(id, token!, msg)
    await expect(f.service.webhook(id, token!, msg)).rejects.toMatchObject({ code: "duplicate" })
    f.state.online = false
    await expect(f.service.webhook(id, token!, { ...msg, id: "next" })).rejects.toThrow()
    const data = (await read()).json()
    expect(data.days).toEqual([{ id, date: data.today, accepted: 2, sent: 1, failed: 1,
      elapsedMs: expect.any(Number), busy: 0, duplicates: 1, rejected: 0 }])
    for (const headers of [{ "x-test": "admin" }, { "x-test": "none" }, { authorization: "Bearer " + randomUUID() }]) {
      expect((await f.app.inject({ url, headers })).statusCode).toBe(403)
    }
    expect((await f.app.inject({ url: url + "?ownerId=1", headers: { "x-test": "other" } })).json().days).toEqual([])
    f.service.change(1, "webhook", revision)
    expect((await read()).json().days).toEqual([])
  })

  it("发送出错按失败计，重试投递不再受理", async () => {
    f.service.save(1, "dingtalk", { ...draft, config: { appId: "demo", secret: randomUUID() } })
    await Promise.resolve()
    const message = { ...msg, chat: "room", reply: async () => { throw Error("send failed") } }
    await expect(f.contexts[0]!.receive(message)).rejects.toThrow("send failed")
    await expect(f.contexts[0]!.receive(message)).rejects.toMatchObject({ code: "duplicate" })
    expect(f.service.history(1).days).toMatchObject([{ accepted: 1, sent: 0, failed: 1, duplicates: 1 }])
  })

  it("统计不可用不阻断消息，接口不泄露内部错误", async () => {
    const { token, channels } = f.service.save(1, "webhook", draft)
    f.history.close()
    expect(await f.service.webhook(channels[0]!.id, token!, msg)).toMatchObject({ text: "answer" })
    const response = await f.app.inject({ url: root + "/history" })
    expect(response.statusCode).toBe(503)
    expect(response.body).not.toMatch(/sqlite|history.db|database/i)
  })
})
