import Fastify from "fastify"
import { createHash } from "node:crypto"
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
  ModelConfigError,
  PRESET_DEFAULT_MODEL,
  PRESET_PROVIDER,
  SdkPiRuntime,
  allowedTools,
  ensureNoProxy,
  ensurePresetModelConfig,
  extensionNameFromPath,
  modelConfigPath,
  modelConfigRevision,
  normalizeModelConfig,
  preparePiAgentDir,
  presetModelConfig,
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

async function adminApp(opts: { agentDirFile?: boolean } = {}) {
  const base = tmp()
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({ bot_display_name: "服务经理Bot" }))
  const loader = new ConfigLoader(base)
  loader.load()
  const agentDir = path.join(base, "pi-agent")
  // 用普通文件占住 agentDir：mkdir/write 必失败，用来模拟 Pi 目录不可写。
  if (opts.agentDirFile) writeFileSync(agentDir, "not a directory")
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

    // GET 会自动把空配置预置为内网模型（页面不再有「导入预置模型」按钮）。
    const empty = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(empty.statusCode).toBe(200)
    expect(empty.json().config.providers).toHaveLength(1)
    expect(empty.json().config.providers[0]).toMatchObject({ id: PRESET_PROVIDER.id, apiKeySet: false })
    expect(empty.json().config.providers[0].models).toHaveLength(12)
    expect(empty.json().config.defaultModel).toEqual(PRESET_DEFAULT_MODEL)
    expect(empty.json().revision).toMatch(/^[0-9a-f]{16}$/u)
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

// ---------------------------------------------------------------------------
// SMBOT 模型配置 UX：revision 乐观锁 / previousId 密钥继承 / 空配置自动预置 / Pi 幂等写入
// ---------------------------------------------------------------------------

function configFile(base: string): string {
  return path.join(base, "eabot_config", "smbot_models.json")
}

function sha16(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 16)
}

describe("模型配置 revision：内容哈希（GET/PUT 乐观锁基础）", () => {
  it("缺失为 empty；保存后是 16 位 hex；字节变化 revision 变化；非法 JSON 仍按原字节算", () => {
    const base = tmp()
    expect(modelConfigRevision(base)).toBe("empty")
    saveModelConfig(base, cfgFor("http://h/v1"))
    const first = modelConfigRevision(base)
    expect(first).toMatch(/^[0-9a-f]{16}$/u)
    expect(first).toBe(sha16(readFileSync(configFile(base))))
    // 只要字节变化（哪怕只多一个换行）revision 就变
    writeFileSync(configFile(base), readFileSync(configFile(base), "utf8") + "\n")
    const second = modelConfigRevision(base)
    expect(second).not.toBe(first)
    expect(second).toBe(sha16(readFileSync(configFile(base))))
    // 损坏的 JSON 也算哈希（读取不抛错，供 409 冲突响应带最新 revision）
    writeFileSync(configFile(base), "{bad json")
    expect(modelConfigRevision(base)).toBe(sha16(readFileSync(configFile(base))))
  })
})

describe("provider 改名：previousId 继承密钥，且不落盘/不回显", () => {
  function baseCfg(): ModelConfig {
    return normalizeModelConfig({
      providers: [{ id: "old", name: "旧", baseUrl: "http://h/v1", api: "openai-completions", apiKey: SECRET, models: [{ id: "m1", contextWindow: 400 * K, maxInput: 368 * K, maxOutput: 32 * K }] }],
      defaultModel: { provider: "old", model: "m1" },
    })
  }
  function renameBody(prev: ModelConfig, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      providers: [{ ...prev.providers[0], id: "new", name: "新", apiKey: "", previousId: "old", ...extra }],
      defaultModel: { provider: "new", model: "m1" },
    }
  }

  it("改名带 previousId：密钥继承、公开视图 apiKeySet=true；落盘无 previousId，公开响应与 Pi models.json 不显明文密钥", () => {
    const prev = baseCfg()
    const cfg = normalizeModelConfig(renameBody(prev), prev)
    expect(cfg.providers[0]!.id).toBe("new")
    expect(cfg.providers[0]!.apiKey).toBe(SECRET)
    expect(JSON.stringify(cfg)).not.toContain("previousId")
    const pub = publicModelConfig(cfg)
    expect(JSON.stringify(pub)).not.toContain(SECRET)
    expect(pub.providers[0]).toMatchObject({ id: "new", apiKeySet: true, apiKeyMask: KEY_MASK })
    const pi = toPiModelsJson(cfg) as { providers: Record<string, any> }
    expect(pi.providers.new.apiKey).toBe("${SMBOT_PI_KEY_NEW}")
    expect(pi.providers.old).toBeUndefined()
    // 模拟 API 保存后的落盘内容：不含 previousId（密钥按现有设计仍存平台文件，仅 Pi 侧走环境变量）
    const base = tmp()
    saveModelConfig(base, cfg)
    const onDisk = readFileSync(configFile(base), "utf8")
    expect(onDisk).not.toContain("previousId")
  })

  it("id 精确匹配优先于 previousId；clearKey 优先于 previousId 继承", () => {
    const prev = baseCfg()
    const same = normalizeModelConfig({ providers: [{ ...prev.providers[0], apiKey: "", previousId: "ghost" }], defaultModel: { provider: "old", model: "m1" } }, prev)
    expect(same.providers[0]!.apiKey).toBe(SECRET)
    const cleared = normalizeModelConfig(renameBody(prev, { clearKey: true }), prev)
    expect(cleared.providers[0]!.apiKey).toBeUndefined()
  })

  it("改名不带 previousId：旧密钥不跟过去（用户需重新填）", () => {
    const prev = baseCfg()
    const cfg = normalizeModelConfig({ providers: [{ ...prev.providers[0], id: "new", name: "新", apiKey: "" }], defaultModel: { provider: "new", model: "m1" } }, prev)
    expect(cfg.providers[0]!.apiKey).toBeUndefined()
  })
})

