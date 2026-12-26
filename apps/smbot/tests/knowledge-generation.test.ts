import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { GenerationRouter, generationHandler, type GenerationOptions } from "../src/knowledge/generation.js"

const request = { model: "knowledge-generation", messages: [{ role: "user", content: "synthetic private passage" }] }
const ok = () => Response.json({ choices: [{ message: { content: "answer", reasoning_content: "private reasoning" }, finish_reason: "stop" }] })
const failure = (status: number, code: number, retry = "") => Response.json({ error: { code, message: "private detail (" + code + ")" } },
  { status, headers: { "Retry-After": retry } })
function setup(calls: Response[], overrides: Partial<GenerationOptions> = {}) {
  let now = 0
  const seen: Array<{ url: string; model: string; key: string }> = []
  const log: unknown[] = []
  const router = new GenerationRouter({ minimax: "synthetic-m", zhipu: "synthetic-z", now: () => now, log: event => log.push(event),
    wait: async ms => { now += ms },
    send: async (url, init) => {
      const body = JSON.parse(String(init.body))
      seen.push({ url: String(url), key: new Headers(init.headers).get("authorization")!, model: body.model })
      return calls.shift()!
    }, ...overrides })
  return { router, seen, log, advance: (ms: number) => { now += ms }, run: () => router.generate(request, new AbortController().signal) }
}
const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close() } })

