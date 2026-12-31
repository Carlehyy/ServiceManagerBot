import { randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import { changeSchema, documentSchema, probeSchema, type Document, type Snapshot } from "./contract.js"
import { supportedEndpoint } from "./endpoint.js"
import { unchangedSelections } from "./selection.js"
import { budgetError, thinkingError } from "./parameters.js"
import { ModelStorage } from "./storage.js"
import { listModels, probeModel } from "./probe.js"

function registrationOnly(p: { kind: string; protocol: string; endpoint: string }) {
  return p.kind === "chat" && (p.protocol === "native" || !supportedEndpoint(p.endpoint))
}

function view({ revision, providers }: Document): Snapshot {
  return {
    revision,
    providers: providers.map(({ apiKey, engineId, ...p }) => ({
      ...p,
      registrationOnly: registrationOnly(p) || undefined,
      hasKey: !!apiKey,
      hasEngineId: !!engineId,
    })),
  }
}

function reject(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error })
}

function sameTarget(old: Document["providers"][number], next: Pick<typeof old, "endpoint" | "protocol" | "kind">) {
  return old.endpoint === next.endpoint && old.protocol === next.protocol && old.kind === next.kind
}

export function registerModelRoutes(app: FastifyInstance, directory: string) {
  // Never send JSON parser diagnostics (which may contain submitted credentials).
  app.setErrorHandler((err, _req, reply) => {
    reply.header("cache-control", "no-store")
    const status = (err as { statusCode?: number }).statusCode
    if (status === 413) return reject(reply, 413, "配置内容过长")
    if (status === 400) return reject(reply, 400, "请求格式不正确")
    return reject(reply, 503, "模型配置暂不可用")
  })
  const storage = new ModelStorage(directory)
  const attempts = new Map<number, number[]>()
  function load(req: FastifyRequest, reply: FastifyReply) {
    const user = req.authUser
    if (!user || user.role !== "user" || user.mustChangePassword || req.adminBearer || req.headers.authorization) {
      reject(reply, 403, "请使用普通成员账号登录")
      return
    }
    try {
      const raw = storage.read(user.id)
      return {
        owner: user.id,
        doc: documentSchema.parse(raw === undefined ? { version: 1, revision: 0, providers: [] } : raw),
      }
    } catch {
      reject(reply, 503, "无法读取模型配置，请联系管理员检查存储")
    }
  }
  const conflict = (reply: FastifyReply) => reject(reply, 409, "配置已更新，请关闭弹窗并刷新页面后重试")
  const invalid = (reply: FastifyReply) => reject(reply, 400, "请检查服务地址、模型名称、参数范围和重复项")
  const changed = (reply: FastifyReply) => reject(reply, 400, "服务地址或协议已变更，请重新填写密钥或明确清除")
  app.get("/api/models", async (req, reply) => {
    const state = load(req, reply)
    return state ? view(state.doc) : reply
  })
  // Single-process read, revision check and atomic replacement must remain synchronous.
  app.put("/api/models", { bodyLimit: 65536 }, async (req, reply) => {
    const state = load(req, reply)
    if (!state) return reply
    const { doc: original, owner } = state
    const doc = structuredClone(original)
    const command = changeSchema.safeParse(req.body)
    if (!command.success) return invalid(reply)
    const c = command.data
    if (doc.revision !== c.revision) return conflict(reply)
    const id = c.action === "save" ? c.provider.id : c.id
    const old = doc.providers.find((p) => p.id === id)
    if (id && !old) return reject(reply, 404, "配置不存在")
    if (c.action === "save") {
      const p = c.provider
      for (const m of p.models) {
        const error = budgetError(m) ?? (p.kind === "chat" && thinkingError(p, m))
        if (error) return reject(reply, 400, error)
      }
      if (old && old.kind !== p.kind) return invalid(reply)
      if (
        old &&
        !sameTarget(old, p) &&
        ((old.apiKey && c.apiKey === undefined) || (old.engineId && c.engineId === undefined))
      )
        return changed(reply)
      if (
        doc.providers.some(
          (other) => other.id !== id && other.kind === p.kind && other.name.toLowerCase() === p.name.toLowerCase(),
        )
      ) {
        return reject(reply, 400, "该分类已有同名服务，请更换名称")
      }
      // Editing cannot take another provider's preferred slot.
      for (const m of p.models) {
        m.preferred =
          p.enabled && !registrationOnly(p) &&
          m.enabled !== false &&
          !!old?.models.some((prev) => prev.slot === m.slot && prev.name === m.name && prev.preferred)
      }
      const next = {
        ...p,
        id: id ?? randomUUID(),
        apiKey: c.apiKey ?? old?.apiKey ?? "",
        engineId: c.engineId ?? old?.engineId ?? "",
      }
      if (old) doc.providers[doc.providers.indexOf(old)] = next
      else doc.providers.push(next)
    } else if (c.action === "delete") {
      doc.providers = doc.providers.filter((p) => p.id !== id)
    } else {
      const selected = old?.models.find((m) => m.slot === c.slot && m.name === c.name)
      if (!old?.enabled || !selected || selected.enabled === false) return invalid(reply)
      const prefer = !selected.preferred
      if (prefer && registrationOnly(old))
        return reject(reply, 400, "此服务仅可登记，对话首选须使用支持的公网 HTTPS 接口")
      for (const p of doc.providers)
        for (const m of p.models) if (m.slot === c.slot) m.preferred = prefer && m === selected
    }
    doc.unchangedSince = unchangedSelections(original, doc.providers)
    doc.revision++
    const next = documentSchema.safeParse(doc)
    if (!next.success) return invalid(reply)
    try {
      storage.write(owner, next.data)
    } catch {
      return reject(reply, 503, "保存失败，请检查配置存储或容量")
    }
    return view(next.data)
  })
  app.post("/api/models/probe", { bodyLimit: 16384 }, async (req, reply) => {
    const state = load(req, reply)
    if (!state) return reply
    const { owner, doc } = state
    const parsed = probeSchema.safeParse(req.body)
    if (!parsed.success) return invalid(reply)
    const input = parsed.data
    if (doc.revision !== input.revision) return conflict(reply)
    const old = doc.providers.find((p) => p.id === input.id)
    if (input.id && !old) return reject(reply, 404, "配置不存在")
    if (old && old.apiKey && input.apiKey === undefined && !sameTarget(old, input)) return changed(reply)
    if (input.action === "test" && !input.model) return invalid(reply)
    if (input.kind === "chat" && input.model && input.action === "test") {
      const model = { ...input, name: input.model, preferred: false, slot: "chat" as const }
      const error = budgetError(model) ?? thinkingError(input, model)
      if (error) return reject(reply, 400, error)
    }
    const now = Date.now()
    const recent = (attempts.get(owner) ?? []).filter((t) => now - t < 60000)
    if (recent.length >= 10) return reject(reply, 429, "测试过于频繁，请稍后重试")
    attempts.set(owner, [...recent, now])
    const args = { ...input, apiKey: input.apiKey ?? old?.apiKey ?? "", model: input.model ?? "" }
    try {
      if (input.action === "test") return await probeModel(args)
      const models = await listModels(args)
      return { models }
    } catch {
      return reject(reply, 502, "无法获取模型，请检查公网 HTTPS 地址、协议和密钥")
    }
  })
}
