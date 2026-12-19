import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { AcpConnection, AcpElicitationRequest } from "../agent/acp/stdio.js"
import type { ManagedAgent } from "../agent/acp/registry.js"
import { AcpError, ACP_ERROR } from "../agent/acp/stdio.js"
import type { AdminDeps } from "./routes.js"
import { DigitalEmployeeStore, type EmployeeAsk, type EmployeeConversation, type EmployeeEvent, type EmployeeMessage } from "./digital-employee-store.js"
import { log } from "../logger.js"

const MAX_TEXT = 12_000
const POLL_MAX = 200
const RUN_TIMEOUT_MS = 10 * 60_000
const MAX_ACTIVE_RUNS = 4
/** 回复正文边生成边展示的节流间隔：页面约 1.2 秒轮询一次，更频繁的保存没有收益。 */
const PARTIAL_FLUSH_MS = 600
const NO_CONVERSATION = "会话不存在或无权访问"
const NO_AGENT = "助手不存在或无权访问"
/** 数值答案的严格十进制写法：不带首尾空白、正号、指数或十六进制前缀；小数写法的小数点两侧都必须有数字。 */
const DECIMAL_TEXT = /^-?\d+(?:\.\d+)?$/
const INTEGER_TEXT = /^-?\d+$/
const MESSAGE_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "system"])
const MESSAGE_STATUSES: ReadonlySet<string> = new Set(["complete", "running", "failed", "interrupted"])
const CONVERSATION_STATUSES: ReadonlySet<string> = new Set(["idle", "running", "waiting_input", "interrupted"])

type ActiveRun = { controller: AbortController; connection: AcpConnection | null; sessionId: string | null; asks: Map<string, { requestId: number | string; sessionId: string }>; done: Promise<void> | null }
type ConversationLease = { connection: AcpConnection; sessionId: string; fingerprint: string; lastUsed: number }

export interface DigitalEmployeeRuntime {
  store: DigitalEmployeeStore
  runs: Map<string, ActiveRun>
  leases: Map<string, ConversationLease>
  close(): Promise<void>
}

export function createDigitalEmployeeRuntime(store: DigitalEmployeeStore): DigitalEmployeeRuntime {
  const runs = new Map<string, ActiveRun>()
  const leases = new Map<string, ConversationLease>()
  const reclaimTimer = setInterval(() => {
    const now = Date.now()
    for (const [id, lease] of leases) {
      if (runs.has(id)) continue
      if (!lease.connection.alive || now - lease.lastUsed > 5 * 60_000) {
        lease.connection.close()
        leases.delete(id)
      }
    }
  }, 60_000)
  reclaimTimer.unref()
  return {
    store, runs, leases,
    async close() {
      clearInterval(reclaimTimer)
      for (const run of runs.values()) { run.controller.abort(); run.connection?.close() }
      await Promise.allSettled([...runs.values()].flatMap(run => run.done ? [run.done] : []))
      for (const lease of leases.values()) lease.connection.close()
      runs.clear()
      leases.clear()
    },
  }
}

