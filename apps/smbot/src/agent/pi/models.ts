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
import { createHash } from "node:crypto"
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

/**
 * 推理档位键空间（与 Pi 0.80.10 pi-agent-core ThinkingLevel / pi-ai ModelThinkingLevel 一致），含 max。
 * off = 不向网关发送推理参数（Pi 侧 reasoningEffort 省略）。
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]
/** 打开推理后缺省的可用档位：全键空间（含 max），前端可再勾选收紧。 */
export const DEFAULT_REASONING_EFFORTS: ThinkingLevel[] = [...THINKING_LEVELS]
/** 每模型未配 defaultEffort 时的全局默认档位（与 Pi DEFAULT_THINKING_LEVEL 一致）。 */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium"
/** 可以用 HTTP 模型列表接口询问的协议；其余协议无法询问，需手工填写。 */
export const ASKABLE_APIS: readonly PiApi[] = ["openai-completions", "openai-responses", "anthropic-messages"]
export const DISCOVERY_UNSUPPORTED_REASON = "该协议无法询问，需手工填写"

export interface ModelEntry {
  id: string
  name?: string
  /** 均为 token 数。 */
  contextWindow: number
  maxInput: number
  maxOutput: number
  /** Pi 输入类型：至少含 text；缺省 ["text"]。图片声明会交给 Pi，不代表会话链路已支持图片理解。 */
  input?: ("text" | "image")[]
  /** 推理开关（Pi Model.reasoning）；缺省 false（不推理）。 */
  reasoning?: boolean
  /** 可用推理档位（键空间含 max）；reasoning=true 时生效，缺省全键空间。 */
  reasoningEfforts?: ThinkingLevel[]
  /** 每模型默认档位；reasoning=true 时生效，缺省 medium；必须在 reasoningEfforts 内。 */
  defaultEffort?: ThinkingLevel
  /** openai-completions 自定义网关需要时置 true：写 Pi compat.supportsReasoningEffort（否则 Pi 可能不发 reasoning_effort）。 */
  supportsReasoningEffort?: boolean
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
const m = (id: string, ctx: number, input: number, output: number, reasoning = false): ModelEntry =>
  reasoning
    ? {
      id, contextWindow: k(ctx), maxInput: k(input), maxOutput: k(output),
      input: ["text"], reasoning: true, reasoningEfforts: [...THINKING_LEVELS], defaultEffort: DEFAULT_THINKING_LEVEL, supportsReasoningEffort: true,
    }
    : { id, contextWindow: k(ctx), maxInput: k(input), maxOutput: k(output), input: ["text"] }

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
    // GLM-5.x 为推理模型（用户常用 GLM-5.3 + reasoningEffort=max）：预置打开推理开关，档位含 max。
    m("maas-glm-5.1-zhipu", 193, 162, 31, true),
    m("maas-glm-5.2-tencent-codeagent", 1024, 960, 64, true),
    m("maas-glm-5.2-volcengine-codeagent", 1024, 960, 64, true),
    m("maas-glm-5.3-baidu-codeagent", 1060, 960, 100, true),
    m("maas-glm-5.3-volcengine-codeagent", 1060, 960, 100, true),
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

/**
 * 平台配置文件的内容 revision（sha256 前 16 位）：GET 返回、PUT 用它做乐观锁。
 * 文件缺失（仅 ENOENT）返回 "empty"；其它读错误照常抛出；JSON 非法时仍按原始字节算哈希。
 */
export function modelConfigRevision(baseDir: string): string {
  let buf: Buffer
  try {
    buf = readFileSync(modelConfigPath(baseDir))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "empty"
    throw e
  }
  return createHash("sha256").update(buf).digest("hex").slice(0, 16)
}

/** 预置配置深拷贝：自动预置/测试共用，调用方修改返回值不会污染模块常量。 */
export function presetModelConfig(): ModelConfig {
  return {
    providers: [
      {
        id: PRESET_PROVIDER.id,
        name: PRESET_PROVIDER.name,
        baseUrl: PRESET_PROVIDER.baseUrl,
        api: PRESET_PROVIDER.api,
        models: PRESET_PROVIDER.models.map((x) => ({
          ...x,
          input: x.input ? [...x.input] : undefined,
          reasoningEfforts: x.reasoningEfforts ? [...x.reasoningEfforts] : undefined,
        })),
      },
    ],
    defaultModel: { ...PRESET_DEFAULT_MODEL },
  }
}

/**
 * 空配置自动预置（替代页面上的「导入预置模型」）：
 * - 文件缺失 / 空文件 / 纯空白 / `{}` / 合法但 providers 为空 → 原子写入预置，seeded=true；
 * - 已有至少 1 个 provider → 原样返回，seeded=false，绝不覆盖用户配置；
 * - 顶层结构非法（非对象、providers 非数组、缺少 providers 却带其它键）或 JSON/schema 非法 → 抛
 *   ModelConfigError，绝不覆盖原文件。
 * 幂等：第二次调用 seeded=false 且不再写文件（不依赖 mtime）。
 */
export function ensurePresetModelConfig(baseDir: string): { config: ModelConfig; seeded: boolean } {
  const p = modelConfigPath(baseDir)
  let raw: string | null
  try {
    raw = readFileSync(p, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    raw = null
  }
  if (raw === null || raw.trim() === "") {
    const config = presetModelConfig()
    saveModelConfig(baseDir, config)
    return { config, seeded: true }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new ModelConfigError(`模型配置不是合法 JSON（${p}）：${(e as Error).message}`)
  }
  const config = normalizeModelConfig(parsed)
  if (config.providers.length === 0) {
    const preset = presetModelConfig()
    saveModelConfig(baseDir, preset)
    return { config: preset, seeded: true }
  }
  return { config, seeded: false }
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
 * 顶层结构校验（在 provider 规范化之前）：
 * - 顶层必须是 JSON 对象（null/数组/标量一律拒绝，避免被当成空配置覆盖）；
 * - 有 providers 键就必须是数组；
 * - providers 缺失时只允许完全空对象 {}（自动预置用），其余键（如误拼的 provider）直接报错；
 * - 已知顶层字段只有 providers/defaultModel，其余字段报错，防止拼写错误被静默丢弃。
 */
function assertModelConfigTopLevel(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ModelConfigError("模型配置顶层必须是 JSON 对象")
  }
  const raw = input as Record<string, unknown>
  const keys = Object.keys(raw)
  if ("providers" in raw) {
    if (!Array.isArray(raw.providers)) throw new ModelConfigError("模型配置 providers 必须是数组")
  } else if (keys.length) {
    throw new ModelConfigError(`模型配置缺少 providers 数组（顶层字段：${keys.join(", ")}）`)
  }
  const unknownKeys = keys.filter((k) => k !== "providers" && k !== "defaultModel")
  if (unknownKeys.length) throw new ModelConfigError(`模型配置包含未知顶层字段：${unknownKeys.join(", ")}`)
  return raw
}

/**
 * 校验并规范化；密钥只写：传入为空/未传时沿用 prev 里同 id provider 的密钥。
 * clearKey=true 才显式清空。previousId 只用于改名继承，且仅当旧 ID 不在本次提交的 id 集合中才继承
 * （旧 provider 仍在提交里说明不是改名，继承会变成复制密钥）。
 */
export function normalizeModelConfig(input: unknown, prev: ModelConfig = EMPTY_MODEL_CONFIG): ModelConfig {
  const raw = assertModelConfigTopLevel(input)
  const list = Array.isArray(raw.providers) ? raw.providers : []
  // 本次提交里出现的所有 ID：previousId 指向仍存在的 provider 时不继承，防止「A→B」复制密钥。
  const submittedIds = new Set<string>()
  for (const p of list) {
    if (p && typeof p === "object") submittedIds.add(str((p as Record<string, unknown>).id))
  }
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
    // provider 改名：id 精确匹配优先；否则按 previousId 找旧 provider 继承密钥。
    // previousId 只在本函数内部使用，绝不进入返回值/落盘 JSON。
    const previousId = str(o.previousId)
    // previousId 指向的旧 provider 仍在本次提交里：不是改名，不得继承密钥（否则可复制任意已存密钥）。
    const renamedFrom = old || !previousId || submittedIds.has(previousId) ? undefined : prev.providers.find((x) => x.id === previousId)
    const typed = typeof o.apiKey === "string" ? o.apiKey.trim() : ""
    const apiKey = o.clearKey === true ? "" : typed || old?.apiKey || renamedFrom?.apiKey || ""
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
      // 输入类型：至少含 text（图片声明只交给 Pi，不代表会话链路已支持图片理解）。
      const kinds = (Array.isArray(mo.input) ? mo.input : ["text"]).map((x) => str(x as string)).filter((x) => x === "text" || x === "image")
      const input = [...new Set(kinds)]
      if (!input.length) throw new ModelConfigError(`${mid} 输入类型至少要包含 text 或 image`)
      if (!input.includes("text")) throw new ModelConfigError(`${mid} 输入类型必须至少包含 text`)
      entry.input = input as ("text" | "image")[]
      // 推理配置：reasoning 开关 + 可用档位（含 max）+ 每模型默认档位；off = Pi 不发推理参数。
      if (mo.reasoning === true) {
        let efforts: ThinkingLevel[]
        if (mo.reasoningEfforts === undefined) {
          efforts = [...DEFAULT_REASONING_EFFORTS]
        } else {
          if (!Array.isArray(mo.reasoningEfforts)) throw new ModelConfigError(`${mid} 推理档位必须是数组`)
          const lseen = new Set<string>()
          efforts = mo.reasoningEfforts.map((lv) => {
            const l = str(lv as string)
            if (!(THINKING_LEVELS as readonly string[]).includes(l)) {
              throw new ModelConfigError(`${mid} 推理档位不合法：${l}（可用 ${THINKING_LEVELS.join("/")}）`)
            }
            if (lseen.has(l)) throw new ModelConfigError(`${mid} 推理档位重复：${l}`)
            lseen.add(l)
            return l as ThinkingLevel
          })
          if (!efforts.length) throw new ModelConfigError(`${mid} 打开推理后至少需要一个推理档位`)
        }
        entry.reasoning = true
        entry.reasoningEfforts = efforts
        const d = str(mo.defaultEffort)
        let def: ThinkingLevel = DEFAULT_THINKING_LEVEL
        if (d) {
          if (!(THINKING_LEVELS as readonly string[]).includes(d)) {
            throw new ModelConfigError(`${mid} 默认档位不合法：${d}（可用 ${THINKING_LEVELS.join("/")}）`)
          }
          def = d as ThinkingLevel
        }
        if (!efforts.includes(def)) throw new ModelConfigError(`${mid} 默认档位 ${def} 不在可用推理档位里`)
        entry.defaultEffort = def
      }
      // 仅 openai-completions 会在 toPiModelsJson 里写 compat；其它协议忽略此开关。
      if (mo.supportsReasoningEffort === true) entry.supportsReasoningEffort = true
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
      models: p.models.map((x) => {
        const pi: Record<string, unknown> = {
          id: x.id,
          name: x.name || x.id,
          reasoning: x.reasoning === true,
          input: x.input && x.input.length ? x.input : ["text"],
          contextWindow: x.maxInput,
          maxTokens: x.maxOutput,
        }
        if (x.reasoning === true) {
          // Pi getSupportedThinkingLevels 规则：xhigh/max 必须显式有键才算支持，其余档位 null 才算不支持。
          // 未选中的档位写 null（不支持）；off 不写键（Pi 不发推理参数即视为 off，始终可用）。
          const selected = new Set(x.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS)
          const map: Record<string, string | null> = {}
          for (const lv of THINKING_LEVELS) {
            if (lv === "off") continue
            map[lv] = selected.has(lv) ? lv : null
          }
          pi.thinkingLevelMap = map
        }
        // openai-completions 自定义网关需要显式打开，否则 Pi 可能不发 reasoning_effort。
        if (x.supportsReasoningEffort === true && p.api === "openai-completions") {
          pi.compat = { ...(typeof pi.compat === "object" && pi.compat ? pi.compat : {}), supportsReasoningEffort: true }
        }
        return pi
      }),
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

/** 内容相同就不写，避免 5s 同步器反复改 mtime / 触发下游 watcher。 */
function atomicWriteIfChanged(filePath: string, text: string): boolean {
  try {
    if (readFileSync(filePath, "utf8") === text) return false
  } catch {
    /* 文件不存在或暂不可读：按需写入（由 atomicWriteText 给出真实错误） */
  }
  atomicWriteText(filePath, text)
  return true
}

/**
 * 写入 Pi 受控目录（幂等）：models.json 全量覆盖；settings.json 只合并 defaultProvider/defaultModel。
 * 两者内容都未变时不落盘，changed=false，供同步器日志/测试判断。
 */
export function writePiModelConfig(agentDir: string, cfg: ModelConfig): { modelsPath: string; settingsPath: string; changed: boolean } {
  mkdirSync(agentDir, { recursive: true })
  const modelsPath = path.join(agentDir, "models.json")
  const settingsPath = path.join(agentDir, "settings.json")
  const settings = readJsonObject(settingsPath)
  if (cfg.defaultModel) {
    settings.defaultProvider = cfg.defaultModel.provider
    settings.defaultModel = cfg.defaultModel.model
  } else {
    delete settings.defaultProvider
    delete settings.defaultModel
  }
  const modelsChanged = atomicWriteIfChanged(modelsPath, JSON.stringify(toPiModelsJson(cfg), null, 2) + "\n")
  const settingsChanged = atomicWriteIfChanged(settingsPath, JSON.stringify(settings, null, 2) + "\n")
  return { modelsPath, settingsPath, changed: modelsChanged || settingsChanged }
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

/** 发现接口返回的单个模型（供前端多选导入的可预填元数据；数值均为 token 数，缺失字段由前端补默认）。 */
export interface DiscoveredModel {
  id: string
  name: string
  contextWindow?: number
  maxInput?: number
  maxOutput?: number
  input?: ("text" | "image")[]
  reasoning?: boolean
}

export interface DiscoveryResult {
  /** 发现请求本身是否成功处理。 */
  ok: boolean
  /** 是否拿到了模型列表（非可询问协议为 false，见 reason）。 */
  discovered: boolean
  /** discovered=false 的中文原因（非可询问协议或拉取失败说明）。 */
  reason?: string
  models: DiscoveredModel[]
  status?: number
  latencyMs: number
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

/** 模型列表端点：openai-* 用 GET {baseURL}/models；anthropic-messages 用原生 GET /v1/models（baseUrl 已含 /v1 则不重复拼）。 */
function modelsListUrl(api: PiApi, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "")
  if (api === "anthropic-messages") return /\/v1$/u.test(base) ? `${base}/models` : `${base}/v1/models`
  return `${base}/models`
}

/** anthropic-messages 原生用 x-api-key；OpenAI 兼容用 Bearer；anthropic 兼容网关两种都带上。 */
function modelsListHeaders(api: PiApi, key: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" }
  if (api === "anthropic-messages") {
    if (key) headers["x-api-key"] = key
    headers["anthropic-version"] = "2023-06-01"
  }
  if (key) headers.authorization = `Bearer ${key}`
  return headers
}

const DISCOVERY_MAX_MODELS = 500

function posNum(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined
}

/** OpenAI 兼容 /models 响应 → 结构化模型列表（容忍 OpenRouter/vLLM 等常见字段名）。 */
function parseOpenAIModels(j: unknown): DiscoveredModel[] {
  const root = (j && typeof j === "object" ? j : {}) as Record<string, unknown>
  const list: unknown[] = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : Array.isArray(j) ? (j as unknown[]) : []
  const out: DiscoveredModel[] = []
  for (const raw of list) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
    const id = str(o.id)
    if (!id) continue
    const ctx = posNum(o.context_length ?? o.context_window ?? o.max_context_tokens ?? o.max_model_len ?? o.max_input_tokens)
    const maxOut = posNum(o.max_completion_tokens ?? o.max_output_tokens ?? o.max_tokens)
    const modality = (Array.isArray(o.input_modalities) ? o.input_modalities : Array.isArray(o.modalities) ? o.modalities : []) as unknown[]
    const entry: DiscoveredModel = {
      id,
      name: str(o.display_name) || str(o.name) || id,
      input: modality.some((x) => String(x).toLowerCase().includes("image")) ? ["text", "image"] : ["text"],
    }
    if (ctx !== undefined) {
      entry.contextWindow = ctx
      entry.maxInput = Math.max(1, maxOut !== undefined ? ctx - maxOut : ctx)
    }
    if (maxOut !== undefined) entry.maxOutput = maxOut
    if (Array.isArray(o.supported_parameters) && (o.supported_parameters as unknown[]).some((x) => String(x) === "reasoning_effort")) entry.reasoning = true
    out.push(entry)
  }
  return out.slice(0, DISCOVERY_MAX_MODELS).sort((a, b) => a.id.localeCompare(b.id))
}

/** anthropic-messages GET /v1/models 响应：data: [{ id, display_name }]。 */
function parseAnthropicModels(j: unknown): DiscoveredModel[] {
  const root = (j && typeof j === "object" ? j : {}) as Record<string, unknown>
  const list: unknown[] = Array.isArray(root.data) ? root.data : Array.isArray(j) ? (j as unknown[]) : []
  const out: DiscoveredModel[] = []
  for (const raw of list) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
    const id = str(o.id)
    if (!id) continue
    out.push({ id, name: str(o.display_name) || str(o.name) || id })
  }
  return out.slice(0, DISCOVERY_MAX_MODELS).sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * 拉取可用模型（结构化返回，供前端多选导入）：
 * - openai-completions / openai-responses：带鉴权 GET {baseURL}/models；
 * - anthropic-messages：原生 GET /v1/models（x-api-key + anthropic-version）；
 * - 其余协议（google-generative-ai 等）：不发任何请求，返回 discovered:false + 「该协议无法询问，需手工填写」。
 */
export async function discoverProviderModels(
  p: Pick<ProviderEntry, "baseUrl" | "api" | "apiKey">,
  timeoutMs = 20_000,
): Promise<DiscoveryResult> {
  const t0 = Date.now()
  if (!ASKABLE_APIS.includes(p.api)) {
    return { ok: true, discovered: false, reason: DISCOVERY_UNSUPPORTED_REASON, models: [], latencyMs: 0 }
  }
  const key = p.apiKey || ""
  try {
    const r = await directRequest(modelsListUrl(p.api, p.baseUrl), { method: "GET", headers: modelsListHeaders(p.api, key), timeoutMs })
    if (r.status < 200 || r.status >= 300) {
      return { ok: false, discovered: false, reason: "模型列表接口请求失败", models: [], status: r.status, latencyMs: Date.now() - t0, error: redact(r.text, key) }
    }
    const j = JSON.parse(r.text) as unknown
    const models = p.api === "anthropic-messages" ? parseAnthropicModels(j) : parseOpenAIModels(j)
    return { ok: true, discovered: true, models, status: r.status, latencyMs: Date.now() - t0 }
  } catch (e) {
    return { ok: false, discovered: false, reason: "模型列表接口请求失败", models: [], latencyMs: Date.now() - t0, error: redact(String((e as Error).message || e), key) }
  }
}

/** 测试连接：openai-completions 有 model 时发一次极小 chat completion；无 model 时按协议拉一次模型列表（兼做连通性测试）。 */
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
    // 无 model：与发现接口同一套列表请求（openai-*/anthropic-messages 可询问；其余协议明确告知无法询问）。
    const d = await discoverProviderModels(p, timeoutMs)
    if (!d.discovered) {
      return { ok: false, latencyMs: Date.now() - t0, error: d.error || d.reason || DISCOVERY_UNSUPPORTED_REASON }
    }
    return { ok: true, status: d.status, latencyMs: d.latencyMs, models: d.models.map((x) => x.id) }
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: redact(String((e as Error).message || e), key) }
  }
}