describe("空配置自动预置（替代「导入预置模型」）", () => {
  it("缺失/空文件/纯空白/空对象/合法空 providers 都预置 12 个模型 + 默认模型，第二次调用不再写", () => {
    const kinds = ["missing", "zero", "blank", "emptyObject", "emptyProviders"] as const
    for (const kind of kinds) {
      const base = tmp()
      mkdirSync(path.join(base, "eabot_config"), { recursive: true })
      const file = configFile(base)
      if (kind === "zero") writeFileSync(file, "")
      if (kind === "blank") writeFileSync(file, "  \n\t\n")
      if (kind === "emptyObject") writeFileSync(file, "{}")
      if (kind === "emptyProviders") writeFileSync(file, JSON.stringify({ providers: [], defaultModel: null }))
      const first = ensurePresetModelConfig(base)
      expect(first.seeded, kind).toBe(true)
      expect(first.config.providers).toHaveLength(1)
      expect(first.config.providers[0]).toMatchObject({ id: PRESET_PROVIDER.id, name: PRESET_PROVIDER.name, baseUrl: PRESET_PROVIDER.baseUrl, api: PRESET_PROVIDER.api })
      expect(first.config.providers[0]!.models).toHaveLength(12)
      expect(first.config.providers[0]!.apiKey).toBeUndefined()
      expect(first.config.defaultModel).toEqual(PRESET_DEFAULT_MODEL)
      const bytes = readFileSync(file)
      const onDisk = JSON.parse(bytes.toString("utf8"))
      expect(onDisk.providers[0].models).toHaveLength(12)
      expect(onDisk.defaultModel).toEqual(PRESET_DEFAULT_MODEL)
      // 幂等：第二次 seeded=false 且字节完全不变
      const second = ensurePresetModelConfig(base)
      expect(second.seeded, kind).toBe(false)
      expect(readFileSync(file).equals(bytes), kind).toBe(true)
    }
  })

  it("已有自定义 provider：原样返回，绝不覆盖", () => {
    const base = tmp()
    const custom = normalizeModelConfig({
      providers: [{ id: "corp", name: "公司", baseUrl: "https://h/v1", api: "openai-completions", apiKey: SECRET, models: [{ id: "x", contextWindow: 1000, maxInput: 900, maxOutput: 100 }] }],
      defaultModel: { provider: "corp", model: "x" },
    })
    saveModelConfig(base, custom)
    const bytes = readFileSync(configFile(base))
    const r = ensurePresetModelConfig(base)
    expect(r.seeded).toBe(false)
    expect(r.config.providers.map((p) => p.id)).toEqual(["corp"])
    expect(r.config.providers[0]!.apiKey).toBe(SECRET)
    expect(readFileSync(configFile(base)).equals(bytes)).toBe(true)
  })

  it("非法 JSON / 顶层结构 / schema：抛错且文件字节不变（损坏配置不覆盖）", () => {
    const badList = [
      "{bad",
      JSON.stringify({ providers: [{ id: "x" }] }),
      // 顶层结构错误：providers 非数组 / 顶层是数组 / 字段拼错 / 顶层是 null
      JSON.stringify({ providers: "garbage" }),
      JSON.stringify([{ id: "corp" }]),
      JSON.stringify({ provider: [{ id: "corp", baseUrl: "https://h/v1", api: "openai-completions", models: [] }] }),
      JSON.stringify({ defaultModel: null }),
      "null",
    ]
    for (const bad of badList) {
      const base = tmp()
      mkdirSync(path.join(base, "eabot_config"), { recursive: true })
      writeFileSync(configFile(base), bad)
      expect(() => ensurePresetModelConfig(base), bad).toThrow(ModelConfigError)
      expect(readFileSync(configFile(base), "utf8"), bad).toBe(bad)
    }
  })

  it("presetModelConfig 是深拷贝：改返回值不污染 PRESET_PROVIDER / PRESET_DEFAULT_MODEL", () => {
    const preset = presetModelConfig()
    preset.providers[0]!.models[0]!.id = "mutated"
    preset.defaultModel!.model = "mutated"
    expect(PRESET_PROVIDER.models[0]!.id).not.toBe("mutated")
    expect(PRESET_DEFAULT_MODEL.model).not.toBe("mutated")
  })
})

