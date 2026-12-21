/** OpenBot v2：只访问本机固定路径，只把个人会话的文字与问题送回平台。 */
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { z } from "zod"
import type { OpenBotRequest, OpenBotResult } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { daemonHome } from "./paths.js"
import { createProtector, readFileIfExists, writeFileAtomic } from "./protect.js"

const id = z.string().min(1).max(200).regex(/^[\w:-][\w.:-]*$/)
const requestId = id.max(128)
const credentials = {
  port: z.number().int().min(1024).max(65535).refine(n => ![4080, 4081, 4082].includes(n)),
  key: z.string().max(4096).regex(/^[!-~]*$/).refine(value => value !== "install:"),
  organization: id,
}
const stored = z.strictObject({ ...credentials, connectionId: z.uuid() })
type Connection = z.infer<typeof stored>
const target = { connectionId: z.uuid(), conversationId: id }
const request = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("probe") }),
  z.strictObject({ op: z.literal("connect"), ...credentials }),
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("create"), connectionId: z.uuid(), botId: id, requestId }),
  z.strictObject({ op: z.literal("send"), ...target, botId: id, requestId, text: z.string().min(1).max(16000) }),
  z.strictObject({ op: z.literal("poll"), ...target, botId: id.optional(), requestId }),
  z.strictObject({ op: z.literal("stop"), ...target }),
  z.strictObject({ op: z.literal("answer"), ...target, questionId: id, text: z.string().trim().min(1).max(6000) }),
])
const cursor = z.string().max(4096).nullable()
const botPage = z.object({
  bots: z.array(z.object({ id, name: z.string().trim().min(1).max(512), hidden: z.boolean().optional(), withheld: z.boolean().optional() })),
  nextCursor: cursor,
})
const conversation = z.object({ conversation: z.object({ id, botIds: z.array(id).length(1), threadId: id, shared: z.literal(false).optional() }) })
const messagePage = z.object({ messages: z.array(z.object({
  id: z.string(), role: z.string(), status: z.string(), botId: z.string().nullable(), text: z.string(),
})) })
const questionPage = z.object({ questions: z.array(z.object({ threadId: id, id, question: z.string().max(16000) })), nextCursor: cursor })

class PublicError extends Error {}
class AuthorizationError extends PublicError {}

function api(config: Connection, signal: AbortSignal) {
  const base = `http://127.0.0.1:${config.port}/api/v2/organizations/${config.organization}`
  return async (route: string, body?: object, writeId?: string): Promise<unknown> => {
    const headers: Record<string, string> = { Accept: "application/json", "OpenBot-Capabilities": "shared-conversations" }
    if (config.key.startsWith("install:")) headers["X-OpenBot-Install-Token"] = config.key.slice(8)
    else if (config.key) headers.Authorization = "Bearer " + config.key
    if (writeId) headers["Idempotency-Key"] = writeId
    if (body) headers["Content-Type"] = "application/json"
    const response = await fetch(base + route, {
      method: writeId ? "POST" : "GET", headers, body: JSON.stringify(body), redirect: "error", signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(response.status)) throw new AuthorizationError("OpenBot 授权失效或权限不足，请检查接入密钥")
      throw new PublicError(`OpenBot 请求失败（${response.status}）`)
    }
    if (!response.body) return null
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 8 * 1024 * 1024) throw new PublicError("OpenBot 响应过大")
      chunks.push(Buffer.from(chunk))
    }
    return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null
  }
}
type Api = ReturnType<typeof api>

async function list(call: Api): Promise<OpenBotResult["bots"]> {
  const bots = new Map<string, string>()
  let next = ""
  for (let page = 0; page < 10; page++) {
    const result = botPage.parse(await call("/bots?limit=100" + next))
    for (const bot of result.bots) if (!bot.hidden && !bot.withheld) bots.set(bot.id, bot.name)
    if (bots.size > 1000) break
    if (!result.nextCursor) return Array.from(bots, ([id, name]) => ({ id, name }))
    next = "&cursor=" + encodeURIComponent(result.nextCursor)
  }
  // 不用半份清单覆盖平台已有登记。
  throw new PublicError("OpenBot 助手数量过多，无法完成同步")
}

async function pending(call: Api, threadId: string) {
  let next = ""
  for (let page = 0; page < 10; page++) {
    const result = questionPage.parse(await call("/people/me/questions?limit=100" + next))
    const match = result.questions.find(q => q.threadId === threadId)
    if (match) return { id: match.id, text: match.question }
    if (!result.nextCursor) break
    next = "&cursor=" + encodeURIComponent(result.nextCursor)
  }
  return undefined
}