export function registerDigitalEmployeeRoutes(app: FastifyInstance, deps: AdminDeps, runtime: DigitalEmployeeRuntime): void {
  const registry = deps.loader.acpRegistry
  const store = runtime.store
  const leases = runtime.leases

  function operator(req: FastifyRequest, reply: FastifyReply) {
    // 对话必须绑定真实 Cookie 账号；即使请求同时带全局 Bearer，也不借用其管理员身份代跑他人助手。
    if (!req.authUser) {
      reply.code(403).send({ ok: false, error: "需要使用个人账号登录后才能访问数字员工聊天", code: "session_required" })
      return null
    }
    if (req.authUser.mustChangePassword) {
      reply.code(403).send({ ok: false, error: "请先修改初始密码，再使用数字员工聊天", code: "password_change_required" })
      return null
    }
    return { userId: req.authUser.id }
  }

  function ownConversation(req: FastifyRequest, reply: FastifyReply, id: string) {
    const who = operator(req, reply)
    if (!who) return null
    const conversation = store.get(id, who.userId)
    if (!conversation || conversation.ownerId !== who.userId) {
      reply.code(404).send({ ok: false, error: NO_CONVERSATION }); return null
    }
    const agent = registry.catalog().agents.get(conversation.agentId)
    if (!agent || agent.ownerId !== who.userId) {
      reply.code(404).send({ ok: false, error: NO_CONVERSATION }); return null
    }
    return { who, conversation, agent }
  }

  app.get("/api/admin/digital-employee/agents", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const agents = [...registry.catalog().agents.values()]
      .filter(agent => agent.ownerId === who.userId)
      .map(agent => ({ id: agent.id, name: agent.name, description: agent.profile.preset, offline: agent.offline }))
    return { agents }
  })

  app.get("/api/admin/digital-employee/conversations", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const query = req.query as { agentId?: unknown }
    const agentId = typeof query.agentId === "string" ? query.agentId : undefined
    const { agents } = registry.catalog()
    const conversations = store.list(who.userId).filter(item => !agentId || item.agentId === agentId)
      .filter(item => agents.get(item.agentId)?.ownerId === who.userId)
    return { conversations }
  })

  app.post("/api/admin/digital-employee/conversations", async (req, reply) => {
    const who = operator(req, reply)
    if (!who) return
    const body = (req.body ?? {}) as { agentId?: unknown; title?: unknown }
    const agentId = typeof body.agentId === "string" ? body.agentId : ""
    const agent = registry.catalog().agents.get(agentId)
    if (!agent || agent.ownerId !== who.userId) return reply.code(404).send({ ok: false, error: NO_AGENT })
    if (agent.offline) return reply.code(409).send({ ok: false, error: "助手所在电脑当前未连接" })
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : "新会话"
    // 没有指定标题时，如果这个助手下已经有一个还没发过消息的会话，直接回到它，不再新建一个空的「新会话」。
    return { conversation: title === "新会话" ? (store.findEmpty(who.userId, agentId) ?? store.create(who.userId, agentId, title)) : store.create(who.userId, agentId, title) }
  })

  app.get<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/messages", async (req, reply) => {
    const scope = ownConversation(req, reply, req.params.id)
    if (!scope) return
    const { id, status } = scope.conversation
    return {
      messages: store.messages(id).map(publicMessage), asks: store.pendingAsks(id).map(publicAsk),
      // 已回答的提问随聊天记录返回，页面据此在对应回复前显示当时的问答。
      askHistory: store.asks(id).filter(ask => ask.status === "answered").map(publicAsk),
      status, lastEventId: store.latestEventId(id),
    }
  })

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/api/admin/digital-employee/conversations/:id/events", async (req, reply) => {
    const scope = ownConversation(req, reply, req.params.id)
    if (!scope) return
    const afterValue = req.query.after ?? "0"
    // after=latest 只定位游标：取本会话当前最大事件 id，下面按该游标取事件（此刻为空），调用方据此从现在开始轮询而不重放历史。
    const after = afterValue === "latest" ? store.latestEventId(scope.conversation.id) : /^\d{1,16}$/.test(afterValue) ? Number(afterValue) : Number.NaN
    if (!Number.isSafeInteger(after) || after < 0) return reply.code(400).send({ ok: false, error: "事件游标无效" })
    const fetched = store.events(scope.conversation.id, after, POLL_MAX)
    // 损坏的事件（payload 解不出或形状不对）直接过滤，不让单条坏记录把整个轮询接口变成 500；
    // 游标与 hasMore 按实际取到的行计算，坏记录不会让客户端停在同一位置反复拉取。
    const events = fetched.flatMap(renderEvent)
    return { events, lastEventId: fetched.at(-1)?.id ?? after, hasMore: fetched.length === POLL_MAX, status: store.get(scope.conversation.id, scope.conversation.ownerId)?.status ?? "idle" }
  })

  app.post<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/messages", async (req, reply) => {
    const scope = ownConversation(req, reply, req.params.id)
    if (!scope) return
    const body = (req.body ?? {}) as { clientMessageId?: unknown; text?: unknown }
    const clientMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId : ""
    const text = typeof body.text === "string" ? body.text.trim() : ""
    if (!/^[\w-]{8,100}$/.test(clientMessageId) || !text || text.length > MAX_TEXT || /\u0000/.test(text)) {
      return reply.code(400).send({ ok: false, error: `消息内容无效，文本须为 1 至 ${MAX_TEXT} 字符并提供有效请求 ID` })
    }
    const prior = store.findClientMessage(scope.conversation.id, clientMessageId)
    if (prior) return { message: publicMessage(prior), conversation: scope.conversation }
    if (scope.conversation.status === "running" || scope.conversation.status === "waiting_input") {
      return reply.code(409).send({ ok: false, error: "该会话已有未完成的助手运行" })
    }
    if (activeRuns.size >= MAX_ACTIVE_RUNS) return reply.code(429).send({ ok: false, error: "当前数字员工运行数量已达上限，请稍后重试" })
    if (scope.agent.offline) return reply.code(409).send({ ok: false, error: "助手所在电脑当前未连接" })
    // 用户消息、两条消息事件与「运行中」的助手回复由 store 在一个事务里写入，中途失败时整轮回滚。
    // 幂等重放与会话是否仍在运行的判断也在事务内，这里只处理它的结果。
    const turn = store.startTurn(scope.conversation.id, text, clientMessageId)
    if (turn.kind === "replayed") return { message: publicMessage(turn.userMessage) }
    if (turn.kind === "busy") return reply.code(409).send({ ok: false, error: "该会话已有未完成的助手运行" })
    const active: ActiveRun = { controller: new AbortController(), connection: null, sessionId: null, asks: new Map(), done: null }
    const runKey = scope.conversation.id
    activeRuns.set(runKey, active)
    // runPrompt 自己保证不 reject；这里仍接住任何漏网的收尾异常并记日志，
    // 避免形成没有人消费的 rejection（默认会让整个进程退出）。
    active.done = runPrompt(scope.agent, scope.conversation, text, turn.replyMessage, active).then(
      () => undefined,
      (error: unknown) => { log("数字员工", `会话 ${scope.conversation.id} 本轮收尾异常: ${errorText(error)}`) },
    ).finally(() => {
      if (activeRuns.get(runKey) === active) activeRuns.delete(runKey)
    })
    return { message: publicMessage(turn.userMessage), conversation: store.get(runKey, scope.conversation.ownerId) }
  })

  app.post<{ Params: { id: string; askId: string } }>("/api/admin/digital-employee/conversations/:id/asks/:askId/answer", async (req, reply) => {
    const scope = ownConversation(req, reply, req.params.id)
    if (!scope) return
    const active = activeRuns.get(scope.conversation.id)
    const ask = store.getAsk(req.params.askId, scope.conversation.id)
    if (!active || !ask || ask.status !== "pending") return reply.code(409).send({ ok: false, error: "问题已结束或不存在，请刷新会话" })
    const body = (req.body ?? {}) as { answers?: unknown }
    const pending = active.asks.get(ask.id)
    // 问题列表形状不对说明这条 ASK 记录已损坏：按无法回答处理，不让它把接口变成 500。
    const fields = askFields(ask.payload)
    if (!pending || !Array.isArray(body.answers) || !fields) return reply.code(400).send({ ok: false, error: "回答格式无效" })
    if (body.answers.length !== fields.length) return reply.code(400).send({ ok: false, error: "回答数量与问题不匹配" })
    const content: Record<string, string | number | boolean | string[]> = {}
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]!
      const raw = body.answers[index]
      if (!Array.isArray(raw) || raw.some(item => typeof item !== "string")) return reply.code(400).send({ ok: false, error: "回答格式无效" })
      const values = raw as string[]
      if (field.required && values.length === 0) return reply.code(400).send({ ok: false, error: "请回答所有必填问题" })
      if (!values.length) continue
      if (field.type !== "array" && values.length !== 1) return reply.code(400).send({ ok: false, error: "每道单选题只能提交一个答案" })
      if (field.type === "array") {
        if (new Set(values).size !== values.length) return reply.code(400).send({ ok: false, error: "多选答案不能重复" })
        if (values.length > (field.maxItems ?? 50) || values.length < (field.minItems ?? 0) || values.some(value => !field.options?.some(option => option.value === value))) return reply.code(400).send({ ok: false, error: "多选答案不符合问题要求" })
        if (values.length) content[field.name] = values
      } else if (field.type === "boolean") {
        if (values.length && values[0] !== "true" && values[0] !== "false") return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        if (values.length) content[field.name] = values[0] === "true"
      } else if (field.type === "number" || field.type === "integer") {
        // 数值答案只认严格的十进制写法（整数不带小数点，小数点两侧都有数字）。空白、首尾空格、
        // 十六进制（0x1F）、指数（1e3）、Infinity、NaN 经 Number() 会被悄悄变成 0 或别的数值，一律拒绝。
        const value = values[0]!
        if (!(field.type === "integer" ? INTEGER_TEXT : DECIMAL_TEXT).test(value)) return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        const number = Number(value)
        if (!Number.isFinite(number) || (field.type === "integer" && !Number.isSafeInteger(number)) || (field.minimum !== undefined && number < field.minimum) || (field.maximum !== undefined && number > field.maximum)) return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        content[field.name] = number
      } else {
        const value = values[0] ?? ""
        if (field.required && !value.trim() || value.length > (field.maxLength ?? 4000) || value.length < (field.minLength ?? 0) || (field.options?.length && value && !field.options.some(option => option.value === value))) return reply.code(400).send({ ok: false, error: "答案不符合问题要求" })
        if (value) content[field.name] = value
      }
    }
    const outcome = active.connection?.answerElicitation(pending.requestId, { action: "accept", content }, pending.sessionId)
    if (outcome !== "ok") return reply.code(409).send({ ok: false, error: "问题已结束或回答未能提交" })
    // ASK 置为已回答、会话回到运行中与状态事件由 store 在一个事务里写入。
    store.answerAsk(scope.conversation.id, ask.id, body.answers as string[][])
    active.asks.delete(ask.id)
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>("/api/admin/digital-employee/conversations/:id/cancel", async (req, reply) => {
    const scope = ownConversation(req, reply, req.params.id)
    if (!scope) return
    const active = activeRuns.get(scope.conversation.id)
    if (active) {
      active.controller.abort()
      active.connection?.close()
      const lease = leases.get(scope.conversation.id)
      lease?.connection.close()
      leases.delete(scope.conversation.id)
      await active.done
    }
    // 收敛遗留的运行态：运行中的助手回复（连同对应的消息事件）、待答 ASK 与会话状态一次事务改为「已中断」。
    // 活动运行由上面的中止完成收尾，这里只补它没写成的那部分；没有活动运行时（上次运行不在本进程里结束、
    // 或收尾写库失败）全靠这一步，否则运行中的回复会一直挂着。没有遗留时不写入任何内容。
    store.interrupt(scope.conversation.id)
    return { ok: true }
  })

  /** 本轮收尾写库：失败时只记日志。runPrompt 必须正常结束，否则会留下没有人消费的 rejection。 */
  function settleRun(conversationId: string, messageId: string, status: "complete" | "failed" | "interrupted", content: string): void {
    try {
      store.finishRun(conversationId, messageId, content, status)
    } catch (error) {
      log("数字员工", `会话 ${conversationId} 本轮收尾写库失败，运行态将在取消或重启时收敛: ${errorText(error)}`)
    }
  }

  async function runPrompt(agent: ManagedAgent, conversation: EmployeeConversation, text: string, message: EmployeeMessage, active: ActiveRun): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException("运行超时", "TimeoutError"))
      active.connection?.close()
    }, RUN_TIMEOUT_MS)
    const signal = AbortSignal.any([active.controller.signal, controller.signal])
    let connection: AcpConnection | null = null
    let sessionId: string | null = null
    // 回复进度的节流状态：本轮结束后在 finally 里清掉未触发的保存。
    let latestText: string | null = null
    let lastFlush = 0
    let flushTimer: NodeJS.Timeout | null = null
    let permissionDenials = 0
    try {
      const currentAgent = registry.catalog().agents.get(agent.id)
      if (!currentAgent || currentAgent.ownerId !== conversation.ownerId || currentAgent.fingerprint !== agent.fingerprint || currentAgent.offline) throw new Error("助手配置或连接状态已变化，请刷新后重试")
      const cached = leases.get(conversation.id)
      if (cached && cached.fingerprint === agent.fingerprint && cached.connection.alive) {
        cached.lastUsed = Date.now()
        connection = cached.connection
        sessionId = cached.sessionId
      } else {
        cached?.connection.close()
        leases.delete(conversation.id)
        const now = Date.now()
        for (const [id, lease] of leases) {
          if (activeRuns.has(id)) continue
          if (!lease.connection.alive || now - lease.lastUsed > 5 * 60_000) {
            lease.connection.close()
            leases.delete(id)
          }
        }
        if (leases.size >= 8) {
          const oldest = [...leases.entries()].filter(([id]) => !activeRuns.has(id)).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
          if (oldest) { oldest[1].connection.close(); leases.delete(oldest[0]) }
        }
        connection = registry.open(agent)
        if (!connection) throw new Error("ACP 助手启动失败，请检查电脑连接与预设配置")
        active.connection = connection
        connection.enableFormElicitation()
        await connection.initialize(signal)
        sessionId = await connection.newSession(signal)
      }
      active.connection = connection
      active.sessionId = sessionId
      const latestAgent = registry.catalog().agents.get(agent.id)
      if (!latestAgent || latestAgent.ownerId !== conversation.ownerId || latestAgent.fingerprint !== agent.fingerprint || latestAgent.offline) throw new Error("助手配置或连接状态已变化，本次回复未发送")
      // 节流保存进度：每段正文到达时记下最新全文，最多每 PARTIAL_FLUSH_MS 落库一次；
      // 本轮结束后由 settleRun 写入终态，这里不再补写。
      const flushPartial = () => {
        flushTimer = null
        if (latestText === null) return
        const partial = latestText
        latestText = null
        lastFlush = Date.now()
        try { store.appendPartial(conversation.id, message.id, partial) } catch (error) { log("数字员工", `会话 ${conversation.id} 进度保存失败: ${errorText(error)}`) }
      }
      const result = await connection.prompt(sessionId, text, signal, {
        onPermissionDenied: () => {
          // 助手请求读写文件、运行命令等授权时平台一律拒绝；把这件事告诉用户，前 3 次每次提示，之后每 10 次提示一次。
          permissionDenials += 1
          if (permissionDenials <= 3 || permissionDenials % 10 === 0) {
            try {
              const suffix = permissionDenials > 1 ? "（共 " + permissionDenials + " 次）" : ""
              store.appendEvent(conversation.id, "status", { status: "running", notice: "助手请求执行需要授权的操作（如读写文件、运行命令），已按安全设置自动拒绝" + suffix })
            } catch (error) { log("数字员工", "会话 " + conversation.id + " 授权提示写入失败: " + errorText(error)) }
          }
        },
        onText: (partial: string) => {
          latestText = partial
          const wait = PARTIAL_FLUSH_MS - (Date.now() - lastFlush)
          if (wait <= 0) flushPartial()
          else if (flushTimer === null) flushTimer = setTimeout(flushPartial, wait).unref()
        },
        onElicitation: (request: AcpElicitationRequest) => {
          // 问题记录、ask 事件与「等待输入」的会话状态由 store 在一个事务里写入。
          // 写入失败时这里抛出，连接层会把这次提问按取消处理，本轮照常继续或收尾。
          const ask = store.recordAsk(conversation.id, message.id, request.id, { message: request.message, fields: request.fields })
          active.asks.set(ask.id, { requestId: request.id, sessionId: request.sessionId })
        },
      })
      if (signal.aborted || result.stopReason === "cancelled") {
        settleRun(conversation.id, message.id, "interrupted", controller.signal.aborted ? "助手响应超时，本轮已结束" : "本轮已停止")
        connection.close()
        return
      }
      if (!["end_turn", "max_tokens"].includes(result.stopReason) || !result.text.trim()) {
        settleRun(conversation.id, message.id, "failed", "助手未返回完整回复，请重新发送消息")
        connection.close()
        return
      }
      const content = result.stopReason === "max_tokens" ? result.text + "\n\n（已达到回复长度上限，可发送“继续”）" : result.text
      settleRun(conversation.id, message.id, "complete", content)
      if (connection.alive && sessionId && cached?.connection !== connection) {
        leases.set(conversation.id, { connection, sessionId, fingerprint: agent.fingerprint, lastUsed: Date.now() })
        const leaseConnection = connection
        leaseConnection.onClose(() => {
          const lease = leases.get(conversation.id)
          if (lease?.connection === leaseConnection) leases.delete(conversation.id)
        })
      }
    } catch (error) {
      const interrupted = signal.aborted || (error instanceof AcpError && [ACP_ERROR.ABORTED, ACP_ERROR.CLOSED, ACP_ERROR.TIMEOUT, ACP_ERROR.ELICITATION_TIMEOUT, ACP_ERROR.TRANSPORT_OFFLINE, ACP_ERROR.RESPONSE_EOF].includes(error.code as never))
      settleRun(conversation.id, message.id, interrupted ? "interrupted" : "failed", controller.signal.aborted ? "助手响应超时，本轮已结束，请重新发送消息" : publicRunError(error))
      connection?.close()
    } finally {
      clearTimeout(timer)
      // 本轮已结束：不再补写进度，终态由 settleRun 负责。
      if (flushTimer !== null) clearTimeout(flushTimer)
      flushTimer = null
      latestText = null
      // 连接与 ASK 登记的清理不经过数据库：即使上面的收尾写库失败，连接也要关掉、登记也要清空。
      const lease = leases.get(conversation.id)
      if (connection && lease?.connection === connection) lease.lastUsed = Date.now()
      else connection?.close()
      active.connection = null
      active.asks.clear()
    }
  }

  const activeRuns = runtime.runs
}

