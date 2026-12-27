/**
 * 智能路由接口：用户管理面（本人规则、密钥、执行记录、待办）与外部 Webhook 入站。
 *
 * 授权口径：
 * - 管理面只认真实登录会话，全局 Bearer 没有账号身份，一律 403；每个处理器内按 ownerId 复核，
 *   他人与不存在同形；
 * - 入站只认一次性签发的 Webhook 密钥，密钥属主决定事件进入谁的规则集；请求体不能声明属主、助手或权限；
 * - 所有响应 no-store；错误只回固定文案与稳定 code，不回显密钥、请求体、底层异常或路径。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { ITEM_FILTERS } from "./items.js"
import { assistantRequest, type AssistantSettings } from "./assistant.js"
import { z } from "zod"
import { randomUUID } from "node:crypto"
import type { AuthService } from "../admin/auth.js"
import { recordAdminAudit } from "../admin/audit.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { hashToken, tokenFromHeader } from "./keys.js"
import {
  ADMIN_PATH, BODY_LIMIT, INGEST_PATH, RoutingError, draftRulesSchema, eventSchema, label, revisionSchema, rulesSchema,
} from "./models.js"
import { isSameOriginRequest } from "../admin/auth.js"
import { projectAccess, ProjectError, routingTarget } from "../admin/projects.js"
import { PERSONAL } from "./assistant.js"
import type { SmartRoutingRuntime } from "./runtime.js"

interface RoutingRoutesDeps { projectFile?: string; baseDir: string; auth: AuthService }

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ ok: false, code, error })
}

function exactBody(body: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const actual = Object.keys(body)
  return actual.length === fields.length && fields.every(field => Object.hasOwn(body, field)) ? body as Record<string, unknown> : null
}

function pageOf(req: FastifyRequest): number | null {
  const raw = (req.query as { page?: unknown }).page
  if (raw === undefined) return 1
  const page = Number(raw)
  return Number.isSafeInteger(page) && page >= 1 && page <= 10_000 ? page : null
}

/** 处理器统一收口：业务拒绝按原状态返回，未知异常一律 500 固定文案。 */
async function guarded(reply: FastifyReply, work: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof ProjectError) return fail(reply, error.status, "project_error", error.message)
    if (error instanceof RoutingError) return fail(reply, error.status, error.code, error.message)
    return fail(reply, 500, "routing_failed", "操作未完成，请稍后重试")
  }
}

