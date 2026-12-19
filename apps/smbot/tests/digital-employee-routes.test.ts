/**
 * 数字员工聊天路由：经真实的 Fastify 路由与运行时，ACP 连接用替身（不启动任何 agent 进程，不连任何电脑）。
 * 覆盖：只凭全局 Bearer 不能访问、新建会话复用空会话、会话列表的最近文本与已结束回复、发送幂等、事件分页与损坏记录过滤、
 * 数值答案的严格校验、取消收敛，以及本轮收尾写库失败不会留下未消费的 rejection。
 */
import Fastify from "fastify"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, hashPassword, SESSION_COOKIE, USERS_FILE, type AuthUser } from "../src/admin/auth.js"
import { createDigitalEmployeeRuntime, registerDigitalEmployeeRoutes } from "../src/admin/digital-employee.js"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import { registerAdminRoutes, type AdminDeps } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { ACP_ERROR, AcpError, type AcpConnection, type AcpElicitationAnswer, type AcpElicitationField, type AcpElicitationRequest } from "../src/agent/acp/stdio.js"
import type { ManagedAgent } from "../src/agent/acp/registry.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const TOKEN = "synthetic-shared-admin-bearer"
const OWNER: AuthUser = { id: 11, username: "deowner11", role: "user", mustChangePassword: false, displayName: "会话所有者" }
const OTHER: AuthUser = { id: 22, username: "deadmin22", role: "admin", mustChangePassword: false, displayName: "另一个账号" }
const CONVERSATIONS = "/api/admin/digital-employee/conversations"

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一次 prompt 的脚本：由用例决定本轮如何结束（立即回复、先提问再等回答、挂起到被中止、直接报错）。 */
type PromptScript = (context: {
  sessionId: string
  text: string
  signal: AbortSignal
  ask: (request: { id: number | string; message: string; fields: AcpElicitationField[] }) => void
  /** 模拟 agent 陆续输出正文：参数是到目前为止的完整正文。 */
  emitText: (text: string) => void
}) => Promise<{ text: string; stopReason: string }>

/** ACP 连接替身：只实现数字员工路由用到的方法，并记录收到的 prompt 与答复。 */
class FakeConnection {
  closed = false
  elicitationEnabled = false
  readonly prompts: string[] = []
  readonly answers: Array<{ id: number | string; answer: AcpElicitationAnswer; sessionId?: string }> = []
  script: PromptScript = async () => ({ text: "默认回答", stopReason: "end_turn" })
  private readonly closeListeners = new Set<() => void>()

  get alive(): boolean { return !this.closed }
  enableFormElicitation(): void { this.elicitationEnabled = true }
  async initialize(): Promise<void> { /* 握手即时完成 */ }
  async newSession(): Promise<string> { return "session-1" }
  async prompt(sessionId: string, text: string, signal: AbortSignal, options?: { onElicitation?: (request: AcpElicitationRequest) => void; onText?: (text: string) => void }) {
    this.prompts.push(text)
    return this.script({
      sessionId, text, signal,
      emitText: partial => options?.onText?.(partial),
      ask: request => options?.onElicitation?.({ id: request.id, sessionId, message: request.message, fields: request.fields }),
    })
  }
  answerElicitation(id: number | string, answer: AcpElicitationAnswer, sessionId?: string): "ok" | "unknown" | "invalid" {
    this.answers.push({ id, answer, sessionId })
    return "ok"
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const listener of this.closeListeners) listener()
  }
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }
}

function makeAgent(ownerId: number): ManagedAgent {
  return {
    id: `agent-${ownerId}`, name: "测试助手", ownerId, offline: false, nodeGeneration: 1, fingerprint: `fp-${ownerId}`,
    profile: { preset: "通用" } as never, host: {} as never,
  }
}

/** 只挂数字员工路由的轻量应用：请求身份直接注入，ACP 登记表与连接都是替身。 */
async function start(options: { user?: AuthUser; agent?: ManagedAgent; connection?: FakeConnection; store?: DigitalEmployeeStore } = {}) {
  const store = options.store ?? new DigitalEmployeeStore(null)
  const runtime = createDigitalEmployeeRuntime(store)
  const connection = options.connection ?? new FakeConnection()
  const agent = options.agent ?? makeAgent(OWNER.id)
  const agents = new Map<string, ManagedAgent>([[agent.id, agent]])
  const registry = { catalog: () => ({ status: "ready" as const, agents }), open: () => connection as unknown as AcpConnection }
  const app = Fastify({ logger: false })
  const user = options.user ?? OWNER
  app.addHook("onRequest", async req => { req.authUser = user })
  registerDigitalEmployeeRoutes(app, { loader: { acpRegistry: registry } } as unknown as AdminDeps, runtime)

  const post = (url: string, payload?: object) => app.inject({ method: "POST", url, payload })
  const get = (url: string) => app.inject({ method: "GET", url })
  const createConversation = async (): Promise<string> => {
    const res = await post(CONVERSATIONS, { agentId: agent.id })
    expect(res.statusCode).toBe(200)
    return (res.json() as { conversation: { id: string } }).conversation.id
  }
  /** 等本轮运行结束并从活动表移除。 */
  const waitForRun = async (conversationId: string): Promise<void> => {
    for (let round = 0; round < 400 && runtime.runs.has(conversationId); round += 1) await new Promise(resolve => setTimeout(resolve, 5))
    expect(runtime.runs.has(conversationId)).toBe(false)
  }
  return {
    app, store, runtime, connection, agent, agents, post, get, createConversation, waitForRun,
    close: async () => { await runtime.close(); store.close(); await app.close() },
  }
}

