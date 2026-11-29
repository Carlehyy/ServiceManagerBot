import Fastify from "fastify"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { clampThinkingLevel } from "@earendil-works/pi-ai"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { NullAgent } from "../src/agent/clients.js"
import { buildAgent } from "../src/agent/factory.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import {
  FakePiRuntime,
  K,
  KEY_MASK,
  PRESET_PROVIDER,
  SdkPiRuntime,
  allowedTools,
  ensureNoProxy,
  extensionNameFromPath,
  normalizeModelConfig,
  preparePiAgentDir,
  publicModelConfig,
  saveModelConfig,
  testProviderConnection,
  toPiModelsJson,
  writePiModelConfig,
  type ModelConfig,
} from "../src/agent/pi/index.js"
import {
  DEFAULT_REASONING_EFFORTS,
  DISCOVERY_UNSUPPORTED_REASON,
  THINKING_LEVELS,
  discoverProviderModels,
} from "../src/agent/pi/models.js"

const temps: string[] = []
const servers: Server[] = []
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "smbot-models-"))
  temps.push(d)
  return d
}
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)))
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SECRET = "sk-test-secret-1234"

function cfgFor(baseUrl: string, apiKey = SECRET): ModelConfig {
  return normalizeModelConfig({
    providers: [{ id: "local", name: "本地", baseUrl, api: "openai-completions", apiKey, models: [{ id: "m1", contextWindow: 400 * K, maxInput: 368 * K, maxOutput: 32 * K }] }],
    defaultModel: { provider: "local", model: "m1" },
  })
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = ""
    req.on("data", (c) => { s += String(c) })
    req.on("end", () => resolve(s))
  })
}

/** 极简 OpenAI 兼容服务：/models、非流式与流式 chat completions，并记录请求。modelsPayload 可覆盖 /models 返回。 */
async function fakeOpenAI(reply = "你好", modelsPayload?: unknown[]) {
  const calls: Array<{ url: string; auth: string; body: any }> = []
  const srv = createServer(async (req, res) => {
    const raw = await readBody(req)
    const body = raw ? JSON.parse(raw) : null
    calls.push({ url: req.url || "", auth: String(req.headers.authorization || ""), body })
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: modelsPayload ?? [{ id: "m1" }, { id: "m2" }] }))
      return
    }
    if (req.url?.endsWith("/chat/completions")) {
      if (String(req.headers.authorization) !== `Bearer ${SECRET}`) {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: `bad key ${req.headers.authorization}` }))
        return
      }
      if (!body?.stream) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }))
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      res.write(chunk({ role: "assistant", content: reply }, null))
      res.write(chunk({}, "stop"))
      res.end("data: [DONE]\n\n")
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
  servers.push(srv)
  const port = (srv.address() as { port: number }).port
  return { baseUrl: `http://127.0.0.1:${port}/v1`, calls }
}

/** 极简 Anthropic 兼容服务：原生 GET /v1/models（x-api-key / Bearer 鉴权，错误回显收到的密钥供脱敏断言）。 */
async function fakeAnthropic() {
  const calls: Array<{ url: string; key: string; auth: string; version: string }> = []
  const srv = createServer(async (req, res) => {
    calls.push({
      url: req.url || "",
      key: String(req.headers["x-api-key"] || ""),
      auth: String(req.headers.authorization || ""),
      version: String(req.headers["anthropic-version"] || ""),
    })
    if (req.url?.endsWith("/v1/models") || req.url?.endsWith("/models")) {
      const key = String(req.headers["x-api-key"] || "")
      const ok = key === SECRET || String(req.headers.authorization || "") === `Bearer ${SECRET}`
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: `bad key ${key || req.headers.authorization}` }))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [
        { type: "model", id: "claude-x", display_name: "Claude X" },
        { type: "model", id: "claude-y", display_name: "Claude Y" },
      ] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
  servers.push(srv)
  const port = (srv.address() as { port: number }).port
  return { baseUrl: `http://127.0.0.1:${port}`, calls }
}

