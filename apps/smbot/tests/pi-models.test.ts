import Fastify from "fastify"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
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

/** 极简 OpenAI 兼容服务：/models、非流式与流式 chat completions，并记录请求。 */
async function fakeOpenAI(reply = "你好") {
  const calls: Array<{ url: string; auth: string; body: any }> = []
  const srv = createServer(async (req, res) => {
    const raw = await readBody(req)
    const body = raw ? JSON.parse(raw) : null
    calls.push({ url: req.url || "", auth: String(req.headers.authorization || ""), body })
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }))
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

describe("模型配置：规范化与生成 Pi models.json", () => {
  it("预置 provider 的 K 按 1024 换算", () => {
    const m = PRESET_PROVIDER.models.find((x) => x.id === "deepseek-v4.1-flash-1017")!
    expect(m).toEqual({ id: "deepseek-v4.1-flash-1017", contextWindow: 409600, maxInput: 376832, maxOutput: 32768 })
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