type EventsBody = { events: Array<{ id: number; type: string }>; lastEventId: number; hasMore: boolean; status: string }

/** 把一条已写入的事件改成损坏记录（payload 不再是合法 JSON）。 */
function corruptEvent(store: DigitalEmployeeStore, id: number): void {
  store.db.prepare("UPDATE digital_employee_events SET payload_json=? WHERE id=?").run("{broken", id)
}

describe("数字员工路由：身份与归属", () => {
  it("经完整管理路由装配：只凭全局 Bearer 不能使用数字员工聊天，带 Cookie 会话才按该账号处理", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-de-admin-"))
    dirs.push(base)
    const configDir = path.join(base, CONFIG_DIR_NAME)
    mkdirSync(configDir, { recursive: true })
    writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
      bot_display_name: "测试机器人", admin_acct: "t00900001", access_policy: emptyAccessPolicy(),
      dm_whitelist: [], dm_blacklist: [], sender_whitelist: [], sender_blacklist: [],
    }), "utf8")
    writeFileSync(path.join(configDir, "config.schema.json"), JSON.stringify({ properties: {} }))
    const at = new Date().toISOString()
    writeFileSync(path.join(configDir, USERS_FILE), JSON.stringify({
      users: [OWNER, OTHER].map(account => ({
        id: account.id, username: account.username, passwordHash: hashPassword(`pw-${account.id}`),
        role: account.role, enabled: true, mustChangePassword: false, createdAt: at, updatedAt: at,
      })),
    }, null, 2))
    const loader = new ConfigLoader(base)
    loader.load()
    const auth = new AuthService({ dir: configDir, env: {} })
    const store = new DigitalEmployeeStore(null)
    const runtime = createDigitalEmployeeRuntime(store)
    const app = Fastify({ logger: false })
    await registerAdminRoutes(app, {
      baseDir: base, loader, token: TOKEN,
      ports: { host: "127.0.0.1", callback: 4181, admin: 4182, ui: 3111, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
      hostDiagnostics: false, auth, env: {}, accessPolicy: () => loader.accessPolicy(), digitalEmployee: runtime,
    })
    try {
      const url = "/api/admin/digital-employee/agents"
      const bearer = { authorization: `Bearer ${TOKEN}` }

      // 只有全局 Bearer：不借用管理员身份，要求用个人账号登录。
      const bearerOnly = await app.inject({ method: "GET", url, headers: bearer })
      expect(bearerOnly.statusCode).toBe(403)
      expect(bearerOnly.json()).toMatchObject({ ok: false, code: "session_required" })

      // 没有任何凭据：未登录。
      const anonymous = await app.inject({ method: "GET", url })
      expect(anonymous.statusCode).toBe(401)

      // Cookie 会话与 Bearer 同时带：按 Cookie 对应的普通成员处理，看到的是该成员自己的助手（此处为空）。
      const login = async (account: AuthUser) => {
        const result = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: account.username, password: `pw-${account.id}` } })
        expect(result.statusCode).toBe(200)
        const session = result.cookies.find(item => item.name === SESSION_COOKIE)
        expect(session).toBeDefined()
        return `${SESSION_COOKIE}=${session!.value}`
      }
      const cookie = await login(OWNER)
      const both = await app.inject({ method: "GET", url, headers: { ...bearer, cookie } })
      expect(both.statusCode).toBe(200)
      expect(both.json()).toEqual({ agents: [] })

      const agent = makeAgent(OWNER.id)
      vi.spyOn(loader.acpRegistry, "catalog").mockReturnValue({ status: "ready", agents: new Map([[agent.id, agent]]) })
      const created = await app.inject({ method: "POST", url: CONVERSATIONS, headers: { cookie }, payload: { agentId: agent.id } })
      expect(created.statusCode).toBe(200)
      const history = `${CONVERSATIONS}/${created.json().conversation.id}/messages`
      expect((await app.inject({ method: "GET", url: history, headers: { cookie } })).statusCode).toBe(200)
      const otherCookie = await login(OTHER)
      expect((await app.inject({ method: "GET", url: history, headers: { cookie: otherCookie } })).statusCode).toBe(404)
    } finally {
      await runtime.close()
      store.close()
      await app.close()
    }
  })

  it("会话与助手都按账号隔离：他人读不到会话，也不能用别人的助手开会话", async () => {
    const mine = await start()
    const conversationId = await mine.createConversation()
    const theirs = await start({ user: OTHER, agent: makeAgent(OWNER.id) })
    try {
      expect((await theirs.get(`${CONVERSATIONS}/${conversationId}/messages`)).statusCode).toBe(404)
      expect((await theirs.post(CONVERSATIONS, { agentId: mine.agent.id })).statusCode).toBe(404)
      expect((await theirs.post(`${CONVERSATIONS}/${conversationId}/cancel`)).statusCode).toBe(404)
      expect(mine.store.get(conversationId, OWNER.id)?.status).toBe("idle")
    } finally {
      await theirs.close()
      await mine.close()
    }
  })
})