describe("模型配置：规范化与生成 Pi models.json", () => {
  it("预置 provider 的 K 按 1024 换算；GLM-5.x 预置为推理模型（可配 max 档）", () => {
    const m = PRESET_PROVIDER.models.find((x) => x.id === "deepseek-v4.1-flash-1017")!
    expect(m).toMatchObject({ id: "deepseek-v4.1-flash-1017", contextWindow: 409600, maxInput: 376832, maxOutput: 32768, input: ["text"] })
    expect(m.reasoning).not.toBe(true)
    const glm = PRESET_PROVIDER.models.find((x) => x.id === "maas-glm-5.3-volcengine-codeagent")!
    expect(glm).toMatchObject({ reasoning: true, input: ["text"], defaultEffort: "medium", supportsReasoningEffort: true })
    expect(glm.reasoningEfforts).toEqual([...THINKING_LEVELS])
    expect(glm.reasoningEfforts).toContain("max")
    expect(PRESET_PROVIDER.models).toHaveLength(12)
    expect(PRESET_PROVIDER.baseUrl).toBe("http://10.76.241.71:31944/v1")
    expect(JSON.stringify(PRESET_PROVIDER)).not.toMatch(/apiKey/)
  })

  it("校验：非法 ID / 默认模型不在列表 / 最大输入超过上下文", () => {
    const base = { id: "p", baseUrl: "http://h/v1", api: "openai-completions", models: [{ id: "m", contextWindow: 10, maxInput: 5, maxOutput: 1 }] }
    expect(() => normalizeModelConfig({ providers: [{ ...base, id: "Bad ID" }] })).toThrow(/ID/)
    expect(() => normalizeModelConfig({ providers: [base], defaultModel: { provider: "p", model: "x" } })).toThrow(/默认模型/)
    expect(() => normalizeModelConfig({ providers: [{ ...base, models: [{ id: "m", contextWindow: 1, maxInput: 5, maxOutput: 1 }] }] })).toThrow(/最大输入/)
    expect(() => normalizeModelConfig({ providers: [{ ...base, api: "x" }] })).toThrow(/协议/)
  })

  it("校验与默认：input（至少含 text）、reasoning 开关、推理档位（含 max）、默认档位", () => {
    const base = { id: "p", baseUrl: "http://h/v1", api: "openai-completions" }
    const model = { id: "m", contextWindow: 100, maxInput: 90, maxOutput: 10 }
    expect(() => normalizeModelConfig({ providers: [{ ...base, models: [{ ...model, input: ["image"] }] }] })).toThrow(/输入类型必须至少包含 text/)
    expect(() => normalizeModelConfig({ providers: [{ ...base, models: [{ ...model, input: [] }] }] })).toThrow(/输入类型/)
    expect(() => normalizeModelConfig({ providers: [{ ...base, models: [{ ...model, reasoning: true, reasoningEfforts: ["ultra"] }] }] })).toThrow(/推理档位不合法/)
    expect(() => normalizeModelConfig({ providers: [{ ...base, models: [{ ...model, reasoning: true, reasoningEfforts: [] }] }] })).toThrow(/至少需要一个推理档位/)
    expect(() => normalizeModelConfig({ providers: [{ ...base, models: [{ ...model, reasoning: true, reasoningEfforts: ["low"], defaultEffort: "high" }] }] })).toThrow(/默认档位 high 不在可用推理档位里/)
    const ok = normalizeModelConfig({
      providers: [{ ...base, models: [{ ...model, input: ["text", "image"], reasoning: true, reasoningEfforts: ["off", "low", "max"], defaultEffort: "max" }] }],
    })
    expect(ok.providers[0]!.models[0]).toMatchObject({ input: ["text", "image"], reasoning: true, reasoningEfforts: ["off", "low", "max"], defaultEffort: "max" })
    // 旧配置（无 input/reasoning 字段）：input 默认 ["text"]，推理默认关闭
    const legacy = normalizeModelConfig({ providers: [{ ...base, models: [model] }] })
    expect(legacy.providers[0]!.models[0]!.input).toEqual(["text"])
    expect(legacy.providers[0]!.models[0]!.reasoning).toBeUndefined()
    // 打开推理但未给档位：默认全键空间（含 max），默认档位 medium
    const full = normalizeModelConfig({ providers: [{ ...base, models: [{ ...model, reasoning: true }] }] })
    expect(full.providers[0]!.models[0]!.reasoningEfforts).toEqual(DEFAULT_REASONING_EFFORTS)
    expect(full.providers[0]!.models[0]!.defaultEffort).toBe("medium")
  })

  it("toPiModelsJson 如实写出 input / reasoning / thinkingLevelMap / compat.supportsReasoningEffort", () => {
    const cfg = normalizeModelConfig({
      providers: [
        { id: "gw", baseUrl: "http://gw/v1", api: "openai-completions", models: [
          { id: "think", contextWindow: 1000, maxInput: 900, maxOutput: 100, input: ["text", "image"], reasoning: true, reasoningEfforts: ["off", "low", "high", "max"], defaultEffort: "max", supportsReasoningEffort: true },
          { id: "plain", contextWindow: 1000, maxInput: 900, maxOutput: 100 },
        ] },
        { id: "anth", baseUrl: "http://anth", api: "anthropic-messages", models: [
          { id: "claude", contextWindow: 1000, maxInput: 900, maxOutput: 100, reasoning: true, reasoningEfforts: ["low", "high", "max"], defaultEffort: "high", supportsReasoningEffort: true },
        ] },
      ],
    })
    const pi = toPiModelsJson(cfg) as { providers: Record<string, any> }
    const think = pi.providers.gw.models[0]
    expect(think).toMatchObject({ id: "think", reasoning: true, input: ["text", "image"], contextWindow: 900, maxTokens: 100 })
    // 未选中的档位写 null（Pi 视为不支持）；max 显式有键才算支持；off 不写键（Pi 不发推理参数即视为 off）
    expect(think.thinkingLevelMap).toEqual({ minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" })
    expect(think.compat).toEqual({ supportsReasoningEffort: true })
    expect(pi.providers.gw.models[1]).toMatchObject({ id: "plain", reasoning: false, input: ["text"] })
    expect(pi.providers.gw.models[1].thinkingLevelMap).toBeUndefined()
    expect(pi.providers.gw.models[1].compat).toBeUndefined()
    // compat 只对 openai-completions 生效
    expect(pi.providers.anth.models[0]).toMatchObject({ id: "claude", reasoning: true })
    expect(pi.providers.anth.models[0].compat).toBeUndefined()
    expect(pi.providers.anth.models[0].thinkingLevelMap).toEqual({ minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" })
    expect(JSON.stringify(pi)).not.toContain(SECRET)
  })

  it("Pi clampThinkingLevel 规则（sdk-runtime 沿用）：不支持时先向上取最近可用档，再向下取最高可用档", () => {
    const noReason = { reasoning: false }
    expect(clampThinkingLevel(noReason as never, "medium" as never)).toBe("off")
    const lowHigh = { reasoning: true, thinkingLevelMap: { low: "low", high: "high" } }
    expect(clampThinkingLevel(lowHigh as never, "max" as never)).toBe("high")
    expect(clampThinkingLevel(lowHigh as never, "off" as never)).toBe("off")
    const full = { reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } }
    expect(clampThinkingLevel(full as never, "max" as never)).toBe("max")
  })

  it("密钥只写：留空沿用旧值，clearKey 才清空；公开视图只给掩码", () => {
    const prev = cfgFor("http://h/v1")
    const kept = normalizeModelConfig({ ...prev, providers: [{ ...prev.providers[0], apiKey: "" }] }, prev)
    expect(kept.providers[0]!.apiKey).toBe(SECRET)
    const cleared = normalizeModelConfig({ ...prev, providers: [{ ...prev.providers[0], clearKey: true }] }, prev)
    expect(cleared.providers[0]!.apiKey).toBeUndefined()
    const pub = publicModelConfig(prev)
    expect(JSON.stringify(pub)).not.toContain(SECRET)
    expect(pub.providers[0]).toMatchObject({ apiKeySet: true, apiKeyMask: KEY_MASK })
  })

  it("Pi models.json 不含明文密钥，contextWindow 取最大输入；settings 只合并默认模型", () => {
    const cfg = cfgFor("http://h/v1")
    const pi = toPiModelsJson(cfg) as { providers: Record<string, any> }
    expect(JSON.stringify(pi)).not.toContain(SECRET)
    expect(pi.providers.local.apiKey).toBe("${SMBOT_PI_KEY_LOCAL}")
    expect(pi.providers.local.models[0]).toMatchObject({ id: "m1", contextWindow: 368 * K, maxTokens: 32 * K })
    const dir = tmp()
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ keep: 1 }))
    writePiModelConfig(dir, cfg)
    const settings = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8"))
    expect(settings).toEqual({ keep: 1, defaultProvider: "local", defaultModel: "m1" })
    expect(readFileSync(path.join(dir, "models.json"), "utf8")).not.toContain(SECRET)
  })

  it("NO_PROXY 写字面 IP，大小写两份都写", () => {
    const env: NodeJS.Dict<string> = { NO_PROXY: "localhost,10.0.0.0/8" }
    ensureNoProxy(["10.76.241.71"], env)
    expect(env.NO_PROXY).toBe("localhost,10.0.0.0/8,10.76.241.71")
    expect(env.no_proxy).toBe(env.NO_PROXY)
    ensureNoProxy(["10.76.241.71"], env)
    expect(env.NO_PROXY!.split(",").filter((x) => x === "10.76.241.71")).toHaveLength(1)
  })
})