describe("knowledge generation failover", () => {
  it("opens the exhausted plan, switches credentials, then recovers after cooldown", async () => {
    const { run, seen, log, advance } = setup([failure(429, 2056), ok(), ok(), ok()])
    const result = await run()
    expect(result.status).toBe(200)
    await run()
    advance(3600_000)
    await run()
    expect(seen.map(r => r.model)).toEqual(["MiniMax-M4", "glm-5.3-flash", "glm-5.3-flash", "MiniMax-M4"])
    expect(seen[1]).toMatchObject({ url: "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", key: "Bearer synthetic-z" })
    expect(JSON.stringify([result, log])).not.toMatch(/private|synthetic/)
  })
  it("honours Retry-After across calls and switches to the second GLM on a model throttle", async () => {
    const { run, seen, advance } = setup([failure(429, 2062, "140"), failure(429, 1302), ok(), ok(), ok()])
    await run()
    advance(80_000)
    await run()
    advance(70_000)
    await run()
    expect(seen.map(v => v.model)).toEqual(["MiniMax-M4", "glm-5.3-flash", "glm-5.4", "glm-5.3-flash", "MiniMax-M4"])
  })
  it("backs off once on transient errors, rejects empty output, and bounds attempts", async () => {
    const wait = vi.fn(async () => {})
    const { run, seen } = setup([failure(503, 500), Response.json({ choices: [] }), failure(502, 500), failure(504, 500)], { wait })
    expect((await run()).status).toBe(503)
    expect((await run()).status).toBe(503)
    expect(seen).toHaveLength(4)
    expect(wait).toHaveBeenCalledTimes(1)
  })
  it("does not replay policy rejections or bad input to other models", async () => {
    for (const code of [400, 403, 422]) {
      const { run, seen } = setup([failure(code, 1301)])
      expect((await run()).status).toBe(code)
      expect(seen).toHaveLength(1)
    }
  })
  it("stops provider-wide quota retries, never reports partial content as complete", async () => {
    const { run, seen } = setup([failure(429, 2056), failure(429, 1113)])
    expect((await run()).status).toBe(429)
    expect((await run()).status).toBe(429)
    expect(seen).toHaveLength(2)
    const truncated = Response.json({ choices: [{ message: { content: "unfinished" }, finish_reason: "length" }] })
    expect((await setup([truncated, ok()]).run()).status).toBe(200)
  })
  it("only sends one recovery probe while concurrent jobs continue on the fallback", async () => {
    let now = 0
    let primary = 0
    let finish!: (r: Response) => void
    const probe = new Promise<Response>(resolve => { finish = resolve })
    const { run } = setup([], { now: () => now, send: async url => {
      if (url.includes("minimaxi")) return ++primary === 1 ? failure(429, 2056) : probe
      return ok()
    } })
    await run()
    now = 1900_000
    const pending = run()
    expect((await run()).body).toMatchObject({ model: "glm-5.3-flash" })
    finish(ok())
    expect((await pending).body).toMatchObject({ model: "MiniMax-M4" })
    expect(primary).toBe(2)
  })
  it("handles provider failures inside successful HTTP envelopes and ignores redirects", async () => {
    const { run, seen } = setup([Response.json({ error: { message: "limit (2056)" } }), ok()])
    expect((await run()).body).toMatchObject({ model: "glm-5.3-flash" })
    expect(seen).toHaveLength(2)
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error")
      return ok()
    })
    expect((await setup([], { send }).run()).status).toBe(200)
  })
  it("queues concurrent wiki fan-out, dropping cancelled queued requests without sending them", async () => {
    let inFlight = 0
    let peak = 0
    let started = 0
    let release!: () => void
    const first = new Promise<void>(r => { release = r })
    const { router, run } = setup([], { send: async () => {
      started++
      peak = Math.max(peak, ++inFlight)
      await first
      inFlight--
      return ok()
    } })
    const jobs = [run(), run(), run(), run()]
    const cancel = new AbortController()
    const extra = router.generate(request, cancel.signal)
    cancel.abort()
    release()
    await expect(extra).rejects.toThrow()
    await Promise.all(jobs)
    expect(peak).toBe(2)
    expect(started).toBe(4)
  })
  it("waits for a short rate-limit window when all routes are cooling, without hammering an exhausted plan", async () => {
    const { run, seen } = setup([failure(429, 2056), failure(429, 1302), failure(429, 1302), ok()])
    expect((await run()).status).toBe(200)
    expect(seen.map(c => c.model)).toEqual(["MiniMax-M4", "glm-5.3-flash", "glm-5.4", "glm-5.3-flash"])
  })
  it("never accepts malformed or empty structured document summaries", async () => {
    const output = (content: string) => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] })
    const { router, seen } = setup([output('{"summary":"bad "quote""}'), output('{"summary":""}'), output('{"summary":"交付完成"}')])
    const profile = { ...request, messages: [{ role: "system", content: 'Return strict JSON only: "summary", "topics", "typical_question"' }, ...request.messages] }
    expect((await router.generate(profile, new AbortController().signal)).body).toMatchObject({ model: "glm-5.4" })
    expect(seen).toHaveLength(3)
  })
  it("cancels work when the caller leaves", async () => {
    const controller = new AbortController()
    const send = vi.fn(async () => { controller.abort(); throw Error("private") })
    const { router } = setup([], { send })
    await expect(router.generate(request, controller.signal)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
  })
  it("gates the only completion route and does not forward request credentials or model names", async () => {
    const { router, seen } = setup([ok()])
    const server = createServer(generationHandler(router, "synthetic-internal"))
    servers.push(server)
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const port = (server.address() as {port: number}).port
    const call = (value: object, token = "synthetic-internal", path = "/v1/chat/completions") =>
      fetch("http://127.0.0.1:" + port + path, { method: "POST", body: JSON.stringify(value), headers: { "Content-Type": "application/json", Authorization: "Bearer " + token } })
    expect((await call(request, "wrong")).status).toBe(401)
    expect((await call(request, "synthetic-internal", "/v1/anything")).status).toBe(404)
    expect((await call({ ...request, stream: true })).status).toBe(400)
    expect((await call({ ...request, model: "arbitrary" })).status).toBe(400)
    expect((await call(request)).status).toBe(200)
    expect(seen).toEqual([{ url: "https://api.minimaxi.com/v1/chat/completions", key: "Bearer synthetic-m", model: "MiniMax-M4" }])
  })
})
