import { setTimeout as delay } from "node:timers/promises"
import { noticeAction, noticeClaim, noticePreference, noticeSettings } from "./notices.js"
import { proposeRequest, publishRequest, strategyPrompt, strategyDraft, discussionRequest, discussPrompt, parseDiscussion, validStrategyReply, validDiscussionReply } from "./strategy.js"
import { events, trace } from "./ledger.js"
import { routingTrace } from "./matcher.js"
/**
 * 智能路由接口：用户管理面（本人规则、密钥、执行记录、待办）与外部 Webhook 入站。
 *
 * 授权口径：
 * - 管理面只认真实登录会话，全局 Bearer 没有账号身份，一律 403；每个处理器内按 ownerId 复核，
 *   他人与不存在同形；
 * - 入站只认通道当前有效的 Webhook 密钥，密钥属主决定事件进入谁的规则集；请求体不能声明属主、助手或权限；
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
  ADMIN_PATH,
  BODY_LIMIT,
  INGEST_PATH,
  RoutingError,
  draftRulesSchema,
  eventSchema,
  label,
  revisionSchema,
  rulesSchema,
} from "./models.js"
import { isSameOriginRequest } from "../admin/auth.js"
import { projectAccess, ProjectError, routingTarget } from "../admin/projects.js"
import { PERSONAL } from "./assistant.js"
import type { SmartRoutingRuntime } from "./runtime.js"

interface RoutingRoutesDeps {
  projectFile?: string
  baseDir: string
  auth: AuthService
}

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ ok: false, code, error })
}

function exactBody(body: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const actual = Object.keys(body)
  return actual.length === fields.length && fields.every(field => Object.hasOwn(body, field))
    ? (body as Record<string, unknown>)
    : null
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
    if (!user) {
      fail(reply, 403, "session_required", "请使用本人账号登录后管理智能路由")
      return null
    }
    if (user.mustChangePassword) {
      fail(reply, 403, "password_change_required", "请先修改初始密码")
      return null
    }
    const stamp = deps.auth.activeCredentialStamp(user.id)
    if (!stamp) {
      fail(reply, 401, "login_required", "请先登录")
      return null
    }
    return { userId: stamp.id, version: stamp.credentialsVersion, username: user.username }
  }

  const view = (active: SmartRoutingRuntime, userId: number, version: number) => {
    const settings = active.store.settings(userId)
    const assistant = active.store.assistant(userId)
    const transition = active.store.transition(userId)
    const { autoOpen, revision } = noticePreference(active.store.db, userId)
    return {
      savedDraft: (() => {
        const row = active.store.db.prepare("SELECT * FROM sr_drafts WHERE owner=?").get(userId)
        return row ? { base: row.base, version: row.version, rules: JSON.parse(String(row.rules)) } : undefined
      })(),
      projects: (() => {
        try {
          return projects?.(userId).eventProjects() ?? []
        } catch {
          return []
        }
      })(),
      memberId: userId,
      noticePreference: { autoOpen, revision },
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

  const audit = (
    username: string,
    category: "名单与策略" | "外部集成",
    action: string,
    target: string,
    scope: string,
    allowed: boolean,
  ) => recordAdminAudit({ baseDir: deps.baseDir, operator: username, category, action, target, scope, allowed })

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
    if (
      (profile.agentId && profile.agentId !== PERSONAL && !own.has(profile.agentId)) ||
      profile.delegates.some(entry => !own.has(entry.agentId))
    ) {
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

  app.post(`${ADMIN_PATH}/strategy`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const input = proposeRequest.safeParse(req.body)
    if (!input.success) return fail(reply, 400, "invalid_request", "请输入处理要求，最多 1500 字")
    return guarded(reply, async () => {
      const state = view(active, who.userId, who.version)
      const { agentId, revision, assistantRevision } = input.data
      if (
        input.data.memberId !== who.userId ||
        revision !== state.revision ||
        assistantRevision !== state.assistant.revision
      )
        throw new RoutingError(409, "revision_conflict", "策略已更新，请重新生成")
      if (agentId === PERSONAL ? !state.personal?.ready : !state.agents.some(a => a.id === agentId))
        throw new RoutingError(400, "agent_unavailable", "请选择可用的本人助手")
      const text = await active.consult(who.userId, agentId, strategyPrompt(state, input.data), validStrategyReply)
      return strategyDraft(state, input.data, text)
    })
  })

  app.put(`${ADMIN_PATH}/strategy`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const input = publishRequest.safeParse(req.body)
    if (!input.success) return fail(reply, 400, "invalid_request", "请核对规则及助理设置")
    return guarded(reply, () => {
      if (input.data.memberId !== who.userId) throw new RoutingError(409, "account_changed", "登录账号已变化")
      const { assistant, rules, revision, expectedEnabled, enabled } = input.data
      const state = view(active, who.userId, who.version)
      const existing = new Map(state.rules.map(r => [r.id, r]))
      const parsed = rulesSchema.safeParse(rules.map(r => ({ ...r, id: r.id ?? randomUUID() })))
      if (
        !parsed.success ||
        rules.some(r => r.id && !existing.has(r.id)) ||
        state.rules.some(r => !rules.some(next => next.id === r.id))
      )
        throw new RoutingError(409, "revision_conflict", "请重新核对已有规则")
      if (
        (assistant.agentId !== state.assistant.agentId && !(assistant.agentId === PERSONAL && !state.assistant.agentId)) ||
        JSON.stringify(assistant.delegates) !== JSON.stringify(state.assistant.delegates)
      )
        throw new RoutingError(400, "invalid_grant", "请在工作策略中单独设置委派权限")
      validateProfile(active, who.userId, assistant)
      for (const r of parsed.data) {
        if (
          (r.agentId && !state.agents.some(a => a.id === r.agentId)) ||
          (r.channelId && !state.keys.some(k => k.id === r.channelId && !k.expired &&
            (k.active || !r.enabled || (r.id && existing.get(r.id)?.enabled && existing.get(r.id)?.channelId===r.channelId)))) ||
          (r.projectId && !state.projects.some(p => p.id === r.projectId)) ||
          (r.enabled && r.action === "assistant" && !assistant.enabled)
        )
          throw new RoutingError(400, "unavailable", "请核对通道、项目、指定助手与超级助理的可用状态")
      }
      active.store.savePlan(who.userId, revision, parsed.data, assistant, expectedEnabled, enabled)
      audit(who.username, "名单与策略", "smart-routing-strategy", "smart-routing", "确认处理方案", true)
      return view(active, who.userId, who.version)
    })
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/attention/:id/discuss`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const input = discussionRequest.safeParse(req.body)
    if (!input.success) return fail(reply, 400, "invalid_request", "请输入讨论内容，最多 1500 字")
    return guarded(reply, async () => {
      const item = active.store.question(who.userId, req.params.id)
      if (!item.itemId || item.conflict || !active.personal(who.userId)?.ready)
        throw new RoutingError(400, "unavailable", "请检查个人超级助理模型，或直接填写决定")
      const history = active.store.items.detail(who.userId, item.itemId).history
      const context = history.filter(row=>["event","answer","result"].includes(String(row.kind))).slice(-8)
        .map(row=>({ kind: row.kind, text:String(row.text).slice(0,1500) }))
      const text = await active.consult(who.userId, PERSONAL, discussPrompt(item, input.data, context), validDiscussionReply)
      active.store.question(who.userId, req.params.id)
      return parseDiscussion(text, input.data.text)
    })
  })

  // Long polling only sends a change signal. Read details under a fresh session check.
  app.get(`${ADMIN_PATH}/notices`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const { since, username, after } = req.query as { since?: string; username?: string; after?: string }
    const skipThrough = Number(after ?? 0)
    if (!Number.isSafeInteger(skipThrough) || skipThrough < 0) return fail(reply, 400, "invalid_notice", "提醒时间无效")
    if (username !== who.username) return fail(reply, 409, "account_changed", "登录账号已变化")
    return guarded(reply, async () => {
      if (since) {
        const controller = new AbortController()
        const stop = () => controller.abort()
        reply.raw.once("close", stop)
        try {
          for (let i = 0; i < 12 && !controller.signal.aborted; i++) {
            if (active.store.notices(who.userId, skipThrough).version !== since) return { changed: true }
            await delay(1500, undefined, { signal: controller.signal }).catch(() => {})
          }
          return { changed: false }
        } finally {
          reply.raw.off("close", stop)
        }
      }
      const state = active.store.notices(who.userId, skipThrough)
      const targets = state.delivered.length ? projects?.(who.userId).deliveryTargets(state.delivered.map(d=>String(d.op))) : undefined
      const deliveries=state.delivered.flatMap(d=>{
        const target=targets?.get(String(d.op))
        if (!target || target.task!==d.task) return []
        return [{...d,...target}]
      })
      const focus=(req.query as {focus?:string}).focus
      const {delivered: _privateRows,ready,...snapshot}=state
      return {
        ...snapshot, memberId: who.userId, asOf: Date.now(), deliveries, queue:ready,
        ready: ready.filter((n,i)=>i<3 || n.id===focus || n.id===snapshot.popup).map(n => ({ ...n, item: active.store.question(who.userId, n.id) })),
        username: who.username,
        canDiscuss: !!state.total && !!active.personal(who.userId)?.ready,
      }
    })
  })

  app.route({
    url: `${ADMIN_PATH}/notices`,
    method: ["PUT", "POST"],
    handler: async (req, reply) => {
      const who = operator(req, reply)
      if (!who) return reply
      if (req.authUser?.role !== "user" || !isSameOriginRequest(req))
        return fail(reply, 403, "session_required", "请从本人工作台管理提醒")
      const active = requireRuntime(reply)
      if (!active) return reply
      const input = (req.method === "PUT" ? noticeSettings : noticeClaim).safeParse(req.body)
      if (!input.success) return fail(reply, 400, "invalid_notice", "请核对提醒设置")
      const data = input.data
      if (data.memberId !== who.userId) return fail(reply, 409, "account_changed", "登录账号已变化")
      return guarded(reply, () => "autoOpen" in data
        ? active.store.setNoticePreference(who.userId, data.revision, data.autoOpen)
        : active.store.claimNotice(who.userId, data))
    },
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/notices/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const input = noticeAction.safeParse(req.body)
    if (!input.success) return fail(reply, 400, "invalid_notice", "请选择提醒时间")
    return guarded(reply, () => {
      active.store.notice(who.userId, req.params.id, input.data)
      return { ok: true }
    })
  })

  app.post<{ Params:{id:string} }>(`${ADMIN_PATH}/deliveries/:id`,async(req,reply)=>{
    const who=operator(req,reply)
    if(!who)return reply
    const active=requireRuntime(reply)
    if(!active)return reply
    const cmd=z.strictObject({action:z.enum(["shown","open","later","receive","revise"]),
      instruction:z.string().trim().min(1).max(1000).optional()}).safeParse(req.body)
    if(!cmd.success || (cmd.data.action==="revise")!==!!cmd.data.instruction)
      return fail(reply,400,"invalid_request","请核对操作和修改要求")
    return guarded(reply,()=>{
      const id=req.params.id
      const target=projects?.(who.userId).deliveryTargets([id]).get(id)
      if(!target || (cmd.data.action==="revise"&&!target.editable))
        return fail(reply,409,"delivery_changed","成果或任务已变化，请查看最新进展")
      if (cmd.data.action === "revise") active.revise(who.userId, id, cmd.data.instruction!)
      else active.store.delivery(who.userId, id, cmd.data.action)
      return {ok:true}
    })
  })

  const draftRequest = z.strictObject({
    agentId: z.string().min(1).max(160),
    description: z
      .string()
      .trim()
      .min(1)
      .max(1500)
      .refine(value => !value.includes("\0")),
  })
  const previewRequest = eventSchema.omit({ event_id: true }).extend({
    channelId: z.uuid().optional(),
    explainOnly: z.boolean().optional(),
    rules: draftRulesSchema,
    assistant: assistantRequest.optional(),
  })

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
    const { rules, assistant, channelId, explainOnly, ...sample } = parsed.data
    return guarded(reply, () => {
      if (assistant) validateProfile(active, who.userId, assistant)
      if (channelId && !active.store.keyActive(who.userId, channelId, who.version))
        throw new RoutingError(404, "channel", "通道不可用")
      const event = { ...sample, event_id: "preview" }
      const trace = routingTrace(rules, event, channelId)
      const hit = trace.index === null ? undefined : rules[trace.index]
      const profile = assistant ?? active.store.assistant(who.userId)
      if (explainOnly || hit?.action === "archive") {
        const mode = hit?.action === "archive" ? "archive" : hit?.agentId ? "direct" : profile.enabled ? "assistant" : "none"
        const settings = active.store.settings(who.userId)
        const target = hit?.agentId || profile.agentId
        const available =
          target === PERSONAL ? active.personal(who.userId)?.ready : active.agents(who.userId).some(a => a.id === target && a.online)
        const task =
          mode === "archive" || mode === "none"
            ? "不创建任务"
            : projects?.(who.userId).previewEvent(active.store.threadKey(channelId ?? null, event), hit?.projectId)
        return {
          ...trace,
          mode,
          task: mode === "assistant" && task ? "需要正式办理时：" + task : task,
          available,
          at: Date.now(),
          revision: settings.revision,
          enabled: settings.enabled,
          open: !channelId || active.store.channelOpen(channelId),
        }
      }
      return active.preview(who.userId, rules, event, assistant, channelId)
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
      ? raw.map(rule =>
          rule && typeof rule === "object" && !Array.isArray(rule) && !Object.hasOwn(rule, "id")
            ? { ...rule, id: randomUUID() }
            : rule,
        )
      : raw
    const parsed = body ? rulesSchema.safeParse(withIds) : null
    if (!body || !parsed?.success || !revisionSchema.safeParse(body.revision).success) {
      return fail(reply, 400, "invalid_request", "规则格式不正确：每条规则需要一个名称、至少一个条件和一个已启用的本人助手")
    }
    return guarded(reply, () => {
      // 目标助手只能是本人名下已启用的；他人助手、已停用助手与不存在同形，不泄露区别。
      const prior = active.store.settings(who.userId).rules
      const paused = new Set(active.store.listKeys(who.userId,who.version).filter(k=>!k.active).map(k=>k.id))
      if(parsed.data.some(r=>r.enabled && r.channelId && paused.has(r.channelId) &&
        !prior.some(old=>old.id===r.id && old.enabled && old.channelId===r.channelId)))
        throw new RoutingError(409,"channel_changed","通道未接收，请先停用该规则或恢复通道")
      const usable = new Set(active.agents(who.userId).map(agent => agent.id))
      if (
        parsed.data.some(
          rule =>
            (rule.agentId && !usable.has(rule.agentId)) ||
            (rule.channelId && !active.store.keyActive(who.userId, rule.channelId, who.version)),
        )
      ) {
        throw new RoutingError(400, "agent_unavailable", "规则只能选择你名下已启用的助手")
      }
      if (parsed.data.some(rule => rule.projectId)) {
        const targets = new Set(
          projects?.(who.userId)
            .eventProjects()
            .map(p => p.id),
        )
        if (parsed.data.some(r => r.projectId && !targets.has(r.projectId)))
          throw new RoutingError(400, "project", "项目不可写，请重新选择")
      }
      active.store.saveRules(who.userId, parsed.data, body.revision as string)
      audit(who.username, "名单与策略", "smart-routing-rules-save", "smart-routing", `${parsed.data.length} 条规则`, true)
      return view(active, who.userId, who.version)
    })
  })

  app.patch<{ Params: { id: string } }>(`${ADMIN_PATH}/channels/:id`, async (req, reply) => {
    const who = operator(req, reply),
      active = who && requireRuntime(reply)
    if (!who || !active) return reply
    const body = z.strictObject({ name: label, revision: z.int().nonnegative() }).safeParse(req.body)
    if (!body.success) return fail(reply, 400, "invalid_channel", "请核对通道名称")
    return guarded(reply, () => {
      active.store.renameChannel(who.userId, who.version, req.params.id, body.data.name, body.data.revision)
      return { ok: true }
    })
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/channels/:id/reveal`, async (req, reply) => {
    reply.header("cache-control", "no-store")
    const who = operator(req, reply)
    if (!who) return reply
    if (!isSameOriginRequest(req)) return fail(reply, 403, "session_required", "请从本人工作台查看密钥")
    const active = requireRuntime(reply)
    if (!active) return reply
    const body = z.strictObject({ revision: z.int().nonnegative() }).safeParse(req.body)
    if (!body.success) return fail(reply, 400, "invalid_revision", "请检查通道版本")
    return guarded(reply, () => {
      const token = active.store.revealKey(who.userId, who.version, req.params.id, body.data.revision)
      audit(who.username, "外部集成", "smart-routing-key-reveal", req.params.id, "webhook", true)
      return { token }
    })
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/channels/:id/rotate`, async (req, reply) => {
    const who = operator(req, reply),
      active = who && requireRuntime(reply)
    if (!who || !active) return reply
    const revision = z
      .int()
      .nonnegative()
      .safeParse(exactBody(req.body, ["revision"])?.revision)
    if (!revision.success) return fail(reply, 400, "invalid_revision", "请检查通道版本")
    reply.header("cache-control", "no-store")
    return guarded(reply, () => {
      const rotated = active.store.rotate(who.userId, who.version, req.params.id, revision.data)
      audit(who.username, "外部集成", "smart-routing-key-rotate", req.params.id, "webhook", true)
      return rotated
    })
  })

  app.post<{ Params: { id: string } }>(`${ADMIN_PATH}/channels/:id/test`, async (req, reply) => {
    const who = operator(req, reply),
      active = who && requireRuntime(reply)
    if (!who || !active) return reply
    return guarded(reply, () => {
      const channel = req.params.id
      if (!active.store.keyActive(who.userId, channel, who.version)) throw new RoutingError(404, "channel", "通道不可用")
      const nonce = randomUUID()
      active.store.db
        .prepare("INSERT OR REPLACE INTO sr_samples(channel,nonce,expires) VALUES(?,?,?)")
        .run(channel, nonce, Date.now() + 1800000)
      return { nonce }
    })
  })

  app.post(`${ADMIN_PATH}/keys`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const body = exactBody(req.body, ["name"]) ?? exactBody(req.body, ["name", "separate"])
    if (body && "separate" in body && typeof body.separate !== "boolean") return fail(reply, 400, "invalid_channel", "请选择处理方式")
    const name = body ? label.safeParse(body.name) : null
    if (!name?.success) return fail(reply, 400, "invalid_name", "密钥名称须为 1 至 64 个字符")
    return guarded(reply, () => {
      reply.header("cache-control", "no-store")
      const created = active.store.createKey(who.userId, name.data, who.version, body?.separate === true)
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
      audit(
        who.username,
        "外部集成",
        state.data.active ? "smart-routing-resume" : "smart-routing-pause",
        req.params.id,
        "webhook",
        true,
      )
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
    const filter = z
      .enum(ITEM_FILTERS)
      .default("all")
      .safeParse((req.query as { filter?: unknown }).filter)
    if (!filter.success) return fail(reply, 400, "invalid_filter", "事项筛选条件无效")
    const search = z
      .string()
      .max(100)
      .trim()
      .default("")
      .safeParse((req.query as { search?: unknown }).search)
    if (!search.success) return fail(reply, 400, "invalid_search", "搜索内容不能超过 100 个字符")
    return guarded(reply, () => {
      const result = active.store.items.list(who.userId, page, filter.data, search.data)
      if (!projects || req.authUser?.role !== "user" || !result.items.length || (req.query as { tasks?: string }).tasks !== "1")
        return result
      try {
        const linked = projects(who.userId).itemTasks(result.items.map(i => String(i.id)))
        const pending = new Set(active.store.db.prepare(`SELECT d.item FROM sr_deliveries d
          JOIN sr_items i ON i.id=d.item AND i.current_run=d.op
          WHERE d.owner=? AND d.received IS NULL AND i.status='completed' AND d.item IN (SELECT value FROM json_each(?))`)
          .all(who.userId, JSON.stringify(result.items.map(i=>i.id))).map(row=>row.item))
        return {
          ...result,
          items: result.items.map(i => {
            const task = linked.get(String(i.id))
            return task
              ? { ...i, task: { awaiting:pending.has(String(i.id)),submitted: task.submitted, resultVersion: task.resultVersion, projectId:task.projectId,taskId:task.taskId,project:task.project,title: task.title, progress: task.progress, cancelled: task.cancelled, blocked: task.blocked } }
              : i
          }),
        }
      } catch {
        return result
      }
    })
  })

  app.get<{ Params: { id: string } }>(`${ADMIN_PATH}/items/:id`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    return guarded(reply, () => {
      const detail = {
        ...active.store.items.detail(who.userId, req.params.id),
        decision: active.store.pendingForItem(who.userId, req.params.id),
      }
      if (!projects || req.authUser?.role !== "user") return detail
      try {
        return { ...detail, projectTask: projects(who.userId).itemTasks([req.params.id]).get(req.params.id), canLink: true }
      } catch {
        return { ...detail, projectUnavailable: true }
      }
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
    const choice = z.strictObject({choice:z.enum(["reuse","split","retry","reanalyze"])}).safeParse(req.body)
    const response = choice.success ? choice.data :
      typeof option === "number" && Number.isInteger(option) && option >= 0 && option < 5
        ? option
        : typeof answer === "string" && answer.length <= 1000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(answer)
          ? answer.trim()
          : ""
    if (response === "") return fail(reply, 400, "invalid_answer", "请选择一个方案或输入 1 至 1000 字的处理意见")
    return guarded(reply, () => {
      active.answer(who.userId, req.params.id, response)
      return { ok: true }
    })
  })

  app.put(`${ADMIN_PATH}/draft`, async (req, reply) => {
    const who = operator(req, reply),
      active = who && requireRuntime(reply)
    if (!who || !active) return reply
    const parsed = z
      .strictObject({ version: z.int().nonnegative(), base: revisionSchema, rules: draftRulesSchema })
      .safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, "draft", "请检查草稿条件")
    const { version, base, rules } = parsed.data
    return guarded(reply, () => {
      const changed = active.store.db
        .prepare(
          `INSERT INTO sr_drafts(owner,version,rules,base)
        SELECT ?,?,?,? WHERE ?=0 OR EXISTS(SELECT 1 FROM sr_drafts WHERE owner=? AND version=?)
        ON CONFLICT(owner) DO UPDATE SET version=excluded.version,rules=excluded.rules,base=excluded.base
        WHERE sr_drafts.version=?`,
        )
        .run(who.userId, version + 1, JSON.stringify(rules), base, version, who.userId, version, version)
      if (!changed.changes) throw new RoutingError(409, "draft", "另一窗口已修改草稿，请先刷新")
      return { version: version + 1 }
    })
  })

  app.get(`${ADMIN_PATH}/events`, async (req, reply) => {
    const who = operator(req, reply),
      active = who && requireRuntime(reply)
    if (!who || !active) return reply
    const page = pageOf(req)
    const query = z
      .object({ task: z.uuid().optional(), search: z.string().max(100).trim().default(""), pending: z.literal("1").optional(), archived:z.literal("1").optional() })
      .safeParse(req.query)
    if (!page || !query.success) return fail(reply, 400, "filter", "筛选条件无效")
    return guarded(reply, () => events(active.store.db, who.userId, page, query.data.search, query.data.task, !!query.data.pending, !!query.data.archived))
  })
  app.get<{ Params: { id: string } }>(`${ADMIN_PATH}/events/:id`, async (req, reply) => {
    const who = operator(req, reply),
      active = who && requireRuntime(reply)
    if (!who || !active) return reply
    const q = z.object({ after: z.coerce.number().int().nonnegative().default(0) }).safeParse(req.query)
    if (!q.success) return fail(reply, 400, "cursor", "步骤位置无效")
    return guarded(reply, () => {
      const entry = trace(active.store.db, who.userId, req.params.id, q.data.after)
      if (!entry) return fail(reply, 404, "event", "消息不存在")
      const item = String(entry.event.item ?? "")
      let task, results, versions
      try {
        const access = projects?.(who.userId)
        task = access?.itemTasks([item]).get(item)
        if (task?.submitted && access) {
          const page = access.versions(task.taskId,{})
          versions=page.items.map(v=>({op:v.op, version:v.version, adopted:v.adopted}))
          results=access.results(task.taskId)
        }
      } catch {
        task = null
      }
      return { ...entry, task, results, versions, decision: active.store.pendingForItem(who.userId, item)?.id }
    })
  })

  app.get(`${ADMIN_PATH}/runs`, async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return reply
    const active = requireRuntime(reply)
    if (!active) return reply
    const page = pageOf(req)
    if (page === null) return fail(reply, 400, "invalid_page", "页码无效")
    const query = z
      .object({
        search: z.string().max(100).trim().default(""),
        status: z.enum(["accepted", "running", "completed", "failed", "cancelled", "interrupted", "ignored"]).optional(),
      })
      .safeParse(req.query)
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
    if (!body || (body.status !== "handled" && body.status !== "ignored"))
      return fail(reply, 400, "invalid_request", "请求体格式不正确")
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
export function registerSmartRoutingIngest(
  app: FastifyInstance,
  deps: Pick<RoutingRoutesDeps, "auth">,
  runtime: SmartRoutingRuntime | null,
): void {
  const sourceLimiter = new McpRateLimiter(120, 60_000, () => Date.now(), 1024)
  const keyLimiter = new McpRateLimiter(20, 60_000)

  for (const path of [INGEST_PATH, "/api/smart-routing/test-ingest"])
    app.post(
      path,
      {
        bodyLimit: BODY_LIMIT,
        errorHandler(error, _req, reply) {
          if (error.statusCode === 413) return fail(reply, 413, "request_too_large", "事件内容过大")
          if (error.statusCode === 400 || error.statusCode === 415) return fail(reply, 400, "invalid_request", "事件格式不正确")
          return fail(reply, 500, "routing_failed", "事件受理失败，请稍后重试")
        },
      },
      async (req, reply) => {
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
        if (path !== INGEST_PATH) {
          const body = z.strictObject({ nonce: z.uuid(), event: eventSchema }).safeParse(req.body)
          if (!body.success) return fail(reply, 400, "invalid_sample", "请核对字段 " + body.error.issues[0]?.path.join("."))
          return guarded(reply, () => {
            const result = runtime.store.db
              .prepare("UPDATE sr_samples SET sample=?,nonce=NULL WHERE channel=? AND nonce=? AND expires>?")
              .run(JSON.stringify(body.data.event), key.id, body.data.nonce, Date.now())
            if (!result.changes) return fail(reply, 409, "expired", "测试已过期，请重新开始")
            return { verified: true }
          })
        }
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
          const eventRef = runtime.store.db
            .prepare("SELECT ref FROM sr_inbox WHERE owner=? AND run=?")
            .get(key.ownerId, accepted.id)?.ref
          return reply
            .code(202)
            .send({ ok: true, eventRef, run: { id: accepted.id, status: accepted.status, replayed: accepted.replayed } })
        })
      },
    )
}