describe("测试连接：直连不走代理，错误里不带密钥", () => {
  it("/models 与极小对话都成功，即使设置了不可达的 HTTP_PROXY", async () => {
    const { baseUrl } = await fakeOpenAI()
    const old = { h: process.env.HTTP_PROXY, s: process.env.HTTPS_PROXY }
    process.env.HTTP_PROXY = "http://127.0.0.1:9"
    process.env.HTTPS_PROXY = "http://127.0.0.1:9"
    try {
      const list = await testProviderConnection({ baseUrl, api: "openai-completions", apiKey: SECRET })
      expect(list).toMatchObject({ ok: true, models: ["m1", "m2"] })
      const chat = await testProviderConnection({ baseUrl, api: "openai-completions", apiKey: SECRET }, "m1")
      expect(chat).toMatchObject({ ok: true, reply: "OK" })
      const bad = await testProviderConnection({ baseUrl, api: "openai-completions", apiKey: "wrong-key-xyz" }, "m1")
      expect(bad.ok).toBe(false)
      expect(bad.status).toBe(401)
      expect(bad.error).not.toContain("wrong-key-xyz")
    } finally {
      if (old.h === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = old.h
      if (old.s === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = old.s
    }
  })
})

describe("拉取可用模型：结构化返回（供前端多选导入），非可询问协议明确说明", () => {
  it("openai-completions / openai-responses：带鉴权 GET {baseURL}/models，返回结构化可预填元数据", async () => {
    const { baseUrl, calls } = await fakeOpenAI("你好", [
      { id: "zzz-mini", display_name: "ZZZ Mini", context_length: 1060 * K, max_completion_tokens: 100 * K },
      { id: "glm-pro", display_name: "GLM Pro", context_length: 1060 * K, max_completion_tokens: 100 * K, input_modalities: ["text", "image"], supported_parameters: ["reasoning_effort"] },
      { object: "model" },
    ])
    const d = await discoverProviderModels({ baseUrl, api: "openai-completions", apiKey: SECRET })
    expect(d.ok).toBe(true)
    expect(d.discovered).toBe(true)
    expect(d.models.map((x) => x.id)).toEqual(["glm-pro", "zzz-mini"])
    expect(d.models[0]).toMatchObject({ id: "glm-pro", name: "GLM Pro", input: ["text", "image"], contextWindow: 1060 * K, maxInput: 960 * K, maxOutput: 100 * K, reasoning: true })
    expect(d.models[1]).toMatchObject({ id: "zzz-mini", name: "ZZZ Mini", input: ["text"] })
    expect(d.models[1]!.reasoning).toBeUndefined()
    const resp = await discoverProviderModels({ baseUrl, api: "openai-responses", apiKey: SECRET })
    expect(resp.discovered).toBe(true)
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls.every((c) => c.url.endsWith("/models") && c.auth === `Bearer ${SECRET}`)).toBe(true)
  })

  it("anthropic-messages：原生 GET /v1/models（x-api-key + anthropic-version），返回 display_name；baseUrl 已含 /v1 不重复拼", async () => {
    const { baseUrl, calls } = await fakeAnthropic()
    const d = await discoverProviderModels({ baseUrl, api: "anthropic-messages", apiKey: SECRET })
    expect(d).toMatchObject({ ok: true, discovered: true })
    expect(d.models).toEqual([{ id: "claude-x", name: "Claude X" }, { id: "claude-y", name: "Claude Y" }])
    expect(calls[0]!.url).toMatch(/\/v1\/models$/u)
    expect(calls[0]!.key).toBe(SECRET)
    expect(calls[0]!.version).toBe("2023-06-01")
    const again = await discoverProviderModels({ baseUrl: `${baseUrl}/v1`, api: "anthropic-messages", apiKey: SECRET })
    expect(again.discovered).toBe(true)
    expect(again.models.map((x) => x.id)).toEqual(["claude-x", "claude-y"])
  })

  it("google-generative-ai 等其余协议：不发任何请求，返回 discovered:false + 「该协议无法询问，需手工填写」", async () => {
    const { baseUrl, calls } = await fakeOpenAI()
    const before = calls.length
    const d = await discoverProviderModels({ baseUrl, api: "google-generative-ai", apiKey: SECRET })
    expect(d).toEqual({ ok: true, discovered: false, reason: DISCOVERY_UNSUPPORTED_REASON, models: [], latencyMs: 0 })
    expect(calls.length).toBe(before)
    expect(DISCOVERY_UNSUPPORTED_REASON).toBe("该协议无法询问，需手工填写")
  })

  it("拉取失败：错误信息不回显密钥", async () => {
    const { baseUrl } = await fakeAnthropic()
    const d = await discoverProviderModels({ baseUrl, api: "anthropic-messages", apiKey: "wrong-key-xyz" })
    expect(d.ok).toBe(false)
    expect(d.discovered).toBe(false)
    expect(d.reason).toBe("模型列表接口请求失败")
    expect(d.error).not.toContain("wrong-key-xyz")
  })
})

async function adminApp() {
  const base = tmp()
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({ bot_display_name: "服务经理Bot" }))
  const loader = new ConfigLoader(base)
  loader.load()
  const agentDir = path.join(base, "pi-agent")
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base, loader, token: "test-token-value", env: { SMBOT_PI_AGENT_DIR: agentDir },
    ports: { host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
  })
  return { app, base, agentDir }
}

