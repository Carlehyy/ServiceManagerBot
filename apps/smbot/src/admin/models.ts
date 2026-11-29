/**
 * 后台「模型配置」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 * 密钥只写不回显：GET 只返回 apiKeySet + 掩码；PUT 不带 apiKey 时沿用已存密钥。
 */
import type { FastifyInstance } from "fastify"
import {
  ASKABLE_APIS,
  DISCOVERY_UNSUPPORTED_REASON,
  ModelConfigError,
  PI_APIS,
  PRESET_DEFAULT_MODEL,
  PRESET_PROVIDER,
  THINKING_LEVELS,
  discoverProviderModels,
  ensureNoProxy,
  ensurePresetModelConfig,
  loadModelConfig,
  modelConfigPath,
  modelConfigRevision,
  normalizeModelConfig,
  publicModelConfig,
  resolvePiAgentDir,
  saveModelConfig,
  testProviderConnection,
  writePiModelConfig,
  type ModelConfig,
  type PiApi,
  type PublicModelConfig,
} from "../agent/pi/models.js"
import type { AdminDeps } from "./routes.js"

export async function registerModelRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const agentDir = () => resolvePiAgentDir(deps.baseDir, deps.loader.current as Record<string, unknown>, deps.env ?? process.env)

  app.get("/api/admin/models", async (_req, reply) => {
    const configPath = modelConfigPath(deps.baseDir)
    try {
      // 页面不再有「导入预置模型」：空/缺失/空 providers 的配置在这里自动落预置。
      // GET 本身只读，Pi 投影交给 5s 同步器（和 PUT 的 best-effort 写入），读配置失败不会被 Pi 写失败混淆。
      ensurePresetModelConfig(deps.baseDir)
      const cfg = loadModelConfig(deps.baseDir)
      return {
        ok: true,
        revision: modelConfigRevision(deps.baseDir),
        config: publicModelConfig(cfg),
        apis: PI_APIS,
        preset: { provider: PRESET_PROVIDER, defaultModel: PRESET_DEFAULT_MODEL },
        paths: { config: configPath, agentDir: agentDir() },
        meta: { thinkingLevels: THINKING_LEVELS, askableApis: ASKABLE_APIS, unsupportedReason: DISCOVERY_UNSUPPORTED_REASON },
      }
    } catch (e) {
      // 损坏配置不能当空配置返回：明确指向文件路径，文件字节保持原样。
      return reply.code(500).send({ ok: false, error: `模型配置读取失败（${configPath}）：${(e as Error).message}` })
    }
  })

  app.put("/api/admin/models", async (req, reply) => {
    const configPath = modelConfigPath(deps.baseDir)
    const piDir = agentDir()
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>
    // 「没传 expectedRevision」与「传了空字符串」不是一回事：老客户端没这个字段仍兼容；
    // 只要带了该字段（含 ""）就严格比对，"" 说明页面还没拿到 revision，按冲突拒绝。
    const hasExpectedRevision = Object.prototype.hasOwnProperty.call(body, "expectedRevision")
    const expectedRevision = hasExpectedRevision
      ? (typeof body.expectedRevision === "string" ? body.expectedRevision : "")
      : undefined
    const revision = modelConfigRevision(deps.baseDir)
    // 乐观锁：页面保存时带回 GET 拿到的 revision；不匹配说明被其它窗口或自动预置改过，不写盘直接 409。
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      let config: PublicModelConfig | undefined
      try { config = publicModelConfig(loadModelConfig(deps.baseDir)) } catch { config = undefined }
      return reply.code(409).send({
        ok: false,
        code: "models_revision_conflict",
        error: "配置已被其他窗口或自动预置更新，请刷新后重试",
        revision,
        ...(config ? { config } : {}),
      })
    }
    let prev: ModelConfig
    try {
      prev = loadModelConfig(deps.baseDir)
    } catch (e) {
      return reply.code(409).send({
        ok: false,
        code: "models_config_corrupt",
        error: `模型配置文件已损坏（${configPath}）：${(e as Error).message}；请手工修复后重试`,
        revision,
      })
    }
    // expectedRevision 是传输层字段，不进入平台配置 schema（模型配置顶层只认 providers/defaultModel）。
    const payload = { ...body }
    delete payload.expectedRevision
    let cfg: ModelConfig
    try {
      cfg = normalizeModelConfig(payload, prev)
      // 与自动预置策略对齐：不允许把配置保存成 0 个 API 卡片（否则 5s 后又被预置覆盖，用户以为保存丢了）。
      if (cfg.providers.length === 0) throw new ModelConfigError("至少保留一个 API 卡片")
    } catch (e) {
      if (e instanceof ModelConfigError) return reply.code(400).send({ ok: false, error: e.message })
      return reply.code(500).send({ ok: false, error: (e as Error).message })
    }
    // 平台配置是唯一事实源：只有它写失败才算 500；Pi 写失败降级为 pi.ok=false，等 5s 同步器重试。
    try {
      saveModelConfig(deps.baseDir, cfg)
    } catch (e) {
      return reply.code(500).send({ ok: false, error: `模型配置保存失败（${configPath}）：${(e as Error).message}` })
    }
    let pi: { ok: boolean; modelsPath?: string; settingsPath?: string; changed?: boolean; error?: string } = { ok: false, error: "Pi 同步未执行" }
    let syncError: string | undefined
    try {
      pi = { ok: true, ...writePiModelConfig(piDir, cfg) }
    } catch (e) {
      pi = { ok: false, error: `Pi 同步失败（${piDir}）：${(e as Error).message}` }
      syncError = `已保存，Pi 同步稍后自动重试：${pi.error}`
    }
    return {
      ok: true,
      revision: modelConfigRevision(deps.baseDir),
      config: publicModelConfig(cfg),
      pi,
      ...(syncError ? { syncError } : {}),
    }
  })

  /** 测试连接 / 拉取模型列表共用的目标解析：用已保存 provider；可带未保存的 baseUrl/api/apiKey 覆盖（apiKey 为空则沿用已存密钥，仍只写不回显）。 */
  function resolveTarget(body: { providerId?: string; baseUrl?: string; api?: string; apiKey?: string }): { baseUrl: string; api: PiApi; apiKey: string } | { error: string } {
    let saved
    try { saved = loadModelConfig(deps.baseDir).providers.find((p) => p.id === body.providerId) } catch { saved = undefined }
    const baseUrl = String(body.baseUrl || saved?.baseUrl || "").trim()
    const api = String(body.api || saved?.api || "openai-completions") as PiApi
    if (!baseUrl) return { error: "需要 API 地址" }
    try { new URL(baseUrl) } catch { return { error: "API 地址不合法" } }
    if (!PI_APIS.includes(api)) return { error: "协议不支持" }
    ensureNoProxy([new URL(baseUrl).hostname])
    const apiKey = (typeof body.apiKey === "string" && body.apiKey.trim()) || saved?.apiKey || ""
    return { baseUrl, api, apiKey }
  }

  /** 测试连接：openai-completions 可带 model 发一次极小对话；不带 model 时按协议拉一次模型列表。 */
  app.post("/api/admin/models/test", async (req, reply) => {
    const body = (req.body ?? {}) as { providerId?: string; model?: string; baseUrl?: string; api?: string; apiKey?: string }
    const target = resolveTarget(body)
    if ("error" in target) return reply.code(400).send({ ok: false, error: target.error })
    const result = await testProviderConnection(target, body.model ? String(body.model) : undefined)
    return { ok: true, result }
  })

  /**
   * 拉取可用模型（供前端多选导入）：openai-completions / openai-responses 为带鉴权 GET {baseURL}/models，
   * anthropic-messages 为原生 GET /v1/models；google-generative-ai 等其余协议返回 discovered:false +
   * 「该协议无法询问，需手工填写」。密钥仍只写不回显（不带 apiKey 时沿用已存密钥）。
   */
  app.post("/api/admin/models/discover", async (req, reply) => {
    const body = (req.body ?? {}) as { providerId?: string; baseUrl?: string; api?: string; apiKey?: string }
    const target = resolveTarget(body)
    if ("error" in target) return reply.code(400).send({ ok: false, error: target.error })
    const discovery = await discoverProviderModels(target)
    return { ok: true, discovery }
  })
}