describe("Pi 写入幂等（5s 同步器不刷 mtime）", () => {
  it("内容不变时 changed=false 且不改写文件；settings 其它键保留", () => {
    const dir = tmp()
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ keep: 1 }))
    const cfg = cfgFor("http://h/v1")
    const first = writePiModelConfig(dir, cfg)
    expect(first.changed).toBe(true)
    expect(JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8"))).toEqual({ keep: 1, defaultProvider: "local", defaultModel: "m1" })
    const modelsPath = path.join(dir, "models.json")
    const settingsPath = path.join(dir, "settings.json")
    const modelsBytes = readFileSync(modelsPath)
    const settingsBytes = readFileSync(settingsPath)
    const second = writePiModelConfig(dir, cfg)
    expect(second.changed).toBe(false)
    expect(readFileSync(modelsPath).equals(modelsBytes)).toBe(true)
    expect(readFileSync(settingsPath).equals(settingsBytes)).toBe(true)
    // 内容真的变了才 changed=true
    const cfg2 = normalizeModelConfig({ providers: [{ ...cfg.providers[0] }], defaultModel: { provider: "local", model: "m1" } })
    expect(writePiModelConfig(dir, cfg2).changed).toBe(false)
  })
})

describe("admin 模型配置 API：revision 乐观锁 / 损坏配置 / previousId 改名", () => {
  const auth = { authorization: "Bearer test-token-value", "content-type": "application/json" }

  it("GET revision 是文件内容哈希；PUT 带旧 revision 409 不写盘，带最新 revision 成功并返回新 revision", async () => {
    const { app, base } = await adminApp()
    const g = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(g.statusCode).toBe(200)
    const rev = g.json().revision
    expect(rev).toBe(modelConfigRevision(base))
    expect(rev).toBe(sha16(readFileSync(configFile(base))))
    const bytes = readFileSync(configFile(base))

    // 外部/自动预置改动（哪怕只多一个换行）→ 旧 revision 过期
    writeFileSync(configFile(base), bytes.toString("utf8") + "\n")
    const changedRev = modelConfigRevision(base)
    expect(changedRev).not.toBe(rev)
    const stale = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { ...cfgFor("http://10.0.0.9/v1"), expectedRevision: rev } })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ ok: false, code: "models_revision_conflict", revision: changedRev, error: "配置已被其他窗口或自动预置更新，请刷新后重试" })
    expect(stale.json().config.providers[0]).toMatchObject({ id: PRESET_PROVIDER.id, apiKeySet: false })
    expect(readFileSync(configFile(base), "utf8")).toBe(bytes.toString("utf8") + "\n")

    // 用最新 revision 保存成功；revision 随内容变化，且响应不含密钥
    const ok = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { ...cfgFor("http://10.0.0.9/v1"), expectedRevision: changedRev } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().revision).toBe(modelConfigRevision(base))
    expect(ok.json().revision).not.toBe(changedRev)
    expect(ok.body).not.toContain(SECRET)
    expect(ok.json().config.providers[0]).toMatchObject({ id: "local", apiKeySet: true })
    expect(ok.json().pi.ok).toBe(true)

    // 老客户端不带 expectedRevision 仍可保存（向后兼容）；空字符串表示页面还没拿到 revision → 按不匹配 409，且不写盘。
    const legacy = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: cfgFor("http://10.0.0.10/v1") })
    expect(legacy.statusCode).toBe(200)
    const beforeBlank = readFileSync(configFile(base))
    const blank = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { ...cfgFor("http://10.0.0.11/v1"), expectedRevision: "" } })
    expect(blank.statusCode).toBe(409)
    expect(blank.json()).toMatchObject({ ok: false, code: "models_revision_conflict" })
    expect(readFileSync(configFile(base)).equals(beforeBlank)).toBe(true)
    await app.close()
  })

  it("GET 只读不写 Pi；agentDir 被普通文件占用时 GET 仍 200 且 config/revision 正常", async () => {
    const { app, base, agentDir } = await adminApp({ agentDirFile: true })
    const g = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(g.statusCode).toBe(200)
    expect(g.json().config.providers[0]).toMatchObject({ id: PRESET_PROVIDER.id })
    expect(g.json().revision).toBe(modelConfigRevision(base))
    expect(g.json().paths.agentDir).toBe(agentDir)
    // GET 只读：Pi 目录没有被动过（agentDir 仍是那个普通文件）
    expect(existsSync(path.join(agentDir, "models.json"))).toBe(false)
    expect(existsSync(path.join(agentDir, "settings.json"))).toBe(false)
    await app.close()
  })

  it("平台写成功、Pi 写失败：PUT 仍 200（pi.ok=false + error），平台配置已保存且 revision 更新", async () => {
    const { app, base, agentDir } = await adminApp({ agentDirFile: true })
    const g = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    const put = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { ...cfgFor("http://10.0.0.9/v1"), expectedRevision: g.json().revision } })
    expect(put.statusCode).toBe(200)
    expect(put.json().ok).toBe(true)
    expect(put.json().pi.ok).toBe(false)
    expect(put.json().pi.error).toContain("Pi 同步失败")
    expect(put.json().pi.error).toContain(agentDir)
    expect(put.json().syncError).toContain("Pi 同步失败")
    expect(put.json().syncError).toContain(agentDir)
    expect(put.json().revision).toBe(modelConfigRevision(base))
    expect(put.json().revision).not.toBe(g.json().revision)
    expect(put.json().config.providers[0]).toMatchObject({ id: "local", apiKeySet: true })
    // 平台配置（唯一事实源）已经保存成功，Pi 由 5s 同步器稍后重试
    const stored = JSON.parse(readFileSync(configFile(base), "utf8"))
    expect(stored.providers[0].id).toBe("local")
    await app.close()
  })

  it("PUT providers 为空：400「至少保留一个 API 卡片」，平台字节与 revision 均不变", async () => {
    const { app, base } = await adminApp()
    const g = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    const rev = g.json().revision
    const bytes = readFileSync(configFile(base))
    const empty = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { providers: [], defaultModel: null, expectedRevision: rev } })
    expect(empty.statusCode).toBe(400)
    expect(empty.json().ok).toBe(false)
    expect(empty.json().error).toContain("至少保留一个 API 卡片")
    expect(readFileSync(configFile(base)).equals(bytes)).toBe(true)
    expect(modelConfigRevision(base)).toBe(rev)
    await app.close()
  })

  it("PUT 顶层结构非法（providers 非数组 / 字段拼错）：400 且平台字节不变", async () => {
    const { app, base } = await adminApp()
    // 先 GET 让平台预置出文件，再记录原始字节
    expect((await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })).statusCode).toBe(200)
    const bytes = readFileSync(configFile(base))
    for (const payload of [{ providers: "garbage" }, { provider: [{ id: "local" }] }]) {
      const r = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload })
      expect(r.statusCode, JSON.stringify(payload)).toBe(400)
      expect(r.json().ok).toBe(false)
      expect(readFileSync(configFile(base)).equals(bytes), JSON.stringify(payload)).toBe(true)
    }
    await app.close()
  })

  it("previousId 指向的旧 provider 仍在本次提交里：不继承密钥（防止 A→B 复制）", async () => {
    const { app, base } = await adminApp()
    const KEY_A = "sk-a-secret-1111"
    const KEY_B = "sk-b-secret-2222"
    const mk = (id: string, key: string) => ({
      id, name: id.toUpperCase(), baseUrl: "http://10.0.0.9/v1", api: "openai-completions", apiKey: key,
      models: [{ id: "m1", contextWindow: 1000, maxInput: 900, maxOutput: 100 }],
    })
    saveModelConfig(base, normalizeModelConfig({
      providers: [mk("a", KEY_A), mk("b", KEY_B)],
      defaultModel: { provider: "a", model: "m1" },
    }))
    const prev = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(prev.json().config.providers.map((p: { id: string }) => p.id)).toEqual(["a", "b"])
    const a = prev.json().config.providers[0]
    const b = prev.json().config.providers[1]
    // 提交 C（previousId=b）的同时仍提交 b：不是改名，C 不得继承 b 的密钥；b 自己按同 id 沿用
    const put = await app.inject({
      method: "PUT", url: "/api/admin/models", headers: auth,
      payload: {
        providers: [
          { ...a, id: "c", name: "C", apiKey: "", previousId: "b" },
          { ...b, apiKey: "" },
        ],
        defaultModel: { provider: "c", model: "m1" },
        expectedRevision: prev.json().revision,
      },
    })
    expect(put.statusCode).toBe(200)
    expect(put.json().config.providers[0]).toMatchObject({ id: "c", apiKeySet: false })
    expect(put.json().config.providers[1]).toMatchObject({ id: "b", apiKeySet: true })
    expect(put.json().revision).not.toBe(prev.json().revision)
    expect(put.body).not.toContain(KEY_A)
    expect(put.body).not.toContain(KEY_B)
    const stored = JSON.parse(readFileSync(configFile(base), "utf8"))
    expect(stored.providers[0].apiKey).toBeUndefined()
    expect(stored.providers[1].apiKey).toBe(KEY_B)
    await app.close()
  })

  it("损坏 JSON：GET 500 指向文件路径；PUT 409 models_config_corrupt 且平台/Pi 字节都不变", async () => {
    const { app, base, agentDir } = await adminApp()
    // 先正常 GET 一次让平台预置；GET 只读，Pi 投影用同步器同样的写入函数生成
    expect((await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })).statusCode).toBe(200)
    writePiModelConfig(agentDir, ensurePresetModelConfig(base).config)
    const piModels = readFileSync(path.join(agentDir, "models.json"))
    const piSettings = readFileSync(path.join(agentDir, "settings.json"))

    const file = configFile(base)
    const bad = '{ "providers": ['
    writeFileSync(file, bad)
    const get = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    expect(get.statusCode).toBe(500)
    expect(get.json().ok).toBe(false)
    expect(get.json().error).toContain("模型配置读取失败")
    expect(get.json().error).toContain(file)
    expect(readFileSync(file, "utf8")).toBe(bad)

    const put = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: cfgFor("http://10.0.0.9/v1") })
    expect(put.statusCode).toBe(409)
    expect(put.json()).toMatchObject({ ok: false, code: "models_config_corrupt" })
    expect(put.json().error).toContain(file)
    expect(put.json().error).toContain("请手工修复后重试")
    expect(readFileSync(file, "utf8")).toBe(bad)
    // 损坏的 JSON 不覆盖 Pi 配置
    expect(readFileSync(path.join(agentDir, "models.json")).equals(piModels)).toBe(true)
    expect(readFileSync(path.join(agentDir, "settings.json")).equals(piSettings)).toBe(true)
    await app.close()
  })

  it("PUT previousId 改名：密钥继承、响应不显明文、落盘无 previousId；带过期 revision 的改名被 409 拦下", async () => {
    const { app, base, agentDir } = await adminApp()
    const first = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: cfgFor("http://10.0.0.9/v1") })
    expect(first.statusCode).toBe(200)
    const prev = await app.inject({ method: "GET", url: "/api/admin/models", headers: auth })
    const provider = prev.json().config.providers[0]
    const renamePayload = {
      providers: [{ ...provider, id: "renamed", name: "改名", apiKey: "", previousId: "local" }],
      defaultModel: { provider: "renamed", model: "m1" },
    }
    // 先用过期 revision：409，文件仍是 local
    const stale = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { ...renamePayload, expectedRevision: "0000000000000000" } })
    expect(stale.statusCode).toBe(409)
    expect(JSON.parse(readFileSync(configFile(base), "utf8")).providers[0].id).toBe("local")

    const renamed = await app.inject({ method: "PUT", url: "/api/admin/models", headers: auth, payload: { ...renamePayload, expectedRevision: prev.json().revision } })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.body).not.toContain(SECRET)
    expect(renamed.json().config.providers[0]).toMatchObject({ id: "renamed", apiKeySet: true, apiKeyMask: KEY_MASK })
    const onDisk = readFileSync(configFile(base), "utf8")
    expect(onDisk).not.toContain("previousId")
    const pi = JSON.parse(readFileSync(path.join(agentDir, "models.json"), "utf8"))
    expect(pi.providers.renamed.apiKey).toBe("${SMBOT_PI_KEY_RENAMED}")
    expect(pi.providers.local).toBeUndefined()
    await app.close()
  })
})