async function run(call: Api, req: Extract<OpenBotRequest, { connectionId: string }>): Promise<OpenBotResult> {
  if (req.op === "create") {
    const created = conversation.parse(await call("/conversations", { botIds: [req.botId] }, req.requestId)).conversation
    if (created.botIds[0] !== req.botId) throw new PublicError("OpenBot 返回的助手不匹配")
    return { conversationId: created.id }
  }

  const { conversationId } = req
  const route = "/conversations/" + conversationId
  if (req.op === "stop") {
    // 单人会话的运行 ID 由 join-tokens 返回。绝不使用共享会话的整条消息取消接口。
    const { runId } = z.object({ runId: id.nullable() }).parse(await call(route + "/join-tokens", undefined, randomUUID()))
    if (runId) await call(route + "/runs/" + runId + "/stop", undefined, randomUUID())
    return { done: true }
  }

  async function readCurrent() {
    const current = conversation.parse(await call(route)).conversation
    if (current.id !== conversationId) throw new PublicError("OpenBot 会话已变化")
    return current
  }
  if (req.op === "answer") {
    if ((await pending(call, (await readCurrent()).threadId))?.id !== req.questionId) throw new PublicError("问题已失效或不属于此会话")
    await call("/people/me/questions/" + req.questionId + "/respond", { response: req.text }, randomUUID())
    return {}
  }
  if (req.op === "send") {
    const botId = (await readCurrent()).botIds[0]!
    if (req.botId !== botId) throw new PublicError("OpenBot 会话绑定的助手已变化")
    await call(route + "/messages", { botId, id: req.requestId, text: req.text }, req.requestId)
    return {}
  }

  // 只读取这次发送之后、下一条用户消息之前的应答，避免把上一轮回复当成结果。
  const { requestId } = req
  const botId = req.botId ?? (await readCurrent()).botIds[0]!
  async function readReply() {
    const { messages } = messagePage.parse(await call(route + "/messages?botId=" + encodeURIComponent(botId) + "&limit=100"))
    const start = messages.findIndex(m => m.role === "person" && m.id === requestId)
    if (start === -1) return undefined
    const replies = messages.slice(0, start)
    if (replies.some(m => m.role === "person")) throw new PublicError("OpenBot 会话已从其他窗口继续，请重新发起对话")
    const latest = replies.find(m => m.role === "bot")
    if (latest && latest.botId !== botId) throw new PublicError("OpenBot 会话绑定的助手已变化")
    return latest
  }
  let latest = await readReply()
  // v1.2.25 的私聊流式片段也标为 completed。只有运行结束后再读到的正文才可落为终态。
  if (latest?.status === "completed") {
    const live = z.object({
      runId: id.nullable(),
      lastRun: z.object({ outcome: z.string().nullable() }).nullable().optional(),
    }).parse(await call(route + "/join-tokens", undefined, randomUUID()))
    if (live.runId) return { done: false, text: latest.text }
    if (live.lastRun && live.lastRun.outcome !== "succeeded" && live.lastRun.outcome !== "interrupted")
      throw new PublicError("OpenBot 任务失败或已停止")
    latest = await readReply()
    if (live.lastRun?.outcome === "interrupted" && latest?.status !== "waiting")
      throw new PublicError("请在 OpenBot 中查看待处理事项，平台不会代为批准")
  }
  if (!latest) return { done: false }
  if (latest.status === "failed" || latest.status === "stopped") throw new PublicError("OpenBot 任务失败或已停止")
  if (latest.text.length > 512_000) throw new PublicError("OpenBot 回复过长")
  if (latest.status === "waiting") {
    const question = await pending(call, (await readCurrent()).threadId)
    if (!question) throw new PublicError("请在 OpenBot 中查看待处理事项，平台不会代为批准")
    return { done: false, text: latest.text, question }
  }
  return { done: latest.status === "completed", text: latest.text }
}

export function createOpenBotRpc(identity?: string, home = daemonHome()) {
  // 密钥仅保存在 Daemon 用户目录。重新配对换令牌后，旧连接不再可用。
  const file = path.join(home, "openbot-" + createHash("sha256").update(identity ?? "").digest("hex") + ".dat")
  const protector = createProtector()
  let cached: Connection | undefined
  return async (params: unknown): Promise<OpenBotResult> => {
    const parsed = request.safeParse(params)
    if (!identity || !parsed.success) return { error: "OpenBot 请求无效" }
    const req = parsed.data
    const signal = AbortSignal.timeout(req.op === "probe" ? 1500 : 14000)
    try {
      if (!cached) {
        const raw = readFileIfExists(file)
        if (raw) {
          try {
            cached = stored.parse(JSON.parse(protector.unprotect(raw).toString("utf8")))
          } catch {
            if (req.op !== "connect") throw new PublicError("无法读取本机连接，请重新连接 OpenBot")
          }
        }
      }
      if (req.op === "probe") {
        const port = cached?.port ?? 3001
        try {
          const call = api(cached ?? { port, key: "", organization: "default", connectionId: "" }, signal)
          botPage.parse(await call("/bots?limit=1"))
          return { detected: true, port, connectionId: cached?.connectionId }
        } catch (error) {
          return { detected: error instanceof AuthorizationError, port, connectionId: cached?.connectionId }
        }
      }
      if (req.op === "connect") {
        const { port, key, organization } = req
        const same = cached?.port === port && cached.key === key && cached.organization === organization
        const config = { port, organization, key, connectionId: same ? cached!.connectionId : randomUUID() }
        const bots = await list(api(config, signal))
        writeFileAtomic(file, protector.protect(Buffer.from(JSON.stringify(config))))
        cached = config
        return { bots, port, connectionId: config.connectionId }
      }
      if (!cached || ("connectionId" in req && req.connectionId !== cached.connectionId)) return { error: "请重新连接 OpenBot 并同步助手" }
      const call = api(cached, signal)
      if (req.op === "list") return { bots: await list(call), port: cached.port, connectionId: cached.connectionId }
      return await run(call, req)
    } catch (error) {
      return { error: error instanceof PublicError ? error.message : "无法访问 OpenBot，请检查本机服务和接口版本" }
    }
  }
}