describe("数字员工路由：新建会话复用空会话", () => {
  it("没有指定标题时连续新建返回同一个空会话，列表里只有一项", async () => {
    const f = await start()
    try {
      const first = await f.createConversation()
      const second = await f.createConversation()
      expect(second).toBe(first)
      const list = await f.get(CONVERSATIONS)
      expect(list.statusCode).toBe(200)
      expect((list.json() as { conversations: Array<{ id: string }> }).conversations.map(item => item.id)).toEqual([first])
    } finally { await f.close() }
  })

  it("空会话有了消息后再次新建返回新的会话，列表里有两项", async () => {
    const f = await start()
    try {
      const first = await f.createConversation()
      await f.post(`${CONVERSATIONS}/${first}/messages`, { clientMessageId: "cmid-empty-0001", text: "你好" })
      await f.waitForRun(first)
      const second = await f.createConversation()
      expect(second).not.toBe(first)
      const list = await f.get(CONVERSATIONS)
      expect((list.json() as { conversations: Array<{ id: string }> }).conversations.map(item => item.id).sort())
        .toEqual([first, second].sort())
    } finally { await f.close() }
  })

  it("指定了自定义标题时仍新建会话，不复用已有的空会话", async () => {
    const f = await start()
    try {
      const first = await f.createConversation()
      const res = await f.post(CONVERSATIONS, { agentId: f.agent.id, title: "季度复盘" })
      expect(res.statusCode).toBe(200)
      const created = (res.json() as { conversation: { id: string; title: string } }).conversation
      expect(created.id).not.toBe(first)
      expect(created.title).toBe("季度复盘")
      const list = await f.get(CONVERSATIONS)
      expect((list.json() as { conversations: Array<{ id: string }> }).conversations.map(item => item.id).sort())
        .toEqual([first, created.id].sort())
    } finally { await f.close() }
  })
})

/** 会话列表接口返回的一项：原有字段之外，带最近文本 preview 与最近一条已结束回复 lastReplyId（没有时不带）。 */
type ListedConversation = { id: string; agentId: string; title: string; status: string; preview?: string; lastReplyId?: string }

/** 当前登录账号的会话列表，可按助手过滤。 */
const list = async (f: Awaited<ReturnType<typeof start>>, agentId?: string): Promise<ListedConversation[]> => {
  const res = await f.get(agentId ? `${CONVERSATIONS}?agentId=${encodeURIComponent(agentId)}` : CONVERSATIONS)
  expect(res.statusCode).toBe(200)
  return res.json().conversations
}

