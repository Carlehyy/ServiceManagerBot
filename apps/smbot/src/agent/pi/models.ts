/**
 * 后台「模型配置」：自定义模型 API（参照 DeepSeek Harness 的 llm-pi-ai providers 写法），
 * 保存后生成 Pi 受控目录的 models.json / settings.json。
 *
 * - 配置落在 eabot_config/smbot_models.json（gitignored），密钥只写不回显、不进日志。
 * - Pi 的 models.json 里 apiKey 只写环境变量引用 `${SMBOT_PI_KEY_<ID>}`，真实密钥由运行时
 *   setRuntimeApiKey 注入，避免密钥第二次落盘，也避免以 `!` 开头的值被 Pi 当成命令执行。
 * - K 按 1024 换算（与本机 DSH 配置一致：368K → 376832）。Pi 的 contextWindow 填「最大输入」，
 *   maxTokens 填「最大输出」，保证 Pi 的压缩阈值不超过网关真实可收的输入。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import path from "node:path"
import { atomicWriteText } from "../../config/loader.js"
import { CONFIG_DIR_NAME } from "../../paths.js"

export const PI_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const
export type PiApi = (typeof PI_APIS)[number]
export const K = 1024
export const MODEL_CONFIG_FILE = "smbot_models.json"

export interface ModelEntry {
  id: string
  name?: string
  /** 均为 token 数。 */
  contextWindow: number
  maxInput: number
  maxOutput: number
}
export interface ProviderEntry {
  id: string
  name: string
  baseUrl: string
  api: PiApi
  apiKey?: string
  models: ModelEntry[]
}
export interface DefaultModelRef { provider: string; model: string }
export interface ModelConfig {
  providers: ProviderEntry[]
  defaultModel: DefaultModelRef | null
}
export interface PublicProvider extends Omit<ProviderEntry, "apiKey"> { apiKeySet: boolean; apiKeyMask: string }
export interface PublicModelConfig { providers: PublicProvider[]; defaultModel: DefaultModelRef | null }

const k = (n: number) => n * K
const m = (id: string, ctx: number, input: number, output: number): ModelEntry =>
  ({ id, contextWindow: k(ctx), maxInput: k(input), maxOutput: k(output) })

/** 首个预置 provider（不含密钥：密钥只在后台填写后存到本地 gitignored 文件）。 */
export const PRESET_PROVIDER: Omit<ProviderEntry, "apiKey"> = {
  id: "codeagent-llm",
  name: "内网模型",
  baseUrl: "http://10.76.241.71:31944/v1",
  api: "openai-completions",
  models: [
    m("deepseek-v4.1-flash-1017", 400, 368, 32),
    m("maas-DeepSeek-V4-Flash-volcengine-codeagent", 1024, 960, 64),
    m("maas-deepseek-v4.1-flash-baidu-codeagent", 1060, 960, 100),
    m("maas-deepseek-v4.1-flash-volcengine-codeagent", 1060, 960, 100),
    m("maas-glm-5.1-zhipu", 193, 162, 31),
    m("maas-glm-5.2-tencent-codeagent", 1024, 960, 64),
    m("maas-glm-5.2-volcengine-codeagent", 1024, 960, 64),
    m("maas-glm-5.3-baidu-codeagent", 1060, 960, 100),
    m("maas-glm-5.3-volcengine-codeagent", 1060, 960, 100),
    m("maas-qwen3.7-flash", 872, 808, 64),
    m("maas-qwen3.7-plus", 1024, 960, 64),
    m("maas-qwen3.8-flash-aliyun-codeagent", 1024, 960, 64),
  ],
}
export const PRESET_DEFAULT_MODEL: DefaultModelRef = { provider: "codeagent-llm", model: "maas-glm-5.3-volcengine-codeagent" }

export const EMPTY_MODEL_CONFIG: ModelConfig = { providers: [], defaultModel: null }

export function modelConfigPath(baseDir: string): string {
  return path.join(baseDir, CONFIG_DIR_NAME, MODEL_CONFIG_FILE)
}

/** 与 factory 一致：SMBOT_PI_AGENT_DIR > PI_CODING_AGENT_DIR > pi_agent_dir > {baseDir}/.smbot-pi-agent */
export function resolvePiAgentDir(baseDir: string, cfg: Record<string, unknown> = {}, env: NodeJS.Dict<string> = process.env): string {
  return path.resolve(String(env.SMBOT_PI_AGENT_DIR || env.PI_CODING_AGENT_DIR || cfg.pi_agent_dir || path.join(baseDir, ".smbot-pi-agent")))
}

export class ModelConfigError extends Error {}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/