describe("admin 模型配置 API", () => {
  const auth = { authorization: "Bearer test-token-value", "content-type": "application/json" }

  it("需要登录；保存后密钥不回显、Pi 目录已生成；留空保存不丢密钥", async () => {
    const { app, base, agentDir } = await adminApp()
    expect((await app.inject({ method: "GET", url: "/api/admin/models" })).statusCode).toBe(401)
    expect((await app.inject({ method: "PUT", url: "/api/admin/models", payload: {} })).statusCode).toBe(401)

    const empty = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(empty.json().config.providers).toEqual([])
    expect(empty.json().preset.provider.models).toHaveLength(12)

    const put = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: cfgFor("http://10.76.241.71:31944/v1") })
    expect(put.statusCode).toBe(200)
    expect(put.body).not.toContain(SECRET)
    const got = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(got.body).not.toContain(SECRET)
    expect(got.json().config.providers[0].apiKeySet).toBe(true)
    expect(existsSync(path.join(agentDir, "models.json"))).toBe(true)
    expect(readFileSync(path.join(agentDir, "models.json"), "utf8")).not.toContain(SECRET)

    const again = got.json().config
    const put2 = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { providers: again.providers, defaultModel: again.defaultModel } })
    expect(put2.statusCode).toBe(200)
    const stored = JSON.parse(readFileSync(path.join(base, "eabot_config", "smbot_models.json"), "utf8"))
    expect(stored.providers[0].apiKey).toBe(SECRET)

    const bad = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { providers: [{ id: "x", baseUrl: "ftp://a", api: "openai-completions", models: [] }] } })
    expect(bad.statusCode).toBe(400)
    await app.close()
  })

  it("测试连接用已存密钥（请求体不带 apiKey）", async () => {
    const { baseUrl, calls } = await fakeOpenAI()
    const { app, base } = await adminApp()
    saveModelConfig(base, cfgFor(baseUrl))
    const r = await app.inject({ method: "POST", url: "/api/admin/models/test", headers: auth, payload: { providerId: "local", model: "m1" } })
    expect(r.json().result).toMatchObject({ ok: true, reply: "OK" })
    expect(calls.at(-1)!.auth).toBe(`Bearer ${SECRET}`)
    expect(r.body).not.toContain(SECRET)
    await app.close()
  })

  it("拉取可用模型：需要登录；用已存密钥结构化返回；密钥不回显；非可询问协议说明需手工填写", async () => {
    const { baseUrl, calls } = await fakeOpenAI("你好", [
      { id: "glm-5.3", display_name: "GLM-5.3", context_length: 1060 * K, max_completion_tokens: 100 * K, supported_parameters: ["reasoning_effort"] },
      { id: "deepseek-v4" },
    ])
    const { app, base } = await adminApp()
    expect((await app.inject({ method: "POST", url: "/api/admin/models/discover", payload: { providerId: "local" } })).statusCode).toBe(401)
    saveModelConfig(base, cfgFor(baseUrl))
    const r = await app.inject({ method: "POST", url: "/api/admin/models/discover", headers: auth, payload: { providerId: "local" } })
    expect(r.statusCode).toBe(200)
    const discovery = r.json().discovery
    expect(discovery).toMatchObject({ ok: true, discovered: true })
    expect(discovery.models.map((x: any) => x.id)).toEqual(["deepseek-v4", "glm-5.3"])
    expect(discovery.models[1]).toMatchObject({ id: "glm-5.3", name: "GLM-5.3", contextWindow: 1060 * K, maxOutput: 100 * K, reasoning: true })
    expect(r.body).not.toContain(SECRET)
    expect(calls.at(-1)!.url.endsWith("/models")).toBe(true)
    expect(calls.at(-1)!.auth).toBe(`Bearer ${SECRET}`)
    // google-generative-ai 等其余协议：discovered:false + 中文说明，不发请求
    saveModelConfig(base, normalizeModelConfig({
      providers: [{ id: "g", name: "g", baseUrl, api: "google-generative-ai", models: [{ id: "gm", contextWindow: 100 * K, maxInput: 90 * K, maxOutput: 10 * K }] }],
    }))
    const before = calls.length
    const g = await app.inject({ method: "POST", url: "/api/admin/models/discover", headers: auth, payload: { providerId: "g" } })
    expect(g.json().discovery).toMatchObject({ ok: true, discovered: false, reason: DISCOVERY_UNSUPPORTED_REASON, models: [] })
    expect(calls.length).toBe(before)
    await app.close()
  })
})