function publicRunError(error: unknown): string {
  if (!(error instanceof AcpError)) return "助手运行失败，请检查 Agent 状态与目标电脑连接后重试"
  switch (error.code) {
    case ACP_ERROR.AUTH_REQUIRED: return "Agent 尚未完成登录，请在目标电脑上登录后重试"
    case ACP_ERROR.MODEL_UNAVAILABLE: return "所选模型不可用，请检查助手模型配置"
    case ACP_ERROR.HOST_OFFLINE:
    case ACP_ERROR.TRANSPORT_OFFLINE:
    case ACP_ERROR.RESPONSE_EOF: return "目标电脑连接中断，请确认 Daemon 在线后重试"
    case ACP_ERROR.HOST_REVOKED: return "目标电脑配对已撤销，请重新配对后重试"
    case ACP_ERROR.TIMEOUT: return "助手响应超时，本轮已结束，请重新发送消息"
    // 这一种超时是用户没有回答助手的提问，与助手本身没有响应区分开。
    case ACP_ERROR.ELICITATION_TIMEOUT: return "助手的提问等待回答已超时，本轮已结束，请重新发送消息"
    case ACP_ERROR.ABORTED:
    case ACP_ERROR.CLOSED: return "本轮已停止"
    case ACP_ERROR.BUSY: return "助手当前正忙，请稍后重试"
    default: return "助手运行失败，请检查 Agent 状态与目标电脑连接后重试"
  }
}