function posInt(v: unknown, label: string): number {
  const n = Number(v)
  if (!Number.isInteger(n) || n <= 0) throw new ModelConfigError(`${label} 必须是正整数（token）`)
  return n
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

/**
 * 校验并规范化；密钥只写：传入为空/未传时沿用 prev 里同 id provider 的密钥。
 * clearKey=true 才显式清空。
 */
export function normalizeModelConfig(input: unknown, prev: ModelConfig = EMPTY_MODEL_CONFIG): ModelConfig {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const list = Array.isArray(raw.providers) ? raw.providers : []
  const seen = new Set<string>()
  const providers: ProviderEntry[] = list.map((p, i) => {
    const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>
    const id = str(o.id)
    if (!ID_RE.test(id)) throw new ModelConfigError(`第 ${i + 1} 个 provider 的 ID 只能用小写字母、数字、. _ -`)
    if (seen.has(id)) throw new ModelConfigError(`provider ID 重复：${id}`)
    seen.add(id)
    const baseUrl = str(o.baseUrl).replace(/\/+$/, "")
    let url: URL
    try { url = new URL(baseUrl) } catch { throw new ModelConfigError(`${id} 的 API 地址不合法`) }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new ModelConfigError(`${id} 的 API 地址只支持 http/https`)
    const api = str(o.api) as PiApi
    if (!PI_APIS.includes(api)) throw new ModelConfigError(`${id} 的协议不支持：${String(o.api)}`)
    const old = prev.providers.find((x) => x.id === id)
    const typed = typeof o.apiKey === "string" ? o.apiKey.trim() : ""
    const apiKey = o.clearKey === true ? "" : typed || old?.apiKey || ""
    const mseen = new Set<string>()
    const models = (Array.isArray(o.models) ? o.models : []).map((mm, j) => {
      const mo = (mm && typeof mm === "object" ? mm : {}) as Record<string, unknown>
      const mid = str(mo.id)
      if (!MODEL_RE.test(mid)) throw new ModelConfigError(`${id} 第 ${j + 1} 个模型名不合法`)
      if (mseen.has(mid)) throw new ModelConfigError(`${id} 下模型重复：${mid}`)
      mseen.add(mid)
      const entry: ModelEntry = {
        id: mid,
        contextWindow: posInt(mo.contextWindow, `${mid} 上下文窗口`),
        maxInput: posInt(mo.maxInput, `${mid} 最大输入`),
        maxOutput: posInt(mo.maxOutput, `${mid} 最大输出`),
      }
      const name = str(mo.name)
      if (name) entry.name = name
      if (entry.maxInput > entry.contextWindow) throw new ModelConfigError(`${mid} 最大输入不能大于上下文窗口`)
      return entry
    })
    const out: ProviderEntry = { id, name: str(o.name) || id, baseUrl, api, models }
    if (apiKey) out.apiKey = apiKey
    return out
  })
  let defaultModel: DefaultModelRef | null = null
  const d = raw.defaultModel as Record<string, unknown> | null | undefined
  if (d && str(d.provider) && str(d.model)) {
    defaultModel = { provider: str(d.provider), model: str(d.model) }
    const p = providers.find((x) => x.id === defaultModel!.provider)
    if (!p || !p.models.some((x) => x.id === defaultModel!.model)) {
      throw new ModelConfigError(`默认模型 ${defaultModel.provider}/${defaultModel.model} 不在列表里`)
    }
  }
  return { providers, defaultModel }
}

export function loadModelConfig(baseDir: string): ModelConfig {
  const p = modelConfigPath(baseDir)
  if (!existsSync(p)) return { ...EMPTY_MODEL_CONFIG }
  return normalizeModelConfig(JSON.parse(readFileSync(p, "utf8")))
}

export function saveModelConfig(baseDir: string, cfg: ModelConfig): void {
  const p = modelConfigPath(baseDir)
  mkdirSync(path.dirname(p), { recursive: true })
  atomicWriteText(p, JSON.stringify(cfg, null, 2) + "\n")
}

export const KEY_MASK = "••••••••"

export function publicModelConfig(cfg: ModelConfig): PublicModelConfig {
  return {
    defaultModel: cfg.defaultModel,
    providers: cfg.providers.map(({ apiKey, ...rest }) => ({ ...rest, apiKeySet: Boolean(apiKey), apiKeyMask: apiKey ? KEY_MASK : "" })),
  }
}

export function keyEnvName(providerId: string): string {
  return `SMBOT_PI_KEY_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`
}

/** Pi agentDir/models.json 内容（不含明文密钥）。 */
export function toPiModelsJson(cfg: ModelConfig): { providers: Record<string, unknown> } {
  const providers: Record<string, unknown> = {}
  for (const p of cfg.providers) {
    providers[p.id] = {
      baseUrl: p.baseUrl,
      api: p.api,
      apiKey: `\${${keyEnvName(p.id)}}`,
      models: p.models.map((x) => ({
        id: x.id,
        name: x.name || x.id,
        reasoning: false,
        input: ["text"],
        contextWindow: x.maxInput,
        maxTokens: x.maxOutput,
      })),
    }
  }
  return { providers }
}

export function readJsonObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** 写入 Pi 受控目录：models.json 全量覆盖；settings.json 只合并 defaultProvider/defaultModel。 */
export function writePiModelConfig(agentDir: string, cfg: ModelConfig): { modelsPath: string; settingsPath: string } {
  mkdirSync(agentDir, { recursive: true })
  const modelsPath = path.join(agentDir, "models.json")
  const settingsPath = path.join(agentDir, "settings.json")
  atomicWriteText(modelsPath, JSON.stringify(toPiModelsJson(cfg), null, 2) + "\n")
  const settings = readJsonObject(settingsPath)
  if (cfg.defaultModel) {
    settings.defaultProvider = cfg.defaultModel.provider
    settings.defaultModel = cfg.defaultModel.model
  } else {
    delete settings.defaultProvider
    delete settings.defaultModel
  }
  atomicWriteText(settingsPath, JSON.stringify(settings, null, 2) + "\n")
  return { modelsPath, settingsPath }
}

/**
 * Node/undici 的 NO_PROXY 不认 CIDR / 10.*，必须写字面主机名或 IP。
 * 把模型 API 的主机加入 NO_PROXY 与 no_proxy（undici 优先读小写）。
 */
export function ensureNoProxy(hosts: string[], env: NodeJS.Dict<string> = process.env): string {
  const cur = String(env.no_proxy || env.NO_PROXY || "")
  const parts = cur.split(",").map((s) => s.trim()).filter(Boolean)
  for (const h of hosts) if (h && !parts.includes(h)) parts.push(h)
  const val = parts.join(",")
  env.NO_PROXY = val
  env.no_proxy = val
  return val
}

export function providerHosts(cfg: ModelConfig): string[] {
  const out: string[] = []
  for (const p of cfg.providers) {
    try { out.push(new URL(p.baseUrl).hostname) } catch { /* 已校验 */ }
  }
  return [...new Set(out)]
}

export interface ConnectionResult {
  ok: boolean
  status?: number
  latencyMs: number
  models?: string[]
  reply?: string
  error?: string
}

/** 直连（node:http/https，不经任何代理 agent），避免 HIS 代理拦截返回 504。 */
function directRequest(
  url: string,
  opts: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const mod = u.protocol === "https:" ? https : http
    const req = mod.request(u, { method: opts.method, headers: opts.headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (c: Buffer) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
      res.on("error", reject)
    })
    req.setTimeout(opts.timeoutMs, () => req.destroy(new Error(`超时 ${opts.timeoutMs}ms`)))
    req.on("error", reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

function redact(text: string, key: string): string {
  const t = text.slice(0, 300)
  return key ? t.split(key).join("***") : t
}

/** 测试连接：openai-* 协议有 model 时发一次极小 chat completion，否则 GET /models。 */
export async function testProviderConnection(
  p: Pick<ProviderEntry, "baseUrl" | "api" | "apiKey">,
  model?: string,
  timeoutMs = 20_000,
): Promise<ConnectionResult> {
  const t0 = Date.now()
  const key = p.apiKey || ""
  const headers: Record<string, string> = { accept: "application/json" }
  if (key) headers.authorization = `Bearer ${key}`
  const base = p.baseUrl.replace(/\/+$/, "")
  try {
    if (model && p.api === "openai-completions") {
      const body = JSON.stringify({ model, messages: [{ role: "user", content: "只回复 OK" }], max_tokens: 16, stream: false })
      const r = await directRequest(`${base}/chat/completions`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body, timeoutMs,
      })
      if (r.status < 200 || r.status >= 300) return { ok: false, status: r.status, latencyMs: Date.now() - t0, error: redact(r.text, key) }
      const j = JSON.parse(r.text) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> }
      const msg = j.choices?.[0]?.message
      return { ok: true, status: r.status, latencyMs: Date.now() - t0, reply: String(msg?.content || msg?.reasoning_content || "").slice(0, 200) }
    }
    const r = await directRequest(`${base}/models`, { method: "GET", headers, timeoutMs })
    if (r.status < 200 || r.status >= 300) return { ok: false, status: r.status, latencyMs: Date.now() - t0, error: redact(r.text, key) }
    const j = JSON.parse(r.text) as { data?: Array<{ id?: string }> }
    return { ok: true, status: r.status, latencyMs: Date.now() - t0, models: (j.data ?? []).map((x) => String(x.id ?? "")).filter(Boolean) }
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: redact(String((e as Error).message || e), key) }
  }
}