describe("新建会话 thinkingLevel：读配置并按模型能力 clamp（fake SDK，不发任何网络请求）", () => {
  function stubExtension(root: string): string {
    const dir = path.join(root, "ext-src")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-permission-system", version: "0.8.0" }))
    writeFileSync(path.join(dir, "index.ts"), "export default function () {}\n")
    return dir
  }

  it("配置档位传到 createAgentSession；模型不支持所选档位时按 Pi 规则 clamp；未开推理为 off", async () => {
    const captured: Array<Record<string, unknown>> = []
    // 逐次改写 fake getModel 返回的模型（模拟 Pi 侧把 max 收窄掉的网关），验证 sdk-runtime 自己的 clamp。
    const modelOverrides: Array<(m: Record<string, unknown>) => Record<string, unknown>> = []
    vi.resetModules()
    vi.doMock("@earendil-works/pi-coding-agent", () => {
      const stubTool = (name: string) => ({ name, label: name, description: name, parameters: {}, execute: async () => ({}) })
      return {
        ModelRuntime: {
          create: async (opts: { modelsPath: string }) => ({
            setRuntimeApiKey: async () => {},
            removeRuntimeApiKey: async () => {},
            reloadConfig: async () => {},
            getModel: (provider: string, id: string) => {
              const j = JSON.parse(readFileSync(opts.modelsPath, "utf8")) as { providers?: Record<string, { models?: Array<Record<string, unknown>> }> }
              let m = j.providers?.[provider]?.models?.find((x) => x.id === id)
              if (m) for (const f of modelOverrides) m = f({ ...m })
              return m
            },
          }),
        },
        SettingsManager: { inMemory: () => ({}) },
        SessionManager: { inMemory: () => ({}) },
        DefaultResourceLoader: class {
          private o: { agentDir: string }
          constructor(o: { agentDir: string }) { this.o = o }
          async reload() {}
          getExtensions() {
            return { errors: [], extensions: [{ resolvedPath: path.join(this.o.agentDir, "extensions", "pi-permission-system", "index.ts") }] }
          }
        },
        createAgentSession: async (options: Record<string, unknown>) => {
          captured.push(options)
          return {
            session: {
              sessionId: `s-${captured.length}`,
              getActiveToolNames: () => [],
              prompt: async () => {},
              getLastAssistantText: () => "",
              dispose() {},
              async abort() {},
            },
          }
        },
        createReadToolDefinition: () => stubTool("read"),
        createWriteToolDefinition: () => stubTool("write"),
        createEditToolDefinition: () => stubTool("edit"),
        createGrepToolDefinition: () => stubTool("grep"),
        createFindToolDefinition: () => stubTool("find"),
        createLsToolDefinition: () => stubTool("ls"),
        createBashToolDefinition: () => stubTool("bash"),
      }
    })
    try {
      const { SdkPiRuntime: SdkMock } = await import("../src/agent/pi/sdk-runtime.js")
      const root = tmp()
      const cfg = normalizeModelConfig({
        providers: [{
          id: "local", name: "本地", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: SECRET,
          models: [
            { id: "think", contextWindow: 1000, maxInput: 900, maxOutput: 100, reasoning: true, reasoningEfforts: ["off", "low", "medium", "high", "xhigh", "max"], defaultEffort: "max" },
            { id: "plain", contextWindow: 1000, maxInput: 900, maxOutput: 100 },
          ],
        }],
        defaultModel: { provider: "local", model: "think" },
      })
      const env = preparePiAgentDir({ agentDir: path.join(root, "pi-agent"), cwd: root, extensionSourceDir: stubExtension(root) })
      // 1) 配置档位 max 原样传到 createAgentSession（不再写死 off）
      const rt = new SdkMock({ cwd: root, loadModels: () => cfg, tools: ["read"], skipPolicyExclude: true })
      await rt.start(env)
      await rt.createSession({ convKey: "k1", requesterId: "h00914276", kind: "chat" })
      expect(captured[0]!.thinkingLevel).toBe("max")
      expect(captured[0]!.model).toMatchObject({ id: "think" })
      // 2) 模型能力不含 max（Pi 侧收窄）：clamp 到可支持的最高档 high
      modelOverrides.push((m) => (m.id === "think" ? { ...m, thinkingLevelMap: { low: "low", high: "high" } } : m))
      await rt.createSession({ convKey: "k2", requesterId: "h00914276", kind: "chat" })
      expect(captured[1]!.thinkingLevel).toBe("high")
      // 3) 默认模型未开推理：传 off（Pi 不发推理参数）
      modelOverrides.length = 0
      const rt2 = new SdkMock({ cwd: root, loadModels: () => ({ ...cfg, defaultModel: { provider: "local", model: "plain" } }), tools: ["read"], skipPolicyExclude: true })
      await rt2.start(env)
      await rt2.createSession({ convKey: "k3", requesterId: "h00914276", kind: "chat" })
      expect(captured[2]!.thinkingLevel).toBe("off")
      expect(captured[2]!.model).toMatchObject({ id: "plain" })
      rt.close()
      rt2.close()
    } finally {
      vi.doUnmock("@earendil-works/pi-coding-agent")
      vi.resetModules()
    }
  })
})