export function registerSmartRoutingRoutes(app: FastifyInstance, deps: RoutingRoutesDeps, runtime: SmartRoutingRuntime | null): void {
  if (!app.hasRequestDecorator("authUser")) app.decorateRequest("authUser", null)

  const projects = deps.projectFile ? projectAccess(app, deps.auth, deps.projectFile, "超级助理") : undefined
  const requireRuntime = (reply: FastifyReply): SmartRoutingRuntime | null => {
    if (!runtime) fail(reply, 503, "routing_unavailable", "智能路由暂时不可用，请稍后重试")
    return runtime
  }

  /** 身份：只认 Cookie 会话，并实时复核账号仍启用、已完成改密。 */
  const operator = (req: FastifyRequest, reply: FastifyReply) => {
    const user = req.authUser
    if (!user) { fail(reply, 403, "session_required", "请使用本人账号登录后管理智能路由"); return null }
    if (user.mustChangePassword) { fail(reply, 403, "password_change_required", "请先修改初始密码"); return null }
    const stamp = deps.auth.activeCredentialStamp(user.id)
    if (!stamp) { fail(reply, 401, "login_required", "请先登录"); return null }
    return { userId: stamp.id, version: stamp.credentialsVersion, username: user.username }
  }

  const view = (active: SmartRoutingRuntime, userId: number, version: number) => {
    const settings = active.store.settings(userId)
    const assistant = active.store.assistant(userId)
    const transition = active.store.transition(userId)
    return {
      enabled: settings.enabled,
      revision: settings.revision,
      rules: settings.rules.filter(rule => !rule.semantic),
      assistant,
      previousAgentId: assistant.agentId === PERSONAL ? transition?.legacyId : undefined,
      personal: active.personal(userId),
      legacyRules: active.store.legacyRules(userId),
      agents: active.agents(userId),
      keys: active.store.listKeys(userId, version),
      endpoint: INGEST_PATH,
      pendingCount: active.store.pendingCount(userId),
    }
  }

  const audit = (username: string, category: "名单与策略" | "外部集成", action: string, target: string, scope: string, allowed: boolean) =>
    recordAdminAudit({ baseDir: deps.baseDir, operator: username, category, action, target, scope, allowed })

  app.get(ADMIN_PATH, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    return guarded(reply, () => view(active, who.userId, who.version))
  })

  function validateProfile(active: SmartRoutingRuntime, owner: number, profile: AssistantSettings) {
    const own = new Set(active.agents(owner).map(agent => agent.id))
    const saved = active.store.assistant(owner)
    if (profile.agentId === PERSONAL && saved.agentId !== PERSONAL) {
      // Never turn the former coordinator or an unapproved account into a background delegate.
      if (profile.delegates.some(d => d.agentId === saved.agentId))
        throw new RoutingError(400, "agent_unavailable", "切换后请单独确认是否授权原助手协作")
    }
    if (profile.agentId === PERSONAL && profile.enabled && !active.personal(owner)?.ready) {
      throw new RoutingError(400, "agent_unavailable", "请先在超级助理设置中选择可用模型")
    }
    if ((profile.agentId && profile.agentId !== PERSONAL && !own.has(profile.agentId)) || profile.delegates.some(entry => !own.has(entry.agentId))) {
      throw new RoutingError(400, "agent_unavailable", "只能选择本人名下已启用的助手")
    }
  }

  app.post(`${ADMIN_PATH}/optimize`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const parsed = assistantRequest.safeParse(req.body)
    if (!parsed.success || !parsed.data.agentId || !parsed.data.principles)
      return fail(reply, 400, "invalid_assistant", "请先选择助理，填写处理习惯并核对协作名单")
    return guarded(reply, () => {
      validateProfile(active, who.userId, parsed.data)
      return active.optimize(who.userId, parsed.data)
    })
  })

  app.put(`${ADMIN_PATH}/assistant`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const parsed = assistantRequest.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, "invalid_assistant", "请检查超级助理、工作原则与委派名单")
    return guarded(reply, () => {
      const profile = parsed.data
      validateProfile(active, who.userId, profile)
      active.store.saveAssistant(who.userId, profile)
      audit(who.username, "名单与策略", "smart-routing-assistant", "smart-routing", profile.enabled ? "已启用" : "已停用", true)
      return view(active, who.userId, who.version)
    })
  })

  const draftRequest = z.strictObject({
    agentId: z.string().min(1).max(160),
    description: z.string().trim().min(1).max(1500).refine(value => !value.includes("\0")),
  })
  const previewRequest = eventSchema.pick({ source: true, type: true, title: true, body: true })
    .extend({ rules: draftRulesSchema, assistant: assistantRequest.optional() })

  app.post(`${ADMIN_PATH}/draft`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const parsed = draftRequest.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, "invalid_request", "请选择助手并输入 1 至 1500 字的规则描述")
    return guarded(reply, () => active.draft(who.userId, parsed.data.agentId, parsed.data.description))
  })

  app.post(`${ADMIN_PATH}/preview`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const parsed = previewRequest.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, "invalid_request", "请检查规则和样例消息")
    const { rules, assistant, ...sample } = parsed.data
    return guarded(reply, () => {
      if (assistant) validateProfile(active, who.userId, assistant)
      return active.preview(who.userId, rules, { ...sample, event_id: "preview" }, assistant)
    })
  })

  app.put(`${ADMIN_PATH}/settings`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const body = exactBody(req.body, ["enabled", "revision"])
    if (!body || typeof body.enabled !== "boolean" || !revisionSchema.safeParse(body.revision).success) {
      return fail(reply, 400, "invalid_request", "请求体格式不正确")
    }
    return guarded(reply, () => {
      active.store.saveEnabled(who.userId, body.enabled as boolean, body.revision as string)
      audit(who.username, "名单与策略", "smart-routing-toggle", "smart-routing", body.enabled ? "已启用" : "已暂停", true)
      return view(active, who.userId, who.version)
    })
  })

  app.put(`${ADMIN_PATH}/rules`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const body = exactBody(req.body, ["rules", "revision"])
    // 新建规则由服务端签发 id：客户端不需要自己生成，重复提交也不会撞号。
    const raw = body?.rules
    const withIds = Array.isArray(raw)
      ? raw.map(rule => rule && typeof rule === "object" && !Array.isArray(rule) && !Object.hasOwn(rule, "id") ? { ...rule, id: randomUUID() } : rule)
      : raw
    const parsed = body ? rulesSchema.safeParse(withIds) : null
    if (!body || !parsed?.success || !revisionSchema.safeParse(body.revision).success) {
      return fail(reply, 400, "invalid_request", "规则格式不正确：每条规则需要一个名称、至少一个条件和一个已启用的本人助手")
    }
    return guarded(reply, () => {
      // 目标助手只能是本人名下已启用的；他人助手、已停用助手与不存在同形，不泄露区别。
      const usable = new Set(active.agents(who.userId).map(agent => agent.id))
      if (parsed.data.some(rule => !usable.has(rule.agentId))) {
        throw new RoutingError(400, "agent_unavailable", "规则只能选择你名下已启用的助手")
      }
      active.store.saveRules(who.userId, parsed.data, body.revision as string)
      audit(who.username, "名单与策略", "smart-routing-rules-save", "smart-routing", `${parsed.data.length} 条规则`, true)
      return view(active, who.userId, who.version)
    })
  })

  app.post(`${ADMIN_PATH}/keys`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const body = exactBody(req.body, ["name"])
    const name = body ? label.safeParse(body.name) : null
    if (!name?.success) return fail(reply, 400, "invalid_name", "密钥名称须为 1 至 64 个字符")
    return guarded(reply, () => {
      const created = active.store.createKey(who.userId, name.data, who.version)
      audit(who.username, "外部集成", "smart-routing-key-create", created.key.id, "webhook", true)
      return reply.code(201).send(created)
    })
  })

  app.patch<{ Params: { id: string } }>(`${ADMIN_PATH}/keys/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const state = z.object({ active: z.boolean(), revision: z.number().int().nonnegative() }).strict().safeParse(req.body)
    if (!state.success) return fail(reply, 400, "invalid_channel", "通道状态或版本无效")
    return guarded(reply, () => {
      active.store.setChannel(who.userId, who.version, req.params.id, state.data.active, state.data.revision)
      audit(who.username, "外部集成", state.data.active ? "smart-routing-resume" : "smart-routing-pause", req.params.id, "webhook", true)
      return { ok: true }
    })
  })

  app.delete<{ Params: { id: string } }>(`${ADMIN_PATH}/keys/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    return guarded(reply, () => {
      if (!active.store.deleteKey(who.userId, req.params.id)) return fail(reply, 404, "key_not_found", "密钥不存在或已被撤销")
      audit(who.username, "外部集成", "smart-routing-key-revoke", req.params.id, "webhook", true)
      return { ok: true }
    })
  })

  app.get(`${ADMIN_PATH}/items`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const page = pageOf(req)
    if (page === null) return fail(reply, 400, "invalid_page", "页码无效")
    const filter = z.enum(ITEM_FILTERS).default("all").safeParse((req.query as { filter?: unknown }).filter)
    if (!filter.success) return fail(reply, 400, "invalid_filter", "事项筛选条件无效")
    const search = z.string().max(100).trim().default("").safeParse((req.query as { search?: unknown }).search)
    if (!search.success) return fail(reply, 400, "invalid_search", "搜索内容不能超过 100 个字符")
    return guarded(reply, () => {
      const result = active.store.items.list(who.userId, page, filter.data, search.data)
      if (!projects || req.authUser?.role !== "user" || !result.items.length || (req.query as { tasks?: string }).tasks !== "1") return result
      try {
        const linked = projects(who.userId).itemTasks(result.items.map(i => String(i.id)))
        return { ...result, items: result.items.map(i => {
          const task = linked.get(String(i.id))
          return task ? { ...i, task: { title: task.title, progress: task.progress, cancelled: task.cancelled, blocked: task.blocked } } : i
        }) }
      } catch { return result }
    })
  })

  app.get<{ Params: { id: string } }>(`${ADMIN_PATH}/items/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    return guarded(reply, () => {
      const detail = { ...active.store.items.detail(who.userId, req.params.id),
        decision: active.store.pendingForItem(who.userId, req.params.id) }
      if (!projects || req.authUser?.role !== "user") return detail
      try {
        return { ...detail, projectTask: projects(who.userId).itemTasks([req.params.id]).get(req.params.id), canLink: true }
      } catch { return { ...detail, projectUnavailable: true } }
    })
  })

  const link = z.strictObject({ updatedAt: z.int(), eventCount: z.int().positive(), target: routingTarget })
  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/items/:id/task`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    if (!projects || req.authUser?.role !== "user" || !isSameOriginRequest(req))
      return fail(reply, 403, "forbidden", "请使用成员账号登录")
    const parsed = link.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, "invalid_target", "请检查项目和任务信息")
    return guarded(reply, () => {
      const { item } = active.store.items.detail(who.userId, req.params.id)
      if (item.updatedAt !== parsed.data.updatedAt || item.eventCount !== parsed.data.eventCount)
        return fail(reply, 409, "item_changed", "事项已有更新，请重新核对进展")
      projects(who.userId).linkItem(req.params.id, parsed.data.target)
      return { ok: true }
    })
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/items/:id/close`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const updatedAt = exactBody(req.body, ["updatedAt"])?.updatedAt
    if (typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt)) return fail(reply, 400, "invalid_request", "事项版本无效")
    return guarded(reply, () => {
      active.store.closeItem(who.userId, req.params.id, updatedAt)
      return { ok: true }
    })
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/attention/:id/answer`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const option = exactBody(req.body, ["option"])?.option
    const answer = exactBody(req.body, ["answer"])?.answer
    const response = typeof option === "number" && Number.isInteger(option) && option >= 0 && option < 5 ? option
      : typeof answer === "string" && answer.length <= 1000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(answer) ? answer.trim() : ""
    if (response === "") return fail(reply, 400, "invalid_answer", "请选择一个方案或输入 1 至 1000 字的处理意见")
    return guarded(reply, () => {
      active.answer(who.userId, req.params.id, response)
      return { ok: true }
    })
  })

  app.get(`${ADMIN_PATH}/runs`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const page = pageOf(req)
    if (page === null) return fail(reply, 400, "invalid_page", "页码无效")
    const query = z.object({
      search: z.string().max(100).trim().default(""),
      status: z.enum(["accepted", "running", "completed", "failed", "cancelled", "interrupted", "ignored"]).optional(),
    }).safeParse(req.query)
    if (!query.success) return fail(reply, 400, "invalid_filter", "搜索词过长或执行状态无效")
    return guarded(reply, () => ({
      ...active.store.listRuns(who.userId, page, query.data.search, query.data.status),
      pendingCount: active.store.pendingCount(who.userId),
    }))
  })

  app.get<{ Params: { id: string } }>(`${ADMIN_PATH}/runs/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    return guarded(reply, () => {
      const run = active.store.getRun(who.userId, req.params.id)
      if (!run) return fail(reply, 404, "run_not_found", "执行记录不存在")
      return { run }
    })
  })

  app.get(`${ADMIN_PATH}/attention`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const page = pageOf(req)
    if (page === null) return fail(reply, 400, "invalid_page", "页码无效")
    return guarded(reply, () => active.store.listAttention(who.userId, page))
  })

  app.get(`${ADMIN_PATH}/attention/count`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    return guarded(reply, () => ({ pendingCount: active.store.pendingCount(who.userId) }))
  })

  app.patch<{ Params: { id: string } }>(`${ADMIN_PATH}/attention/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const body = exactBody(req.body, ["status"])
    if (!body || (body.status !== "handled" && body.status !== "ignored")) return fail(reply, 400, "invalid_request", "请求体格式不正确")
    return guarded(reply, () => {
      if (!active.store.updateAttention(who.userId, req.params.id, body.status as "handled" | "ignored")) {
        return fail(reply, 404, "attention_not_found", "待办不存在或已处理")
      }
      return { ok: true }
    })
  })
}

