/**
 * 后台「模型配置」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 * 密钥只写不回显：GET 只返回 apiKeySet + 掩码；PUT 不带 apiKey 时沿用已存密钥。
 */
import type { FastifyInstance } from "fastify"
import {
  ModelConfigError,
  PI_APIS,
  PRESET_DEFAULT_MODEL,
  PRESET_PROVIDER,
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

  /** 测试连接：用已保存 provider；可带未保存的 baseUrl/api/apiKey 覆盖（apiKey 为空则用已存密钥）。 */
  app.post("/api/admin/models/test", async (req, reply) => {
    const body = (req.body ?? {}) as { providerId?: string; model?: string; baseUrl?: string; api?: string; apiKey?: string }
    let saved
    try { saved = loadModelConfig(deps.baseDir).providers.find((p) => p.id === body.providerId) } catch { saved = undefined }
    const baseUrl = String(body.baseUrl || saved?.baseUrl || "").trim()
    const api = String(body.api || saved?.api || "openai-completions") as PiApi
    if (!baseUrl) return reply.code(400).send({ ok: false, error: "需要 API 地址" })
    let host = ""
    try { host = new URL(baseUrl).hostname } catch { return reply.code(400).send({ ok: false, error: "API 地址不合法" }) }
    if (!PI_APIS.includes(api)) return reply.code(400).send({ ok: false, error: "协议不支持" })
    ensureNoProxy([host])
    const apiKey = (typeof body.apiKey === "string" && body.apiKey.trim()) || saved?.apiKey || ""
    const result = await testProviderConnection({ baseUrl, api, apiKey }, body.model ? String(body.model) : undefined)
    return { ok: true, result }
  })
}