describe("数字员工路由：会话列表的最近文本与已结束回复", () => {
  it("生成中的回复不算已结束：列表带着正在生成的文本，lastReplyId 仍是上一条已结束的回复；完成、失败、停止后换成它", async () => {
    const connection = new FakeConnection()
    let prompts = 0
    let release!: () => void
    let emit!: (text: string) => void
    let notifyStarted!: () => void
    const secondStarted = new Promise<void>(resolve => { notifyStarted = resolve })
    // 第一轮立即回复；第二轮挂起，等用例放行。
    connection.script = ({ emitText }) => {
      prompts += 1
      if (prompts === 1) return Promise.resolve({ text: "本周进展已整理", stopReason: "end_turn" })
      emit = emitText
      notifyStarted()
      return new Promise(resolve => { release = () => resolve({ text: "第二周进展已整理", stopReason: "end_turn" }) })
    }
    const f = await start({ connection })
    try {
      const conversationId = await f.createConversation()
      const send = (clientMessageId: string, text: string) => f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId, text })
      const replies = () => f.store.messages(conversationId).filter(message => message.role === "assistant")

      // 还没有消息的会话不带这两个字段。
      expect(await list(f)).toEqual([{ id: conversationId, ownerId: OWNER.id, agentId: f.agent.id, title: "新会话", status: "idle", createdAt: expect.any(Number), updatedAt: expect.any(Number) }])

      // 第一轮完成：最近文本是这条回复，lastReplyId 是它的 id。
      expect((await send("cmid-list-0001", "整理本周进展")).statusCode).toBe(200)
      await f.waitForRun(conversationId)
      const firstReply = replies()[0]!
      expect(await list(f)).toEqual([expect.objectContaining({ id: conversationId, title: "整理本周进展", status: "idle", preview: "本周进展已整理", lastReplyId: firstReply.id })])

      // 第二轮在生成：新回复还没有正文，最近文本是这一轮的提问；运行中的回复不算已结束。
      expect((await send("cmid-list-0002", "继续整理第二周")).statusCode).toBe(200)
      await secondStarted
      expect(f.store.messages(conversationId).at(-1)?.status).toBe("running")
      expect(await list(f)).toEqual([expect.objectContaining({ status: "running", preview: "继续整理第二周", lastReplyId: firstReply.id })])

      // 正文开始生成后，最近文本跟着变成正在生成的文本；lastReplyId 仍是第一条回复。
      emit("正在整理第二周……")
      expect(await list(f)).toEqual([expect.objectContaining({ status: "running", preview: "正在整理第二周……", lastReplyId: firstReply.id })])

      // 第二轮完成：两个字段都换成第二条回复。
      release()
      await f.waitForRun(conversationId)
      const secondReply = replies()[1]!
      expect(await list(f)).toEqual([expect.objectContaining({ status: "idle", preview: "第二周进展已整理", lastReplyId: secondReply.id })])

      // 失败的回复也算已结束：lastReplyId 是它，最近文本是写给用户的失败原因。
      connection.script = async () => ({ text: "", stopReason: "refusal" })
      expect((await send("cmid-list-0003", "再来一次")).statusCode).toBe(200)
      await f.waitForRun(conversationId)
      const failedReply = replies()[2]!
      expect(failedReply.status).toBe("failed")
      expect(await list(f)).toEqual([expect.objectContaining({ status: "idle", preview: "助手未返回完整回复，请重新发送消息", lastReplyId: failedReply.id })])

      // 被停止的回复同样算已结束。
      connection.script = ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new AcpError(ACP_ERROR.ABORTED)), { once: true })
      })
      expect((await send("cmid-list-0004", "最后一条")).statusCode).toBe(200)
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/cancel`, {})).statusCode).toBe(200)
      await f.waitForRun(conversationId)
      const stoppedReply = replies()[3]!
      expect(stoppedReply.status).toBe("interrupted")
      expect(await list(f)).toEqual([expect.objectContaining({ status: "interrupted", preview: "本轮已停止", lastReplyId: stoppedReply.id })])
    } finally {
      // 第二轮挂起在等待放行：断言失败时先放行再关闭，否则关闭会一直等这一轮结束，报出来的是超时而不是真正的断言。
      release?.()
      await f.close()
    }
  })

  it("空会话不带这两个字段；列表仍按账号归属与助手过滤，顺序不变", async () => {
    const mine = await start()
    // 另一个账号共用同一个库：列表按登录账号取会话，看不到这个账号的会话和最近文本。
    const theirs = await start({ user: OTHER, agent: makeAgent(OWNER.id), store: mine.store })
    try {
      const empty = await mine.createConversation()
      const emptyItem = (await list(mine))[0]!
      expect(emptyItem).toMatchObject({ id: empty, agentId: mine.agent.id, title: "新会话", status: "idle" })
      expect(emptyItem).not.toHaveProperty("preview")
      expect(emptyItem).not.toHaveProperty("lastReplyId")

      // 同一成员的另一个助手也建一个会话：按助手过滤时各回各的。
      const secondAgent = { ...makeAgent(OWNER.id), id: "agent-11-second" }
      mine.agents.set(secondAgent.id, secondAgent)
      const created = await mine.post(CONVERSATIONS, { agentId: secondAgent.id, title: "另一个助手的会话" })
      expect(created.statusCode).toBe(200)
      const other = (created.json() as { conversation: { id: string } }).conversation.id
      expect((await mine.post(`${CONVERSATIONS}/${other}/messages`, { clientMessageId: "cmid-list-0005", text: "另一个助手的问题" })).statusCode).toBe(200)
      await mine.waitForRun(other)
      const otherReply = mine.store.messages(other).at(-1)!

      // 最近更新过的会话排在前面。
      expect(await list(mine)).toEqual([
        expect.objectContaining({ id: other, agentId: secondAgent.id, title: "另一个助手的会话", preview: "默认回答", lastReplyId: otherReply.id }),
        expect.objectContaining({ id: empty, agentId: mine.agent.id }),
      ])
      expect((await list(mine)).at(-1)).not.toHaveProperty("preview")
      expect((await list(mine, mine.agent.id)).map(item => item.id)).toEqual([empty])
      expect((await list(mine, secondAgent.id)).map(item => [item.id, item.preview, item.lastReplyId])).toEqual([[other, "默认回答", otherReply.id]])

      expect(await list(theirs)).toEqual([])
    } finally {
      await mine.close()
      await theirs.close()
    }
  })
})

describe("数字员工路由：发送与事件", () => {
  it("回复正文边生成边显示：正文分批到达时写入进度事件，结束后写入完整回复", async () => {
    const connection = new FakeConnection()
    connection.script = async ({ emitText }) => {
      emitText("第一段")
      await new Promise(resolve => setTimeout(resolve, 750))
      emitText("第一段第二段")
      await new Promise(resolve => setTimeout(resolve, 750))
      return { text: "第一段第二段", stopReason: "end_turn" }
    }
    const f = await start({ connection })
    try {
      const conversationId = await f.createConversation()
      await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-partial-001", text: "写一段" })
      await f.waitForRun(conversationId)
      const contents = f.store.events(conversationId, 0)
        .filter(event => event.type === "message")
        .map(event => (event.payload as { content?: string; status?: string }))
        .filter(payload => payload.status === "running" && payload.content)
        .map(payload => payload.content)
      // 节流间隔内的第二次进度会合并；至少能看到一次运行中的进度，且不是空正文。
      expect(contents.length).toBeGreaterThanOrEqual(1)
      expect(contents.every(content => content === "第一段" || content === "第一段第二段")).toBe(true)
      expect(f.store.messages(conversationId)[1]).toMatchObject({ content: "第一段第二段", status: "complete" })
    } finally { await f.close() }
  })

  it("回复生成过程中被停止：保留停止前已经生成的内容，原因记在提示事件里", async () => {
    const connection = new FakeConnection()
    connection.script = async ({ emitText, signal }) => {
      emitText("已经写好的内容")
      await new Promise(resolve => setTimeout(resolve, 750))
      await new Promise<void>(resolve => { if (signal.aborted) resolve(); signal.addEventListener("abort", () => resolve(), { once: true }) })
      throw new AcpError(ACP_ERROR.ABORTED)
    }
    const f = await start({ connection })
    try {
      const conversationId = await f.createConversation()
      await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-partial-002", text: "写一段长文" })
      await new Promise(resolve => setTimeout(resolve, 900))
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/cancel`, {})).statusCode).toBe(200)
      await f.waitForRun(conversationId)
      expect(f.store.messages(conversationId)[1]).toMatchObject({ content: "已经写好的内容", status: "interrupted" })
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("interrupted")
      expect(f.store.events(conversationId, 0).some(event => event.type === "error" && (event.payload as { error?: string }).error === "本轮已停止")).toBe(true)
    } finally { await f.close() }
  })

  it("续聊沿用第一条消息命名与同一个连接，离线仍能读取历史但不能新发", async () => {
    const f = await start()
    try {
      const id = await f.createConversation()
      const url = `${CONVERSATIONS}/${id}/messages`
      const listener = vi.spyOn(f.connection, "onClose")
      for (const [i, text] of ["status\n  周报", "继续"].entries()) {
        const response = await f.post(url, { clientMessageId: `first-title-${i}`, text })
        expect(response.json().conversation.title).toBe("status 周报")
        await f.waitForRun(id)
      }
      expect(listener).toHaveBeenCalledTimes(1)
      f.agents.set(f.agent.id, { ...f.agent, offline: true })
      expect((await f.get("/api/admin/digital-employee/agents")).json().agents[0].offline).toBe(true)
      expect((await f.get(url)).json().messages).toHaveLength(4)
      expect((await f.post(url, { clientMessageId: "offline-001", text: "离线发送" })).statusCode).toBe(409)
      expect(f.connection.prompts).toHaveLength(2)
    } finally { await f.close() }
  })

  it.each([["cancelled", "中途输出", "interrupted"], ["refusal", "部分内容", "failed"], ["end_turn", "", "failed"]])("%s 无有效最终回复时不会被当作成功", async (stopReason, text, status) => {
    const f = await start()
    try {
      f.connection.script = async () => ({ text, stopReason })
      const id = await f.createConversation()
      await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "stopreason-01", text: "测试" })
      await f.waitForRun(id)
      expect(f.store.messages(id).at(-1)?.status).toBe(status)
      expect(f.runtime.leases.size).toBe(0)
    } finally { await f.close() }
  })

  it.each([
    [ACP_ERROR.TIMEOUT, "助手响应超时，本轮已结束，请重新发送消息"],
    [ACP_ERROR.ELICITATION_TIMEOUT, "助手的提问等待回答已超时，本轮已结束，请重新发送消息"],
  ])("%s 超时按中断收尾，并写入可重新发送的提示", async (code, notice) => {
    const f = await start()
    try {
      f.connection.script = async () => { throw new AcpError(code) }
      const id = await f.createConversation()
      await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "timeout-0001", text: "测试超时" })
      await f.waitForRun(id)
      expect(f.store.messages(id).at(-1)).toMatchObject({ status: "interrupted", content: notice })
      expect(f.store.get(id, OWNER.id)?.status).toBe("interrupted")
    } finally { await f.close() }
  })

  it("发送后用户消息与运行中的回复成对落库；本轮结束后回复带文本、会话回到 idle", async () => {
    const connection = new FakeConnection()
    let release!: () => void
    connection.script = () => new Promise(resolve => { release = () => resolve({ text: "本周进展已整理", stopReason: "end_turn" }) })
    const f = await start({ connection })
    try {
      const conversationId = await f.createConversation()

      const res = await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-send-0001", text: "  整理本周进展  " })

      expect(res.statusCode).toBe(200)
      expect((res.json() as { message: { text: string; status: string } }).message).toMatchObject({ text: "整理本周进展", status: "complete" })
      // 开跑的四步写入在响应前同步完成：此时回复已是运行中，助手也收到了去掉首尾空白的原文。
      expect(f.store.messages(conversationId).map(message => [message.role, message.status])).toEqual([["user", "complete"], ["assistant", "running"]])
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("running")
      expect(connection.prompts).toEqual(["整理本周进展"])
      expect(connection.elicitationEnabled).toBe(true)

      release()
      await f.waitForRun(conversationId)

      expect(f.store.messages(conversationId)[1]).toMatchObject({ content: "本周进展已整理", status: "complete" })
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("idle")
    } finally {
      await f.close()
    }
  })

  it("同一 clientMessageId 重放返回原消息，不会重复开跑；本轮未结束时发送新消息返回 409", async () => {
    const connection = new FakeConnection()
    let release!: () => void
    let prompts = 0
    // 第一轮挂起等待放行；之后的轮次立即回复。
    connection.script = () => {
      prompts += 1
      return prompts === 1
        ? new Promise(resolve => { release = () => resolve({ text: "默认回答", stopReason: "end_turn" }) })
        : Promise.resolve({ text: "默认回答", stopReason: "end_turn" })
    }
    const f = await start({ connection })
    try {
      const conversationId = await f.createConversation()
      const send = (clientMessageId: string, text: string) => f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId, text })

      const first = await send("cmid-replay-01", "你好")
      const replay = await send("cmid-replay-01", "你好（重放，内容不同）")
      expect(replay.statusCode).toBe(200)
      expect((replay.json() as { message: { id: string } }).message.id).toBe((first.json() as { message: { id: string } }).message.id)
      expect(connection.prompts).toHaveLength(1)

      // 本轮还在运行：换了幂等键的新消息被拒，且没有落库。
      const busy = await send("cmid-replay-02", "第二条")
      expect(busy.statusCode).toBe(409)
      expect(busy.json()).toMatchObject({ ok: false })
      expect(f.store.messages(conversationId)).toHaveLength(2)

      release()
      await f.waitForRun(conversationId)
      expect((await send("cmid-replay-02", "第二条")).statusCode).toBe(200)
      expect(f.store.messages(conversationId)).toHaveLength(4)
      await f.waitForRun(conversationId)
    } finally {
      await f.close()
    }
  })

  it("事件分页：每页最多 200 条，hasMore 表示还有下一页；after=latest 只定位游标", async () => {
    const f = await start()
    try {
      const conversationId = await f.createConversation()
      for (let index = 0; index < 205; index += 1) f.store.appendEvent(conversationId, "status", { status: "running" })

      const first = await f.get(`${CONVERSATIONS}/${conversationId}/events?after=0`)
      expect(first.statusCode).toBe(200)
      const page1 = first.json() as EventsBody
      expect(page1.events).toHaveLength(200)
      expect(page1.hasMore).toBe(true)
      expect(page1.lastEventId).toBe(200)

      const second = await f.get(`${CONVERSATIONS}/${conversationId}/events?after=${page1.lastEventId}`)
      const page2 = second.json() as EventsBody
      expect(page2.events).toHaveLength(5)
      expect(page2.hasMore).toBe(false)
      expect(page2.lastEventId).toBe(205)

      // after=latest：不重放历史，只给出从现在开始的游标。
      const latest = await f.get(`${CONVERSATIONS}/${conversationId}/events?after=latest`)
      expect(latest.statusCode).toBe(200)
      expect(latest.json()).toMatchObject({ events: [], lastEventId: 205, hasMore: false, status: "idle" })

      expect((await f.get(`${CONVERSATIONS}/${conversationId}/events?after=abc`)).statusCode).toBe(400)
      expect((await f.get(`${CONVERSATIONS}/${conversationId}/events?after=-1`)).statusCode).toBe(400)
    } finally {
      await f.close()
    }
  })

  it("损坏的事件记录被过滤而不是让接口 500；游标与 hasMore 按实际取到的行计算，不会停在坏记录上", async () => {
    const f = await start()
    try {
      const conversationId = await f.createConversation()
      // 前 200 行的第一条是坏记录：第一页回 199 条，仍应提示还有下一页，并且游标越过坏记录。
      const brokenStatus = f.store.appendEvent(conversationId, "status", { status: "running" })
      corruptEvent(f.store, brokenStatus.id)
      for (let index = 1; index < 200; index += 1) f.store.appendEvent(conversationId, "status", { status: "running" })
      const tail = f.store.appendEvent(conversationId, "status", { status: "idle" })

      const first = await f.get(`${CONVERSATIONS}/${conversationId}/events?after=0`)
      expect(first.statusCode).toBe(200)
      const page1 = first.json() as EventsBody
      expect(page1.events).toHaveLength(199)
      expect(page1.hasMore).toBe(true)
      expect(page1.lastEventId).toBe(200)

      const second = await f.get(`${CONVERSATIONS}/${conversationId}/events?after=${page1.lastEventId}`)
      expect(second.json()).toMatchObject({ events: [{ id: tail.id, type: "status", status: "idle" }], lastEventId: tail.id, hasMore: false })

      // 各种形状不对的 payload 都只是被过滤：解不出 JSON、null、字段类型不对、没有 id。
      const good = f.store.appendEvent(conversationId, "error", { error: "目标电脑连接中断" })
      const unparsable = f.store.appendEvent(conversationId, "message", { id: "m1" })
      corruptEvent(f.store, unparsable.id)
      const nullPayload = f.store.appendEvent(conversationId, "ask", { id: "ask-1" })
      f.store.db.prepare("UPDATE digital_employee_events SET payload_json='null' WHERE id=?").run(nullPayload.id)
      const wrongShape = f.store.appendEvent(conversationId, "message", { id: "m2", role: "assistant", content: "缺少状态", status: "complete" })
      const askWithoutId = f.store.appendEvent(conversationId, "ask", { foo: 1 })
      const unknownType = f.store.appendEvent(conversationId, "status", "not-an-object")

      const res = await f.get(`${CONVERSATIONS}/${conversationId}/events?after=${tail.id}`)
      expect(res.statusCode).toBe(200)
      const body = res.json() as EventsBody
      expect(body.events).toEqual([{ id: good.id, type: "error", error: "目标电脑连接中断" }])
      // 坏记录全部缺席，但游标走到最后一条已取到的记录。
      expect(body.lastEventId).toBe(unknownType.id)
      expect(body.hasMore).toBe(false)
    } finally {
      await f.close()
    }
  })

  it("待答 ASK 的 requestId 解码损坏时，消息接口照常返回并且这条 ASK 仍在列表里", async () => {
    const f = await start()
    try {
      const conversationId = await f.createConversation()
      const reply = f.store.addMessage(conversationId, "assistant", "", "running")
      const ask = f.store.addAsk(conversationId, reply.id, 7, { message: "请选择", fields: [{ name: "choice", type: "string", required: true, title: "选项" }] })
      f.store.db.prepare("UPDATE digital_employee_asks SET request_id_json=? WHERE id=?").run("{broken", ask.id)

      const res = await f.get(`${CONVERSATIONS}/${conversationId}/messages`)

      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({
        messages: [{ role: "assistant", status: "running" }],
        asks: [{ id: ask.id, questions: [{ id: "choice", label: "选项", required: true, type: "string" }] }],
      })
    } finally {
      await f.close()
    }
  })
})