/**
 * 外部入站：只挂在 UI 入口，不经管理面的会话守卫。
 * 限流按真实连接地址与密钥分别计数，不信任 X-Forwarded-For。
 */
export function registerSmartRoutingIngest(app: FastifyInstance, deps: Pick<RoutingRoutesDeps, "auth">, runtime: SmartRoutingRuntime | null): void {
  const sourceLimiter = new McpRateLimiter(120, 60_000, () => Date.now(), 1024)
  const keyLimiter = new McpRateLimiter(20, 60_000)

  app.post(INGEST_PATH, {
    bodyLimit: BODY_LIMIT,
    errorHandler(error, _req, reply) {
      if (error.statusCode === 413) return fail(reply, 413, "request_too_large", "事件内容过大")
      if (error.statusCode === 400 || error.statusCode === 415) return fail(reply, 400, "invalid_request", "事件格式不正确")
      return fail(reply, 500, "routing_failed", "事件受理失败，请稍后重试")
    },
  }, async (req, reply) => {
    reply.header("cache-control", "no-store")
    const token = tokenFromHeader(req.headers.authorization)
    if (!token) return fail(reply, 401, "unauthorized", "Webhook 密钥无效")
    if (sourceLimiter.hit(req.ip) > 0) return fail(reply, 429, "rate_limited", "请求过于频繁，请稍后再试")
    if (!runtime) return fail(reply, 503, "routing_unavailable", "智能路由暂时不可用，请稍后再试")
    const key = runtime.store.findKey(hashToken(token))
    const stamp = key ? deps.auth.activeCredentialStamp(key.ownerId) : null
    // 改密或停用会推进凭据版本，旧密钥随之失效；密钥存储不可读时同样拒绝。
    if (!key || !stamp || stamp.credentialsVersion !== key.version) return fail(reply, 401, "unauthorized", "Webhook 密钥无效")
    if (keyLimiter.hit(key.id) > 0) return fail(reply, 429, "rate_limited", "请求过于频繁，请稍后再试")
    if (!runtime.store.channelOpen(key.id)) return fail(reply, 403, "channel_paused", "事件通道已暂停")
    const probe = exactBody(req.body, ["probe"])
    if (probe) {
      if (probe.probe !== key.id) return fail(reply, 400, "wrong_channel", "密钥与通道不匹配")
      return guarded(reply, () => {
        runtime.store.verifyChannel(key.id)
        return { verified: true }
      })
    }
    const event = eventSchema.safeParse(req.body)
    if (!event.success) return fail(reply, 400, "invalid_event", "事件格式不正确")
    return guarded(reply, () => {
      const accepted = runtime.ingest(key.ownerId, event.data, key.id)
      return reply.code(202).send({ ok: true, run: { id: accepted.id, status: accepted.status, replayed: accepted.replayed } })
    })
  })
}