function publicMessage(message: EmployeeMessage) {
  return { id: message.id, conversationId: message.conversationId, ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}), role: message.role, text: message.content, status: message.status, createdAt: message.createdAt }
}
function publicAsk(ask: EmployeeAsk) {
  const payload = asRecord(ask.payload)
  const questions = askFields(ask.payload) ?? []
  return {
    id: ask.id,
    messageId: ask.messageId,
    status: ask.status,
    answers: ask.answers,
    createdAt: ask.createdAt,
    message: typeof payload?.message === "string" ? payload.message : undefined,
    questions: questions.map(field => ({
      id: field.name, label: field.title || field.name, description: field.description, required: field.required ?? false,
      type: field.type === "array" ? "string" : field.type,
      multiSelect: field.type === "array",
      options: field.options?.map(option => ({ value: option.value, label: option.title, description: option.description })),
      minLength: field.minLength, maxLength: field.maxLength, minimum: field.minimum, maximum: field.maximum,
      minItems: field.minItems, maxItems: field.maxItems,
    })),
  }
}

type AskField = { name: string; type: string; title?: string; description?: string; required: boolean; options?: Array<{ value: string; title: string; description?: string }>; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; minItems?: number; maxItems?: number }

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * ASK 的问题列表。payload 里没有 fields 时视为没有问题；有则必须是「name 与 type 都是字符串」的对象数组，
 * required 统一按布尔处理。形状不对说明这条记录已损坏，返回 null，由调用方按无法回答处理。
 */