describe("数字员工路由：ASK 回答", () => {
  /** 开一轮运行并让助手提出两个数值问题，返回提交回答的函数。 */
  async function askNumbers(connection: FakeConnection) {
    let asked!: () => void
    const askedPromise = new Promise<void>(resolve => { asked = resolve })
    let release!: () => void
    connection.script = async ({ ask }) => {
      ask({
        id: 7, message: "请补充数量",
        fields: [{ name: "count", type: "integer", required: true }, { name: "ratio", type: "number", required: false }],
      })
      asked()
      await new Promise<void>(resolve => { release = resolve })
      return { text: "已记录", stopReason: "end_turn" }
    }
    const f = await start({ connection })
    const conversationId = await f.createConversation()
    expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-numeric-001", text: "开始" })).statusCode).toBe(200)
    await askedPromise
    const askId = f.store.pendingAsks(conversationId)[0]!.id
    const answer = (answers: unknown) => f.post(`${CONVERSATIONS}/${conversationId}/asks/${askId}/answer`, { answers })
    return { f, conversationId, askId, answer, release: () => release() }
  }

  it("数值答案拒绝空白与不严格的写法，合法答复之前不会送到助手，ASK 仍保持待答", async () => {
    const connection = new FakeConnection()
    const { f, conversationId, askId, answer, release } = await askNumbers(connection)
    try {
      const rejected: Array<[string, unknown]> = [
        ["必填整数留空", [[""], []]],
        ["必填整数只有空格", [["   "], []]],
        ["整数带首尾空格", [[" 12 "], []]],
        ["整数写成十六进制", [["0x1F"], []]],
        ["整数写成指数", [["1e3"]]],
        ["整数带小数点", [["12.0"], []]],
        ["整数带正号", [["+12"], []]],
        ["整数是 Infinity", [["Infinity"], []]],
        ["整数给两个值", [["12", "13"], []]],
        ["可选小数是空白字符串", [["12"], [""]]],
        ["小数写成指数", [["12"], ["1e3"]]],
        ["小数缺整数部分", [["12"], [".5"]]],
        ["小数缺小数部分", [["12"], ["1."]]],
      ]
      for (const [label, answers] of rejected) {
        const res = await answer(answers)
        expect(res.statusCode, label).toBe(400)
        expect(res.json(), label).toMatchObject({ ok: false })
      }
      expect(connection.answers).toEqual([])
      expect(f.store.getAsk(askId, conversationId)?.status).toBe("pending")
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("waiting_input")

      // 严格的整数与小数写法被接受，助手收到的是数字而不是字符串。
      const ok = await answer([["-12"], ["1.5"]])
      expect(ok.statusCode).toBe(200)
      expect(connection.answers).toEqual([{ id: 7, sessionId: "session-1", answer: { action: "accept", content: { count: -12, ratio: 1.5 } } }])
      expect(f.store.getAsk(askId, conversationId)?.status).toBe("answered")
      // 刷新页面时读到的聊天记录带着这次问答：已回答的提问不再出现在待答里。
      const history = await f.get(`${CONVERSATIONS}/${conversationId}/messages`)
      expect(history.json()).toMatchObject({ asks: [], askHistory: [{ id: askId, status: "answered", answers: [["-12"], ["1.5"]], questions: expect.any(Array) }] })
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("running")

      release()
      await f.waitForRun(conversationId)
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("idle")
    } finally {
      await f.close()
    }
  })

  it("可选数值题不填（空数组）按未回答处理，不会变成 0", async () => {
    const connection = new FakeConnection()
    const { f, conversationId, answer, release } = await askNumbers(connection)
    try {
      expect((await answer([["12"], []])).statusCode).toBe(200)
      expect(connection.answers).toEqual([{ id: 7, sessionId: "session-1", answer: { action: "accept", content: { count: 12 } } }])
      release()
      await f.waitForRun(conversationId)
    } finally {
      await f.close()
    }
  })

  it("问题记录损坏（fields 不是数组）时按无法回答处理，返回 400 而不是 500", async () => {
    const connection = new FakeConnection()
    const { f, conversationId, askId, answer, release } = await askNumbers(connection)
    try {
      f.store.db.prepare("UPDATE digital_employee_asks SET payload_json=? WHERE id=?").run(JSON.stringify({ fields: "damaged" }), askId)

      expect((await answer([["12"], []])).statusCode).toBe(400)
      expect(connection.answers).toEqual([])

      release()
      await f.waitForRun(conversationId)
    } finally {
      await f.close()
    }
  })

  it("等待提问回答（waiting_input）的回复仍算生成中：lastReplyId 保持在上一轮的回复上，回答并完成后才换成它", async () => {
    const connection = new FakeConnection()
    const { f, conversationId, answer, release } = await askNumbers(connection)
    try {
      const replies = () => f.store.messages(conversationId).filter(message => message.role === "assistant")

      // 第一轮就在等待回答：回复仍是运行中，没有已结束的回复；最近文本是这一轮的提问。
      expect(f.store.messages(conversationId).at(-1)?.status).toBe("running")
      expect(await list(f)).toEqual([expect.objectContaining({ status: "waiting_input", preview: "开始" })])
      expect((await list(f))[0]).not.toHaveProperty("lastReplyId")

      // 回答后继续生成，同样不算已结束。
      expect((await answer([["12"], []])).statusCode).toBe(200)
      expect(await list(f)).toEqual([expect.objectContaining({ status: "running" })])
      expect((await list(f))[0]).not.toHaveProperty("lastReplyId")

      // 本轮完成后才纳入。
      release()
      await f.waitForRun(conversationId)
      const firstReply = replies()[0]!
      expect(await list(f)).toEqual([expect.objectContaining({ status: "idle", preview: "已记录", lastReplyId: firstReply.id })])

      // 第二轮助手再次提问：等待回答期间，lastReplyId 保持在第一轮的回复上，最近文本是这一轮的提问。
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-numeric-002", text: "再补充一次" })).statusCode).toBe(200)
      for (let round = 0; round < 400 && f.store.get(conversationId, OWNER.id)?.status !== "waiting_input"; round += 1) await new Promise(resolve => setTimeout(resolve, 5))
      expect(await list(f)).toEqual([expect.objectContaining({ status: "waiting_input", preview: "再补充一次", lastReplyId: firstReply.id })])

      // 回答后继续生成：仍是第一轮的回复。
      const secondAskId = f.store.pendingAsks(conversationId)[0]!.id
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/asks/${secondAskId}/answer`, { answers: [["3"], []] })).statusCode).toBe(200)
      expect(await list(f)).toEqual([expect.objectContaining({ status: "running", preview: "再补充一次", lastReplyId: firstReply.id })])

      // 第二轮完成后才换成它的回复。
      release()
      await f.waitForRun(conversationId)
      expect(await list(f)).toEqual([expect.objectContaining({ status: "idle", preview: "已记录", lastReplyId: replies()[1]!.id })])
    } finally {
      // 本轮挂起在等待放行：无论断言在哪一步失败，都先放行再关闭，否则关闭会一直等这一轮结束。
      release()
      await f.close()
    }
  })
})

describe("数字员工路由：取消与收尾", () => {
  it("没有活动运行时取消：遗留的运行中回复与待答 ASK 收敛为中断并产生对应事件；再次取消不重复写入", async () => {
    const f = await start()
    try {
      const conversationId = await f.createConversation()
      const stuck = f.store.addMessage(conversationId, "assistant", "", "running")
      const ask = f.store.addAsk(conversationId, stuck.id, 7, { fields: [] })
      expect(f.runtime.runs.has(conversationId)).toBe(false)
      const before = f.store.latestEventId(conversationId)

      const res = await f.post(`${CONVERSATIONS}/${conversationId}/cancel`)

      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ ok: true })
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("interrupted")
      expect(f.store.messages(conversationId).map(message => message.status)).toEqual(["interrupted"])
      expect(f.store.getAsk(ask.id, conversationId)?.status).toBe("cancelled")
      // 事件流里既有消息终态（客户端据此更新那条回复），也有会话状态。
      expect(f.store.events(conversationId, before).map(event => [event.type, (event.payload as { status: string }).status])).toEqual([["message", "interrupted"], ["status", "interrupted"]])

      const settled = f.store.latestEventId(conversationId)
      await f.post(`${CONVERSATIONS}/${conversationId}/cancel`)
      expect(f.store.latestEventId(conversationId)).toBe(settled)
    } finally {
      await f.close()
    }
  })

  it("有活动运行时取消：本轮被中止，连接关闭，回复标为已中断", async () => {
    const connection = new FakeConnection()
    let started!: () => void
    const promptStarted = new Promise<void>(resolve => { started = resolve })
    connection.script = ({ signal }) => new Promise((_resolve, reject) => {
      started()
      signal.addEventListener("abort", () => reject(new AcpError(ACP_ERROR.ABORTED)), { once: true })
    })
    const f = await start({ connection })
    try {
      const conversationId = await f.createConversation()
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-cancel-001", text: "你好" })).statusCode).toBe(200)
      await promptStarted

      const res = await f.post(`${CONVERSATIONS}/${conversationId}/cancel`)

      expect(res.statusCode).toBe(200)
      expect(connection.closed).toBe(true)
      expect(f.runtime.runs.has(conversationId)).toBe(false)
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("interrupted")
      expect(f.store.messages(conversationId)[1]).toMatchObject({ content: "本轮已停止", status: "interrupted" })
    } finally {
      await f.close()
    }
  })

  it("本轮收尾写库失败不会留下未消费的 rejection；之后取消能把会话收敛为已中断并可以继续发送", async () => {
    const store = new DigitalEmployeeStore(null)
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    try {
      const f = await start({ store })
      try {
        vi.spyOn(store, "finishRun").mockImplementationOnce(() => { throw new Error("synthetic disk failure") })
        const conversationId = await f.createConversation()

        expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-settle-001", text: "你好" })).statusCode).toBe(200)
        await f.waitForRun(conversationId)
        // 留出时间让可能的 unhandledRejection 通知触发。
        await new Promise(resolve => setImmediate(resolve))
        expect(unhandled).not.toHaveBeenCalled()

        // 收尾没有写成：会话停在运行态、回复仍是运行中，但运行已经不在活动表里。
        expect(f.store.get(conversationId, OWNER.id)?.status).toBe("running")
        expect(f.store.messages(conversationId)[1]?.status).toBe("running")
        expect(f.runtime.runs.has(conversationId)).toBe(false)

        expect((await f.post(`${CONVERSATIONS}/${conversationId}/cancel`)).statusCode).toBe(200)
        expect(f.store.get(conversationId, OWNER.id)?.status).toBe("interrupted")
        expect(f.store.messages(conversationId)[1]?.status).toBe("interrupted")

        // 收敛之后可以正常开始新一轮。
        expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-settle-002", text: "再来一次" })).statusCode).toBe(200)
        await f.waitForRun(conversationId)
        expect(f.store.messages(conversationId).at(-1)).toMatchObject({ content: "默认回答", status: "complete" })
        expect(f.store.get(conversationId, OWNER.id)?.status).toBe("idle")
      } finally {
        await f.close()
      }
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })
})
