import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { choices, respond } from "../src/personal-assistant/agent.js"
import type { Document } from "../src/model-config/contract.js"

function provider(name: string, endpoint = "https://offline.invalid/v1"): Document["providers"][number] {
  return { id: randomUUID(), enabled: true, kind: "chat", name, endpoint, protocol: "openai",
    apiKey: "", engineId: "", models: [{ name, slot: "chat", preferred: false }] }
}
const catalog: Document = { version: 1, revision: 1, providers: [provider("main"), provider("backup")] }
const [main, backup] = choices(catalog)
function stream(content = "ok", finish: string | null = "stop") {
  const chunk = { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }] }
  return new Response("data: " + JSON.stringify(chunk) + "\n\n" + (finish ? "data: [DONE]\n\n" : ""))
}
const turn = (previewFetch: typeof fetch) => ({
  model: main!, fallback: backup!, previewFetch, signal: AbortSignal.timeout(20000),
  check() {}, text: "你好", providers: [], skills: [], delegates: [], memory: "", history: [], summary: "", readOnly: true,
})
it("distinguishes services with identical model names and shows aliases", () => {
  const a = provider("alpha"), b = provider("beta", "https://offline.invalid/v2")
  for (const p of [a, b]) Object.assign(p.models[0]!, { name: "same", alias: "通用" })
  const labels = choices({ ...catalog, providers: [a, b] }).map(m => m.label)
  expect(labels[0]).toContain("alpha")
  expect(labels[1]).toContain("beta")
  expect(labels.every(l => l.includes("通用") && l.includes("same"))).toBe(true)
})
it.each(["reset", "empty", "incomplete", "cut-frame", "network_error", "timeout"])("switches once after %s and drops partial replies", async failure => {
  const api = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    if (failure === "reset") throw Object.assign(Error("private"), { code: "ECONNRESET" })
    if (failure === "empty") return new Response("")
    if (failure === "cut-frame") return new Response('data: {"choices":[{"index":0,"delta":{"content":"part')
    if (failure === "timeout") throw Object.assign(Error("private"), { code: "ETIMEDOUT" })
    return stream("partial", failure === "incomplete" ? null : "network_error")
  }).mockImplementation(async () => stream())
  const out = await respond(turn(api))
  expect(out).toMatchObject({ text: "ok", fallbackLabel: backup!.label })
  expect(api.mock.calls.map(([, i]) => JSON.parse(String(i?.body)).model)).toEqual(["main", "backup"])
}, 25000)
it("does not retry an aborted inference or disclose transport details", async () => {
  const abort = new AbortController()
  const api = vi.fn<typeof fetch>().mockImplementation(async () => {
    abort.abort()
    throw Object.assign(Error("private"), { code: "ECONNRESET" })
  })
  await expect(respond({ ...turn(api), signal: abort.signal })).rejects.toThrow()
  expect(api).toHaveBeenCalledTimes(1)
}, 25000)
it.each(["api.deepseek.com", "api.moonshot.cn", "api.moonshot.ai"])("uses %s compatibility in the restricted worker", async host => {
  const p = provider("custom", "https://" + host + "/v1")
  p.models[0]!.reasoning = "high"
  const api = vi.fn<typeof fetch>().mockImplementation(async () => stream())
  await respond({ ...turn(api), model: choices({ ...catalog, providers: [p] })[0]! })
  const body = JSON.parse(String(api.mock.calls[0]![1]!.body))
  expect(body.max_tokens).toBe(4096)
  expect(body.max_completion_tokens).toBeUndefined()
  expect(body.store).toBeUndefined()
  if (host === "api.deepseek.com") expect(body.thinking).toEqual({ type: "enabled" })
  else expect(body.reasoning_effort).toBeUndefined()
}, 25000)

it("never loops through both providers on repeated transport failures", async () => {
  const api = vi.fn<typeof fetch>().mockRejectedValue(Object.assign(Error("private"), { code: "ECONNRESET" }))
  await expect(respond(turn(api))).rejects.toThrow("主用和备用")
  expect(api).toHaveBeenCalledTimes(2)
}, 25000)

it("rejects local-only endpoints before they become a primary or backup choice", () => {
  const urls = ["http://127.0.0.1:11434/v1", "https://127.0.0.1", "https://192.168.1.8", "https://example.invalid:444"]
  const all = [...catalog.providers, ...urls.map((url, i) => provider("local" + i, url))]
  expect(choices({ ...catalog, providers: all }).map(c => c.m.name)).toEqual(["main", "backup"])
})
