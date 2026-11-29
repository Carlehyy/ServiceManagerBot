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
  loadModelConfig,
  modelConfigPath,
  normalizeModelConfig,
  publicModelConfig,
  resolvePiAgentDir,
  saveModelConfig,
  testProviderConnection,
  writePiModelConfig,
  type PiApi,
} from "../agent/pi/models.js"
import type { AdminDeps } from "./routes.js"

export async function registerModelRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const agentDir = () => resolvePiAgentDir(deps.baseDir, deps.loader.current as Record<string, unknown>, deps.env ?? process.env)

  app.get("/api/admin/models", async (_req, reply) => {
    try {
      const cfg = loadModelConfig(deps.baseDir)
      return {
        ok: true,
        config: publicModelConfig(cfg),
        apis: PI_APIS,
        preset: { provider: PRESET_PROVIDER, defaultModel: PRESET_DEFAULT_MODEL },
        paths: { config: modelConfigPath(deps.baseDir), agentDir: agentDir() },
        meta: { thinkingLevels: THINKING_LEVELS, askableApis: ASKABLE_APIS, unsupportedReason: DISCOVERY_UNSUPPORTED_REASON },
      }
    } catch (e) {
      return reply.code(500).send({ ok: false, error: `模型配置读取失败：${(e as Error).message}` })
    }
  })

  app.put("/api/admin/models", async (req, reply) => {
    let prev
    try { prev = loadModelConfig(deps.baseDir) } catch { prev = undefined }
    try {
      const cfg = normalizeModelConfig(req.body, prev)
      saveModelConfig(deps.baseDir, cfg)
      const written = writePiModelConfig(agentDir(), cfg)
      return { ok: true, config: publicModelConfig(cfg), pi: written }
    } catch (e) {
      if (e instanceof ModelConfigError) return reply.code(400).send({ ok: false, error: e.message })
      return reply.code(500).send({ ok: false, error: (e as Error).message })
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