describe("后端选择：Pi 接替 CodeAgent", () => {
  function stubExtension(root: string): string {
    const dir = path.join(root, "ext-src")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-permission-system", version: "0.8.0" }))
    writeFileSync(path.join(dir, "index.ts"), "export default function () {}\n")
    return dir
  }
  const base = { store: null, callbackPort: 14081 }

  it("默认与 sdk / print 映射到 Pi；权限门失败返回 NullAgent，不回落 CodeAgent", () => {
    for (const backend of [undefined, "sdk", "print", "pi"]) {
      const root = tmp()
      const a = buildAgent({ ...base, baseDir: root, config: { ...(backend ? { agent_backend: backend } : {}), codeagent: path.join(root, "codeagent.exe") }, env: {}, exists: () => true, runner: async () => "ok" })
      expect(a).toBeInstanceOf(NullAgent)
      expect(a.backend).toBe("none")
    }
  })

  it("sdk 旧配置 + 权限门通过 → PiAgent；codeagent 显式回退才走 -p", async () => {
    const root = tmp()
    const pi = buildAgent({ ...base, baseDir: root, config: { agent_backend: "sdk" }, env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") }, piRuntime: new FakePiRuntime(), piExtensionSourceDir: stubExtension(root) })
    expect(pi.backend).toBe("pi")
    const ca = buildAgent({ ...base, baseDir: root, config: { codeagent: path.join(root, "codeagent.exe") }, env: { SMBOT_AGENT_BACKEND: "codeagent" }, exists: () => true, runner: async () => "ok" })
    expect(ca.backend).toBe("print")
  })

  it("工具白名单：只读工具中策略允许的，bash/write 不在内", () => {
    const root = tmp()
    const env = preparePiAgentDir({ agentDir: path.join(root, "a"), cwd: root, extensionSourceDir: stubExtension(root) })
    expect(allowedTools(env)).toEqual(["read", "grep", "find", "ls"])
    expect(allowedTools(env, ["read", "bash", "write", "edit"])).toEqual(["read"])
    expect(extensionNameFromPath(env.agentDir, path.join(env.agentDir, "extensions", "pi-permission-system", "index.ts"))).toBe("pi-permission-system")
    expect(extensionNameFromPath(env.agentDir, path.join(root, ".pi", "extensions", "x", "index.ts"))).toBe("")
  })
})

const REAL_EXT = path.resolve("node_modules", "pi-permission-system")
const REAL_SDK = path.resolve("node_modules", "@earendil-works", "pi-coding-agent")
const hasReal = existsSync(path.join(REAL_EXT, "package.json")) && existsSync(path.join(REAL_SDK, "package.json"))

describe.skipIf(!hasReal)("真实 Pi SDK + 真实 pi-permission-system@0.8.0（本地假模型服务）", () => {
  it("默认后端走 Pi：权限扩展已加载、用后台默认模型对话、管理员会话只读工具、游客零工具", async () => {
    const { baseUrl, calls } = await fakeOpenAI("你好")
    const root = tmp()
    saveModelConfig(root, cfgFor(baseUrl))
    const agent = buildAgent({ store: null, callbackPort: 14081, baseDir: root, config: {}, env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") }, piExtensionSourceDir: REAL_EXT })
    expect(agent.backend).toBe("pi")
    const res = await agent.ask("请回复你好", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 30, requesterId: "h00914276", role: "admin" })
    expect(res.text).toBe("你好")
    expect(res.ok).toBe(true)
    const chat = calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!
    expect(chat.body.model).toBe("m1")
    expect(chat.auth).toBe(`Bearer ${SECRET}`)
    const toolNames = (chat.body.tools ?? []).map((t: any) => t.function?.name)
    expect(toolNames).toContain("read")
    expect(toolNames).not.toContain("bash")
    expect(toolNames).not.toContain("agent")
    expect(toolNames).not.toContain("task")
    // 管理员可写自己的工作区（平台路径门收紧到个人工作区）
    expect(toolNames).toContain("write")
    expect(toolNames).toContain("edit")
    // 未传角色（缺省=fail-closed 游客）：零文件系统工具，模型拿不到任何工具
    const guest = await agent.ask("请回复你好", { chatKey: "chat|dm_z00100002|public|main", timeoutSec: 30, requesterId: "z00100002" })
    expect(guest.ok).toBe(true)
    const guestChat = calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!
    expect((guestChat.body.tools ?? []).map((t: any) => t.function?.name)).toEqual([])
    agent.close()
  }, 60_000)

  it("配置的推理档位（含 max）经 thinkingLevel 下发到网关请求 reasoning_effort", async () => {
    const { baseUrl, calls } = await fakeOpenAI("好")
    const root = tmp()
    const cfg = normalizeModelConfig({
      providers: [{
        id: "local", name: "本地", baseUrl, api: "openai-completions", apiKey: SECRET,
        models: [{ id: "m1", contextWindow: 400 * K, maxInput: 368 * K, maxOutput: 32 * K, reasoning: true, defaultEffort: "max", supportsReasoningEffort: true }],
      }],
      defaultModel: { provider: "local", model: "m1" },
    })
    saveModelConfig(root, cfg)
    const agent = buildAgent({ store: null, callbackPort: 14081, baseDir: root, config: {}, env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") }, piExtensionSourceDir: REAL_EXT })
    expect(agent.backend).toBe("pi")
    const res = await agent.ask("请回复好", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 60, requesterId: "h00914276", role: "admin" })
    expect(res.ok).toBe(true)
    expect(res.text).toBe("好")
    const chat = calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!
    expect(chat.body.model).toBe("m1")
    expect(chat.body.reasoning_effort).toBe("max")
    agent.close()
  }, 60_000)

  it("即使平台侧故意放入 bash，权限扩展也会在 agent 启动前剔除", async () => {
    const { baseUrl, calls } = await fakeOpenAI("好")
    const root = tmp()
    const env = preparePiAgentDir({ agentDir: path.join(root, "pi-agent"), cwd: root, extensionSourceDir: REAL_EXT })
    const rt = new SdkPiRuntime({ cwd: root, loadModels: () => cfgFor(baseUrl), tools: ["read", "bash"], skipPolicyExclude: true })
    await rt.start(env)
    expect(rt.loadedExtensions()).toEqual(["pi-permission-system"])
    const sid = await rt.createSession({ convKey: "k", requesterId: "h00914276", kind: "chat" })
    expect(rt.activeTools(sid)).toContain("bash")
    const r = await rt.prompt(sid, "hi", { timeoutSec: 30, requesterId: "h00914276" })
    expect(r).toMatchObject({ accepted: true, text: "好" })
    expect(rt.activeTools(sid)).not.toContain("bash")
    const sent = (calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!.body.tools ?? []).map((t: any) => t.function?.name)
    expect(sent).not.toContain("bash")
    rt.close()
  }, 60_000)

  it("未设置默认模型：拒绝该次请求，不回落", async () => {
    const root = tmp()
    const agent = buildAgent({ store: null, callbackPort: 14081, baseDir: root, config: {}, env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") }, piExtensionSourceDir: REAL_EXT })
    const res = await agent.ask("hi", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 10 })
    expect(res.ok).toBe(false)
    expect(res.error).toBe("pi_model_not_configured")
    agent.close()
  }, 60_000)
})