function askFields(payload: unknown): AskField[] | null {
  const raw = asRecord(payload)?.fields
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const parsed: AskField[] = []
  for (const item of raw) {
    const field = asRecord(item)
    if (!field || typeof field.name !== "string" || typeof field.type !== "string") return null
    parsed.push({ ...field, name: field.name, type: field.type, required: field.required === true } as unknown as AskField)
  }
  return parsed
}

/** 事件里的消息记录：字段齐全才采用，否则说明这条事件已损坏。 */
function eventMessage(payload: unknown): EmployeeMessage | null {
  const record = asRecord(payload)
  if (!record || typeof record.id !== "string" || typeof record.conversationId !== "string" || typeof record.content !== "string" || typeof record.createdAt !== "number"
    || !MESSAGE_ROLES.has(record.role as string) || !MESSAGE_STATUSES.has(record.status as string)) return null
  return record as unknown as EmployeeMessage
}

/** 事件里的 ASK 记录：payload 是带字符串 id 的对象才采用，问题列表由 publicAsk 按 askFields 的规则整理。 */
function eventAsk(payload: unknown): EmployeeAsk | null {
  const record = asRecord(payload)
  if (!record || typeof record.id !== "string") return null
  return record as unknown as EmployeeAsk
}

/**
 * 把一条存储事件转成接口回显；payload 解不出或形状不对（记录损坏）时返回空数组，由调用方过滤掉，
 * 单条坏记录不会让整个轮询接口变成 500。
 */
function renderEvent(event: EmployeeEvent): Array<Record<string, unknown>> {
  if (event.type === "message") {
    const message = eventMessage(event.payload)
    return message ? [{ id: event.id, type: "message", message: publicMessage(message) }] : []
  }
  if (event.type === "ask") {
    const ask = eventAsk(event.payload)
    return ask ? [{ id: event.id, type: "ask", ask: publicAsk(ask) }] : []
  }
  if (event.type === "status") {
    const payload = asRecord(event.payload)
    const status = payload?.status
    if (typeof status !== "string" || !CONVERSATION_STATUSES.has(status)) return []
    // 运行中的附带说明（例如授权请求被自动拒绝）一并带给页面。
    const notice = payload?.notice
    return [{ id: event.id, type: "status", status, ...(typeof notice === "string" ? { notice } : {}) }]
  }
  if (event.type === "error") {
    const error = asRecord(event.payload)?.error
    return typeof error === "string" ? [{ id: event.id, type: "error", error }] : []
  }
  return []
}
