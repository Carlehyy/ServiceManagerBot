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
import { createDigitalEmployeeRuntime, registerDigitalEmployeeRoutes, continuationPrefix, type DigitalEmployeeRuntime, type DigitalEmployeeRuntimeOptions } from "../src/admin/digital-employee.js"
import { DigitalEmployeeStore, type EmployeeMessage } from "../src/admin/digital-employee-store.js"
import { EMPLOYEE_QUICK_INPUTS_PATH, type EmployeeQuickInputDraft, type EmployeeQuickInputsSnapshot } from "../src/admin/employee-quick-input-contract.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { registerAdminRoutes, type AdminDeps } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { ACP_ERROR, AcpError, type AcpConnection, type AcpElicitationAnswer, type AcpElicitationField, type AcpElicitationRequest } from "../src/agent/acp/stdio.js"
import type { ManagedAgent } from "../src/agent/acp/registry.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const TOKEN = "synthetic-shared-admin-bearer"
const OWNER: AuthUser = { id: 11, username: "deowner11", role: "user", mustChangePassword: false, displayName: "会话所有者" }
const OTHER: AuthUser = { id: 22, username: "deadmin22", role: "admin", mustChangePassword: false, displayName: "另一个账号" }
const CONVERSATIONS = "/api/admin/digital-employee/conversations"
const AGENTS = "/api/admin/digital-employee/agents"
const ACTIVITY = "/api/admin/digital-employee/activity"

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
  ask: (request: { id: number | string; message: string; fields: AcpElicitationField[]; codexAsync?: true }) => void
  /** 模拟 agent 陆续输出正文：参数是到目前为止的完整正文。 */
  emitText: (text: string) => void
}) => Promise<{ text: string; stopReason: string }>

/** ACP 连接替身：只实现数字员工路由用到的方法，并记录收到的 prompt 与答复。 */
class FakeConnection {
  readonly models = ["demo/test", "demo/fast"]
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
      ask: request => options?.onElicitation?.({ ...request, sessionId }),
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

function makeAgent(ownerId: number, patch: Partial<ManagedAgent> = {}): ManagedAgent {
  return {
    id: `agent-${ownerId}`, name: "测试助手", ownerId, offline: false, nodeGeneration: 1, fingerprint: `fp-${ownerId}`,
    profile: { preset: "通用" } as never, host: { id: `host-${ownerId}` } as never,
    ...patch,
  }
}

/**
 * 只挂数字员工路由的轻量应用：请求身份直接注入，ACP 登记表与连接都是替身。
 * agents 是登记表里的全部助手；connections 依次作为每次新开连接的结果（用完后回退到 connection）。
 * 多个账号共用同一个运行时与库时传 runtime 与 store（运行名额、租约与审计才在同一份上计数）。
 */
async function start(options: {
  acpDaemon?: Pick<NonNullable<AdminDeps["acpDaemon"]>, "generation" | "openbot">
  user?: AuthUser | null; agent?: ManagedAgent; agents?: ManagedAgent[]; agentMap?: Map<string, ManagedAgent>
  connection?: FakeConnection; connections?: FakeConnection[]
  store?: DigitalEmployeeStore; runtime?: DigitalEmployeeRuntime; runtimeOptions?: DigitalEmployeeRuntimeOptions; baseDir?: string
} = {}) {
  const store = options.store ?? new DigitalEmployeeStore(null)
  const runtime = options.runtime ?? createDigitalEmployeeRuntime(store, options.runtimeOptions)
  const connection = options.connection ?? new FakeConnection()
  const agent = options.agent ?? makeAgent(OWNER.id)
  const agents = options.agentMap ?? new Map<string, ManagedAgent>((options.agents ?? [agent]).map(item => [item.id, item]))
  const connections = options.connections ?? []
  const registry = {
    workspace: { read: () => ({ hosts: [{ id: "host1", ownerId: OWNER.id }] }) },
    catalog: () => ({ status: "ready" as const, agents }),
    open: () => (connections.length ? connections.shift()! : connection) as unknown as AcpConnection,
  }
  const app = Fastify({ logger: false })
  const user = options.user === undefined ? OWNER : options.user
  app.addHook("onRequest", async req => { req.authUser = user })
  registerDigitalEmployeeRoutes(app, { loader: { acpRegistry: registry }, acpDaemon: options.acpDaemon, baseDir: options.baseDir } as unknown as AdminDeps, runtime)

  const post = (url: string, payload?: object) => app.inject({ method: "POST", url, payload })
  const get = (url: string) => app.inject({ method: "GET", url })
  const patch = (url: string, payload?: object) => app.inject({ method: "PATCH", url, payload })
  const del = (url: string) => app.inject({ method: "DELETE", url })
  const createConversation = async (agentId = agent.id, title?: string): Promise<string> => {
    const res = await post(CONVERSATIONS, { agentId, ...(title ? { title } : {}) })
    expect(res.statusCode).toBe(200)
    return (res.json() as { conversation: { id: string } }).conversation.id
  }
  /** 等本轮运行结束并从活动表移除。 */
  const waitForRun = async (conversationId: string): Promise<void> => {
    for (let round = 0; round < 400 && runtime.runs.has(conversationId); round += 1) await new Promise(resolve => setTimeout(resolve, 5))
    expect(runtime.runs.has(conversationId)).toBe(false)
  }
  return {
    app, store, runtime, connection, agent, agents, post, get, patch, del, createConversation, waitForRun,
    close: async () => { await runtime.close(); store.close(); await app.close() },
  }
}

type EventsBody = { events: Array<{ id: number; type: string }>; lastEventId: number; hasMore: boolean; status: string }
type RosterAgent = { id: string; shared: boolean; enabled: boolean; online: boolean }

/** 把一条已写入的事件改成损坏记录（payload 不再是合法 JSON）。 */
function corruptEvent(store: DigitalEmployeeStore, id: number): void {
  store.db.prepare("UPDATE digital_employee_events SET payload_json=? WHERE id=?").run("{broken", id)
}

describe("数字员工快捷内容", () => {
  const listUrl = EMPLOYEE_QUICK_INPUTS_PATH + "?username=" + OWNER.username
  const firstInput = { title: "验收摘要", content: "第一行\n第二行" }

  function save(app: Awaited<ReturnType<typeof start>>["app"], revision: number, items: EmployeeQuickInputDraft[], username = OWNER.username) {
    return app.inject({ method: "PUT", url: EMPLOYEE_QUICK_INPUTS_PATH, payload: { username, revision, items } })
  }

  it("清单数据损坏时提示读取失败，响应不含损坏记录", async () => {
    const f = await start()
    try {
      f.store.db.prepare("INSERT INTO employee_quick_inputs(owner_id,revision,items) VALUES(?,1,?)")
        .run(OWNER.id, "{合成损坏记录")
      const result = await f.get(listUrl)
      expect(result.statusCode).toBe(503)
      expect(result.headers["cache-control"]).toContain("no-store")
      expect(result.json()).toEqual({ error: "快捷内容暂时无法读取，请稍后重试" })
    } finally { await f.close() }
  })

  it("创建、重排、编辑和移除条目后，新开的平台实例读取同一份有序清单", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "employee-quick-inputs-"))
    dirs.push(dir)
    const file = path.join(dir, "employee.db")
    const initial = await start({ store: new DigitalEmployeeStore(file) })
    let saved: EmployeeQuickInputsSnapshot
    try {
      expect((await initial.get(listUrl)).json()).toEqual({ revision: 0, items: [] })
      const created = await save(initial.app, 0, [firstInput, { title: "提问", content: "请核对结果" }])
      expect(created.statusCode).toBe(200)
      const [first, second] = created.json<EmployeeQuickInputsSnapshot>().items
      const edited = await save(initial.app, 1, [second!, { ...first!, title: "更新的摘要" }])
      expect(edited.statusCode).toBe(200)
      expect(edited.json().items.map((item: { title: string }) => item.title)).toEqual(["提问", "更新的摘要"])
      const removed = await save(initial.app, 2, [edited.json<EmployeeQuickInputsSnapshot>().items[1]!])
      expect(removed.statusCode).toBe(200)
      saved = removed.json<EmployeeQuickInputsSnapshot>()
      expect(saved).toEqual({ revision: 3, items: [{ id: first!.id, title: "更新的摘要", content: firstInput.content }] })
      expect(initial.connection.prompts).toEqual([])
    } finally { await initial.close() }

    const reopened = await start({ store: new DigitalEmployeeStore(file) })
    try { expect((await reopened.get(listUrl)).json()).toEqual(saved) }
    finally { await reopened.close() }
  })

  it("按登录账号隔离清单，拒绝未登录、跨账号请求和过期版本", async () => {
    const owner = await start()
    const other = await start({ user: OTHER, store: owner.store })
    const guest = await start({ user: null, store: owner.store })
    try {
      const created = await save(owner.app, 0, [firstInput])
      expect(created.statusCode).toBe(200)
      expect((await guest.get(listUrl)).statusCode).toBe(403)
      expect((await other.get(listUrl)).statusCode).toBe(403)
      expect((await save(other.app, 1, [])).statusCode).toBe(403)
      expect((await other.get(EMPLOYEE_QUICK_INPUTS_PATH + "?username=" + OTHER.username)).json()).toEqual({ revision: 0, items: [] })

      expect((await save(owner.app, 1, [{ title: " ", content: "正文" }])).statusCode).toBe(400)
      expect((await save(owner.app, 1, [{ title: "超限", content: "文".repeat(2001) }])).statusCode).toBe(400)
      const [left, right] = await Promise.all([
        save(owner.app, 1, [{ title: "窗口一", content: "草稿一" }]),
        save(owner.app, 1, [{ title: "窗口二", content: "草稿二" }]),
      ])
      expect([left.statusCode, right.statusCode].sort()).toEqual([200, 409])
      const winner = left.statusCode === 200 ? left : right
      expect((await owner.get(listUrl)).json()).toEqual(winner.json())
    } finally {
      await guest.close()
      await other.close()
      await owner.close()
    }
  })
})

describe("数字员工路由：身份与归属", () => {
  it("个人用量按北京时间和可见范围汇总，排除分支副本、重复发送与其他人的会话", async () => {
    let now = Date.parse("2026-12-25T15:59:59Z") / 1000
    const store = new DigitalEmployeeStore(null, () => now)
    const shared = makeAgent(OTHER.id, { profile: { shared: true } as never })
    const own = makeAgent(OWNER.id)
    const f = await start({ store, agents: [own, shared] })
    try {
      const id = await f.createConversation(shared.id)
      const run = (cid: string, key: string, end: "complete" | "failed" | "interrupted") => {
        const turn = store.startTurn(cid, "私有内容", key)
        if (turn.kind !== "started") throw Error("turn")
        now += 2
        store.finishRun(cid, turn.replyMessage.id, "私有回复", end)
        return turn.replyMessage.id
      }
      const anchor = run(id, "first", "complete")
      expect(store.startTurn(id, "重放", "first").kind).toBe("replayed")
      const branch = store.branch(store.get(id, OWNER.id)!, anchor)!
      run(branch.id, "second", "failed")
      store.preference(branch.id, OWNER.id, "archived", true)
      run(id, "third", "interrupted")
      run(store.create(OTHER.id, shared.id).id, "other", "complete")
      const waiting = store.create(OWNER.id, own.id)
      store.startTurn(waiting.id, "私有问题", "wait")
      store.setConversationStatus(waiting.id, "waiting_input")
      const res = await f.get(ACTIVITY + "?ownerId=" + OTHER.id)
      expect(res.statusCode).toBe(200)
      expect(res.body).not.toContain("私有")
      expect(res.json()).toEqual({
        today: "2026-12-26",
        days: [
          { agentId: shared.id, date: "2026-12-25", complete: 1, failed: 0, interrupted: 0, elapsedMs: 2000, timed: 1, failedConversation: null },
          { agentId: shared.id, date: "2026-12-26", complete: 0, failed: 1, interrupted: 1, elapsedMs: 0, timed: 0, failedConversation: branch.id },
        ],
        waiting: [{ agentId: own.id, conversationId: waiting.id }],
        conversations: [{ agentId: own.id, total: 1 }, { agentId: shared.id, total: 2 }],
        modelCounts: [],
      })
      f.agents.set(shared.id, makeAgent(OTHER.id))
      expect((await f.get(ACTIVITY)).json()).toMatchObject({ days: [], conversations: [{ agentId: own.id, total: 1 }] })
      f.agents.set(shared.id, shared)
      now += 29 * 86400
      expect((await f.get(ACTIVITY)).json().days).toHaveLength(1)
      now += 86400
      expect((await f.get(ACTIVITY)).json().days).toEqual([])
      const custom = await f.get(ACTIVITY + '?from=2026-12-25&to=2026-12-25')
      expect(custom.statusCode).toBe(200)
      expect(custom.json()).toMatchObject({
        range: { from: '2026-12-25', to: '2026-12-25' },
        days: [res.json().days[0]], waiting: res.json().waiting, conversations: res.json().conversations,
      })
      for (const query of [
        '?from=2026-12-25', '?from=2026-02-30&to=2026-12-25', '?from=2026-12-26&to=2026-12-25',
        '?from=2025-12-01&to=2026-12-25', '?from=2099-01-01&to=2099-01-01',
      ]) expect((await f.get(ACTIVITY + query)).statusCode).toBe(400)
    } finally { await f.close() }
  })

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
      expect((await app.inject({ method: "GET", url: ACTIVITY, headers: bearer })).statusCode).toBe(403)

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
      // 会话级的两个新接口登记在成员可用的路由里：经完整路由栈（角色守卫 + 归属校验）重命名与删除都可达。
      const conversationUrl = `${CONVERSATIONS}/${created.json().conversation.id}`
      const renamed = await app.inject({ method: "PATCH", url: conversationUrl, headers: { cookie }, payload: { title: "经完整路由重命名" } })
      expect(renamed.statusCode).toBe(200)
      expect(renamed.json().conversation.title).toBe("经完整路由重命名")
      expect((await app.inject({ method: "DELETE", url: conversationUrl, headers: { cookie: otherCookie } })).statusCode).toBe(404)
      expect((await app.inject({ method: "DELETE", url: conversationUrl, headers: { cookie } })).statusCode).toBe(200)
      // 未登录或只带全局 Bearer 时，这两个接口与其余数字员工接口同一口径。
      expect((await app.inject({ method: "DELETE", url: conversationUrl, headers: bearer })).statusCode).toBe(403)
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
      expect((await theirs.get(`${CONVERSATIONS}/${conversationId}/export`)).statusCode).toBe(404)
      expect((await mine.patch(`${CONVERSATIONS}/${conversationId}`, { pinned: true })).statusCode).toBe(200)
      expect(mine.store.list(OWNER.id)[0]?.pinned).toBe(true)
      await mine.patch(`${CONVERSATIONS}/${conversationId}`, { pinned: false })
      expect(mine.store.list(OWNER.id)[0]?.pinned).toBeFalsy()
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
  it("生成中的回复不算已结束：列表不泄露生成中的文本，lastReplyId 仍是上一条已结束的回复；完成、失败、停止后换成它", async () => {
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

      // 正文开始生成后，仍显示用户提问；lastReplyId 仍是第一条回复。
      emit("正在整理第二周……")
      expect(await list(f)).toEqual([expect.objectContaining({ status: "running", preview: "继续整理第二周", lastReplyId: firstReply.id })])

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
    // 注入可推进的时钟：真实时钟下两个会话可能落在同一毫秒，排序会退化为按随机 id 比较。
    let now = 1_000
    const mine = await start({ store: new DigitalEmployeeStore(null, () => now) })
    // 另一个账号共用同一个库：列表按登录账号取会话，看不到这个账号的会话和最近文本。
    const theirs = await start({ user: OTHER, agent: makeAgent(OWNER.id), store: mine.store })
    try {
      const empty = await mine.createConversation()
      now += 1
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
  it("分段正文在生成中不可见，完成后只回放一次完整回复", async () => {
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
      await new Promise(resolve => setTimeout(resolve, 400))
      const result = (await f.get(`${CONVERSATIONS}/${conversationId}/events`)).json()
      expect(JSON.stringify(result.events)).not.toContain("第一段")
      expect(f.store.messages(conversationId)[1]?.content).toBe("")
      await f.waitForRun(conversationId)
      const contents = f.store.events(conversationId, 0)
        .filter(event => event.type === "message")
        .map(event => (event.payload as { content?: string; status?: string }))
        .filter(payload => payload.status === "running" && payload.content)
        .map(payload => payload.content)
      expect(contents).toEqual([])
      expect(f.store.messages(conversationId)[1]).toMatchObject({ content: "第一段第二段", status: "complete" })
    } finally { await f.close() }
  })

  it("停止时不把过程文字保留为回复", async () => {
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
      expect(f.store.messages(conversationId)[1]).toMatchObject({ content: "本轮已停止", status: "interrupted" })
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("interrupted")
      expect(f.store.events(conversationId, 0).some(event => event.type === "error" && (event.payload as { error?: string }).error === "本轮已停止")).toBe(true)
    } finally { await f.close() }
  })

  it("续聊沿用第一条消息命名与同一个连接，停用后仍能读取历史但不能新发", async () => {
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
      expect(((await f.get(AGENTS)).json() as { agents: RosterAgent[] }).agents[0]).toMatchObject({ enabled: false, shared: false })
      expect((await f.get(url)).json().messages).toHaveLength(4)
      expect((await f.post(url, { clientMessageId: "offline-001", text: "离线发送" })).statusCode).toBe(409)
      expect(f.connection.prompts).toHaveLength(2)
    } finally { await f.close() }
  })

  it("ZCode 将额度错误包装为正常结束时仍显示失败并隐藏请求标识", async () => {
    const f = await start({ agent: makeAgent(OWNER.id, { profile: { preset: "zcode" } as never }) })
    const text = "[Turn failed: 1310 使用上限 FAKE-ID (Turn execution failed). This reply was not completed — resolve the cause above, then resend.]"
    try {
      f.connection.script = async ({ emitText }) => { emitText(text); return { text, stopReason: "end_turn" } }
      const id = await f.createConversation()
      await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "stopreason-01", text: "测试" })
      await f.waitForRun(id)
      expect(f.store.messages(id).at(-1)?.status).toBe("failed")
      expect(f.store.messages(id).at(-1)?.content).toContain("额度")
      expect(JSON.stringify(f.store.messages(id))).not.toContain("FAKE-ID")
      expect(f.runtime.leases.size).toBe(0)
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

  it("长篇分析只在助手提示里引导分段，保留提问原文且不干预明确的输出格式", async () => {
    const f = await start()
    try {
      const id = await f.createConversation()
      const questions = ["请分析问题并给出排查步骤", "把排查步骤以 JSON 格式输出", "只回复一句话概括分析结果", "分析结果不要用 Markdown", "请总结", "收到"]
      for (const [i, text] of questions.entries()) {
        await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "layout-case-" + i, text })
        await f.waitForRun(id)
      }
      expect(f.store.messages(id).filter(m => m.role === "user").map(m => m.content)).toEqual(questions)
      expect(f.connection.prompts[0]).toContain(questions[0])
      expect(f.connection.prompts[0]).toContain("分段")
      expect(f.connection.prompts.slice(1)).toEqual(questions.slice(1))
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

      const snapshot = (await f.get(`${CONVERSATIONS}/${conversationId}/export`)).json()
      expect(snapshot.messages).toMatchObject([{ text: "整理本周进展" }, { text: "本周进展已整理", status: "complete", elapsedMs: expect.any(Number) }])
      expect(snapshot.conversation).not.toHaveProperty("ownerId")
      expect(f.store.get(conversationId, OWNER.id)?.status).toBe("idle")
    } finally {
      await f.close()
    }
  })

  it("同一 clientMessageId 重放返回原消息，不会重复开跑；本轮未结束时按优先级排队并可移除", async () => {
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

      const stale = { replyId: "previous-reply" }
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/cancel`, stale)).statusCode).toBe(409)
      expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, {
        ...stale, clientMessageId: "cmid-stale-now", text: "过期插队", mode: "now",
      })).statusCode).toBe(409)
      expect(f.runtime.runs.get(conversationId)?.controller.signal.aborted).toBe(false)
      await send("cmid-replay-02", "第二条")
      await send("cmid-replay-02", "第二条")
      await send("cmid-replay-03", "第三条")
      await send("cmid-replay-04", "撤回")
      await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-replay-05", text: "优先", mode: "first" })
      expect((await f.patch(`${CONVERSATIONS}/${conversationId}`, { removeQueued: "cmid-replay-04" })).statusCode).toBe(200)
      expect(f.store.queue(conversationId).map(q => q.text)).toEqual(["优先", "第二条", "第三条"])
      expect(f.store.messages(conversationId)).toHaveLength(2)
      release()
      await f.waitForRun(conversationId)
      expect(connection.prompts).toEqual(["你好", "优先", "第二条", "第三条"])
      expect(f.store.queue(conversationId)).toEqual([])
      expect((await send("cmid-replay-02", "第二条")).statusCode).toBe(200)
      expect(f.store.messages(conversationId)).toHaveLength(8)
    } finally {
      await f.close()
    }
  })

  it("停止后保留队列，重放不改变顺序，只有当前队首可以恢复", async () => {
    const first = new FakeConnection()
    first.script = ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new AcpError(ACP_ERROR.ABORTED)), { once: true })
    })
    const f = await start({ connections: [first] })
    try {
      const id = await f.createConversation()
      const url = `${CONVERSATIONS}/${id}/messages`
      const send = (text: string, mode = "tail") => f.post(url, { text, clientMessageId: "queued-id-" + text, mode })
      await send("A")
      await send("B")
      await send("C")
      await f.post(`${CONVERSATIONS}/${id}/cancel`, {})
      await f.waitForRun(id)
      await send("C", "first")
      expect((await f.get(url)).json().queue.map((q: { text: string }) => q.text)).toEqual(["B", "C"])
      expect((await f.post(url, { resume: "queued-id-C" })).statusCode).toBe(409)
      expect((await f.post(url, { resume: "queued-id-B" })).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(f.store.messages(id).filter(m => m.role === "user").map(m => m.content)).toEqual(["A", "B", "C"])
    } finally { await f.close() }
  })

  it("立即插入先停止当前运行，处理插入消息后按原序接着执行", async () => {
    const first = new FakeConnection()
    first.script = ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new AcpError(ACP_ERROR.ABORTED)), { once: true })
    })
    const f = await start({ connections: [first] })
    try {
      const id = await f.createConversation()
      const send = (text: string, mode = "tail") => f.post(`${CONVERSATIONS}/${id}/messages`, { text, clientMessageId: "queue-id-" + text, mode })
      await send("A")
      await send("B")
      await send("C", "now")
      await f.waitForRun(id)
      expect(f.store.messages(id).filter(m => m.role === "user").map(m => m.content)).toEqual(["A", "C", "B"])
      expect(f.store.messages(id)[1]?.status).toBe("interrupted")
    } finally { await f.close() }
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
  it("Codex 异步表拒绝空答和占位，允许部分补答，投递失败可复核", async () => {
    const connection = new FakeConnection()
    let release!: () => void
    connection.script = async ({ ask }) => {
      ask({ id: 42, codexAsync: true, message: "请选择", fields: [
        { name: "question_0", type: "string", required: false,
          options: ["周六", "None of the above"].map(value => ({ value, title: value })) },
        { name: "question_0_note", type: "string", required: false },
        { name: "question_1", type: "string", required: false },
      ] })
      await new Promise<void>(resolve => { release = resolve })
      return { text: "结束", stopReason: "end_turn" }
    }
    const f = await start({ connection })
    try {
      const id = await f.createConversation()
      const url = CONVERSATIONS + "/" + id
      await f.post(url + "/messages", { clientMessageId: "async-qa-date", text: "日期" })
      await vi.waitFor(() => expect(f.store.pendingAsks(id)).toHaveLength(1))
      const ask = f.store.pendingAsks(id)[0]!
      const post = (answers: string[][]) => f.post(url + "/asks/" + ask.id + "/answer", { answers })
      for (const empty of [[[], [], []], [["None of the above"], ["  "], []], [[], [], ["user_note: "]]])
        expect((await post(empty)).statusCode).toBe(400)
      expect(connection.answers).toHaveLength(0)
      expect((await post([[], ["周三"], []])).statusCode).toBe(200)
      expect(f.store.getAsk(ask.id, id)?.status).toBe("submitted")
      f.store.droppedAnswer(id, ask.messageId)
      expect(f.store.getAsk(ask.id, id)).toMatchObject({ status: "failed", answers: [[], ["周三"], []] })
    } finally { release?.(); await f.close() }
  })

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

/** 一轮挂起、等用例放行的脚本：把会话保持在运行中；被中止时按「已停止」收尾。 */
function hangingScript() {
  let release: () => void = () => {}
  let notify: () => void = () => {}
  const started = new Promise<void>(resolve => { notify = resolve })
  const script: PromptScript = ({ signal }) => new Promise((resolve, reject) => {
    release = () => resolve({ text: "挂起后的回答", stopReason: "end_turn" })
    signal.addEventListener("abort", () => reject(new AcpError(ACP_ERROR.ABORTED)), { once: true })
    notify()
  })
  return { script, started, release: () => release() }
}

describe("数字员工路由：名册与共享助手", () => {
  const sharedAgent = () => makeAgent(OTHER.id, {
    id: "agent-22-shared", name: "共享助手", host: { id: "host-22" } as never,
    profile: { preset: "zcode", shared: true } as never,
  })
  const roster = async (f: Awaited<ReturnType<typeof start>>) => ((await f.get(AGENTS)).json() as { agents: RosterAgent[] }).agents

  it("名册列出自己的和共享的助手，带启用与电脑在线状态；他人的私有助手不出现", async () => {
    const agents = [
      makeAgent(OWNER.id, { host: { id: "host-11-online" } as never }),
      makeAgent(OWNER.id, { id: "agent-11-off", name: "停用助手", offline: true, host: { id: "host-11-online" } as never }),
      sharedAgent(),
      makeAgent(OTHER.id, { id: "agent-22-private", name: "他人私有" }),
    ]
    const presence = vi.fn<NonNullable<DigitalEmployeeRuntimeOptions["presence"]>>(() => ({ "host-11-online": { state: "online" }, "host-22": { state: "offline" } }))
    const mine = await start({ agents, runtimeOptions: { presence } })
    // 另一个账号共用登记表：只看到自己的两个助手，看不到别人的私有助手。
    const theirs = await start({ user: OTHER, agents, agent: agents[3]!, runtimeOptions: { presence } })
    try {
      expect(await roster(mine)).toEqual([
        { id: "agent-11", name: "测试助手", description: "通用", shared: false, enabled: true, online: true, hostId: "host-11-online" },
        { id: "agent-11-off", name: "停用助手", description: "通用", shared: false, enabled: false, online: true, hostId: "host-11-online" },
        { id: "agent-22-shared", name: "共享助手", description: "zcode", shared: true, enabled: true, online: false },
      ])
      // 电脑状态只按名册里助手所在的主机查询，一次取齐。
      expect(presence).toHaveBeenCalledTimes(1)
      expect(presence.mock.calls[0]![0].map(host => host.id)).toEqual(["host-11-online", "host-11-online", "host-22"])
      expect((await roster(theirs)).map(item => [item.id, item.shared])).toEqual([["agent-22-shared", false], ["agent-22-private", false]])
    } finally {
      await theirs.close()
      await mine.close()
    }
  })

  it("共享助手可以对话，每轮写审计且不含内容；取消共享后名册与列表不再出现，发送被拒，历史仍可读可删", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-de-share-"))
    dirs.push(base)
    const agent = sharedAgent()
    const f = await start({ agents: [agent], baseDir: base })
    try {
      const conversationId = await f.createConversation(agent.id)
      const send = (clientMessageId: string, text: string) => f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId, text })
      expect((await send("cmid-shared-001", "帮我看看这台电脑上的事")).statusCode).toBe(200)
      await f.waitForRun(conversationId)
      expect((await send("cmid-shared-002", "第二条")).statusCode).toBe(200)
      await f.waitForRun(conversationId)

      // 每一轮都留痕：谁、何时、用了哪个助手；对话内容不进审计。
      const records = readAdminAudit(base).filter(record => record.action === "digital-employee-shared-run")
      expect(records).toEqual([
        expect.objectContaining({ operator: OWNER.username, category: "本机执行", target: "数字员工", scope: agent.id, allowed: true }),
        expect.objectContaining({ operator: OWNER.username, category: "本机执行", scope: agent.id }),
      ])
      expect(JSON.stringify(records)).not.toContain("帮我看看这台电脑上的事")

      // 所有者关闭共享：名册与会话列表里都不再出现；旧会话读得到、删得掉，但不能再发，也不能再新建。
      f.agents.set(agent.id, { ...agent, profile: { preset: "zcode" } as never })
      expect(await roster(f)).toEqual([])
      expect(((await f.get(CONVERSATIONS)).json() as { conversations: unknown[] }).conversations).toEqual([])
      expect((await f.get(`${CONVERSATIONS}/${conversationId}/messages`)).statusCode).toBe(200)
      const refused = await send("cmid-shared-003", "还想再问")
      expect(refused.statusCode).toBe(409)
      expect(refused.json()).toMatchObject({ ok: false, code: "assistant_unavailable", error: "助手已被所有者取消共享，这个会话只能查看" })
      expect(f.store.messages(conversationId)).toHaveLength(4)
      expect((await f.post(CONVERSATIONS, { agentId: agent.id })).statusCode).toBe(404)
      expect((await f.del(`${CONVERSATIONS}/${conversationId}`)).statusCode).toBe(200)
      expect(f.store.get(conversationId, OWNER.id)).toBeNull()
    } finally { await f.close() }
  })

  it("用自己或私有的助手对话不写共享审计", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-de-audit-"))
    dirs.push(base)
    const agents = [makeAgent(OWNER.id), sharedAgent()]
    const mine = await start({ agents, baseDir: base })
    const theirs = await start({ user: OTHER, agents, agent: agents[1], baseDir: base })
    try {
      for (const [f, agentId, clientMessageId] of [[mine, agents[0]!.id, "cmid-own-0001"], [theirs, agents[1]!.id, "cmid-shared-own-01"]] as const) {
        const conversationId = await f.createConversation(agentId)
        expect((await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId, text: "自己的助手" })).statusCode).toBe(200)
        await f.waitForRun(conversationId)
      }
      expect(readAdminAudit(base).filter(record => record.action === "digital-employee-shared-run")).toEqual([])
    } finally {
      await theirs.close()
      await mine.close()
    }
  })

  it("已停用的助手：名册标为未启用，不能新建会话也不能发送，历史仍可读、可重命名、可删除", async () => {
    const agents = [makeAgent(OWNER.id), sharedAgent()]
    const f = await start({ agents })
    try {
      const own = await f.createConversation(agents[0]!.id)
      const shared = await f.createConversation(agents[1]!.id)
      f.agents.set(agents[0]!.id, { ...agents[0]!, offline: true })
      f.agents.set(agents[1]!.id, { ...agents[1]!, offline: true })
      expect((await roster(f)).map(item => [item.id, item.enabled, item.shared])).toEqual([["agent-11", false, false], ["agent-22-shared", false, true]])

      const ownCreate = await f.post(CONVERSATIONS, { agentId: agents[0]!.id, title: "停用后新建" })
      expect(ownCreate.statusCode).toBe(409)
      expect(ownCreate.json()).toMatchObject({ code: "assistant_disabled", error: "助手已停用，可在助手管理中重新启用" })
      const sharedCreate = await f.post(CONVERSATIONS, { agentId: agents[1]!.id, title: "停用后新建" })
      expect(sharedCreate.statusCode).toBe(409)
      expect(sharedCreate.json()).toMatchObject({ code: "assistant_disabled", error: "助手已被所有者停用" })

      const ownSend = await f.post(`${CONVERSATIONS}/${own}/messages`, { clientMessageId: "cmid-disabled-01", text: "停用后发送" })
      expect(ownSend.statusCode).toBe(409)
      expect(ownSend.json()).toMatchObject({ code: "assistant_unavailable", error: "助手已停用，可在助手管理中重新启用后继续对话" })
      const sharedSend = await f.post(`${CONVERSATIONS}/${shared}/messages`, { clientMessageId: "cmid-disabled-02", text: "停用后发送" })
      expect(sharedSend.json()).toMatchObject({ code: "assistant_unavailable", error: "助手已被所有者停用，这个会话只能查看" })
      // 既停用又取消共享：按「取消共享」说，免得对话人去等所有者重新启用。
      f.agents.set(agents[1]!.id, { ...agents[1]!, offline: true, profile: { preset: "zcode" } as never })
      expect((await f.post(`${CONVERSATIONS}/${shared}/messages`, { clientMessageId: "cmid-disabled-03", text: "停用后发送" })).json()).toMatchObject({ code: "assistant_unavailable", error: "助手已被所有者取消共享，这个会话只能查看" })
      f.agents.set(agents[1]!.id, { ...agents[1]!, offline: true })
      expect(f.store.messages(own)).toHaveLength(0)
      expect(f.connection.prompts).toEqual([])
      // 只读：历史与列表照常，个人命名与删除不受影响。
      expect((await f.get(`${CONVERSATIONS}/${own}/messages`)).statusCode).toBe(200)
      expect(((await f.get(CONVERSATIONS)).json() as { conversations: Array<{ id: string }> }).conversations.map(item => item.id).sort()).toEqual([own, shared].sort())
      expect((await f.patch(`${CONVERSATIONS}/${own}`, { title: "留作记录" })).statusCode).toBe(200)
      expect((await f.del(`${CONVERSATIONS}/${shared}`)).statusCode).toBe(200)
      // 幂等重放先于可用性判断：停用前已发出的消息重发仍拿回原消息，不会再开跑。
      f.agents.set(agents[0]!.id, { ...agents[0]!, offline: false })
      const first = await f.post(`${CONVERSATIONS}/${own}/messages`, { clientMessageId: "cmid-disabled-03", text: "停用前发出的" })
      expect(first.statusCode).toBe(200)
      await f.waitForRun(own)
      f.agents.set(agents[0]!.id, { ...agents[0]!, offline: true })
      const replay = await f.post(`${CONVERSATIONS}/${own}/messages`, { clientMessageId: "cmid-disabled-03", text: "停用前发出的" })
      expect(replay.statusCode).toBe(200)
      expect(replay.json().message.id).toBe(first.json().message.id)
      expect(f.connection.prompts).toHaveLength(1)
    } finally { await f.close() }
  })

  it("电脑明确离线时不新建会话，发送也不落库；没有在线状态来源时不拦", async () => {
    const presence = vi.fn<NonNullable<DigitalEmployeeRuntimeOptions["presence"]>>(() => ({ "host-11": { state: "offline" } }))
    const f = await start({ runtimeOptions: { presence } })
    try {
      const created = await f.post(CONVERSATIONS, { agentId: f.agent.id })
      expect(created.statusCode).toBe(409)
      expect(created.json()).toMatchObject({ ok: false, code: "assistant_host_offline", error: "助手所在电脑当前未连接" })

      presence.mockReturnValue({ "host-11": { state: "online" } })
      expect((await roster(f))[0]?.online).toBe(true)
      const conversationId = await f.createConversation()

      // 配对被撤销同样视为连不上：这条消息不会以一条失败回复落库。
      presence.mockReturnValue({ "host-11": { state: "revoked" } })
      expect((await roster(f))[0]?.online).toBe(false)
      const refused = await f.post(`${CONVERSATIONS}/${conversationId}/messages`, { clientMessageId: "cmid-hostoff-01", text: "电脑离线时发送" })
      expect(refused.statusCode).toBe(409)
      expect(refused.json()).toMatchObject({ ok: false, code: "assistant_host_offline" })
      expect(f.store.messages(conversationId)).toHaveLength(0)
      expect(f.connection.prompts).toEqual([])
    } finally { await f.close() }
  })

  it("握手期间助手被停用或取消共享：开跑前的复核发现后，不把消息发给助手", async () => {
    const gate: { release: () => void; opened: () => void } = { release: () => {}, opened: () => {} }
    const initializing = new Promise<void>(resolve => { gate.opened = resolve })
    // 连接的握手停在用例放行之前：路由检查通过之后、消息发出之前，登记表还有机会变化。
    class GatedConnection extends FakeConnection {
      override async initialize(): Promise<void> {
        gate.opened()
        await new Promise<void>(resolve => { gate.release = resolve })
      }
    }
    const run = async (agents: ManagedAgent[], change: (f: Awaited<ReturnType<typeof start>>) => void) => {
      const connection = new GatedConnection()
      const f = await start({ agents, connection })
      try {
        const id = await f.createConversation(agents[0]!.id)
        expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-race-0001", text: "握手期间发生变化" })).statusCode).toBe(200)
        await initializing
        change(f)
        gate.release()
        await f.waitForRun(id)
        // 消息没有发到助手上；这一轮按失败收尾，用户看到原因，可以重新发送。
        expect(connection.prompts).toEqual([])
        expect(f.store.messages(id).at(-1)).toMatchObject({ status: "failed", content: "助手的配置或启用状态已变化，本次消息未发送" })
        expect(f.store.get(id, OWNER.id)?.status).toBe("idle")
        expect(f.runtime.leases.size).toBe(0)
      } finally {
        gate.release()
        await f.close()
      }
    }
    // 自己的助手在握手期间被停用。
    await run([makeAgent(OWNER.id)], f => { f.agents.set(f.agent.id, { ...f.agent, offline: true }) })
    // 共享助手在握手期间被所有者取消共享：对话人不是所有者，同样不能再把消息发过去。
    await run([sharedAgent()], f => {
      const agent = f.agents.get("agent-22-shared")!
      f.agents.set(agent.id, { ...agent, profile: { preset: "zcode" } as never })
    })
  })

  it("路由检查通过后、开跑前助手已不可用：开跑前的复核同样不把消息发给助手", async () => {
    // 登记表被读取三次：新建会话一次、发送时的归属检查一次、开跑前的复核一次。第三次读到的助手已经停用
    // （模拟路由检查通过之后登记表被改写）。
    const agent = makeAgent(OWNER.id)
    let reads = 0
    const agents = new Map<string, ManagedAgent>([[agent.id, agent]])
    const get = agents.get.bind(agents)
    agents.get = (key: string) => {
      const item = get(key)
      reads += 1
      return item && reads >= 3 && item.id === agent.id ? { ...item, offline: true } : item
    }
    const f = await start({ agentMap: agents })
    try {
      const id = await f.createConversation()
      expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-race-0002", text: "开跑前被停用" })).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(f.connection.prompts).toEqual([])
      expect(f.store.messages(id).at(-1)).toMatchObject({ status: "failed", content: "助手配置或启用状态已变化，请刷新后重试" })
      expect(f.runtime.leases.size).toBe(0)
    } finally { await f.close() }
  })

  it("Codex 满载时保留本轮并提示稍后重试，不泄漏内部错误", async () => {
    const f = await start({ agent: makeAgent(OWNER.id, { profile: { preset: "codex" } as never }) })
    try {
      f.connection.initialize = async () => { throw new AcpError("acp_host_busy") }
      const id = await f.createConversation()
      await f.post(CONVERSATIONS + "/" + id + "/messages", { clientMessageId: "codex-busy", text: "测试" })
      await f.waitForRun(id)
      expect(f.store.messages(id).at(-1)).toMatchObject({ status: "failed", content: "这台电脑正忙，请稍后重试" })
      expect(f.connection.prompts).toHaveLength(0)
      expect(f.runtime.leases.size).toBe(0)
    } finally { await f.close() }
  })

  it("Codex 并发归还优先淘汰最久未用的空闲连接，下一轮不必反复冷启动", async () => {
    const idle = new FakeConnection()
    const batch = [new FakeConnection(), new FakeConnection()]
    const gates = batch.map(conn => {
      const gate = hangingScript()
      conn.script = gate.script
      return gate
    })
    const f = await start({
      agent: makeAgent(OWNER.id, { profile: { preset: "codex" } as never }),
      connections: [idle, ...batch], runtimeOptions: { maxLeases: 2 },
    })
    const send = async (id: string, text: string) => {
      const res = await f.post(CONVERSATIONS + "/" + id + "/messages", { clientMessageId: "batch-" + text, text })
      expect(res.statusCode).toBe(200)
    }
    try {
      const old = await f.createConversation()
      await send(old, "previous")
      await f.waitForRun(old)
      const ids = await Promise.all(batch.map((_, i) => f.createConversation(f.agent.id, "batch " + i)))
      await Promise.all(ids.map(id => send(id, "first")))
      await Promise.all(gates.map(g => g.started))
      for (const g of gates) g.release()
      await Promise.all(ids.map(f.waitForRun))
      expect(idle.closed).toBe(true)
      for (const conn of batch) conn.script = async () => ({ text: "完成", stopReason: "end_turn" })
      await Promise.all(ids.map(id => send(id, "second")))
      await Promise.all(ids.map(f.waitForRun))
      for (const conn of batch) expect(conn.prompts).toEqual(["first", "second"])
    } finally {
      for (const g of gates) g.release()
      await f.close()
    }
  })

  it("Codex 32 个会话同时完成后只保留限额内的连接，重放不重复执行", async () => {
    const tasks = Array.from({ length: 32 }, () => {
      const state = hangingScript()
      const connection = new FakeConnection()
      connection.script = state.script
      return { state, connection }
    })
    const f = await start({
      agent: makeAgent(OWNER.id, { profile: { preset: "codex" } as never }),
      connections: tasks.map(item => item.connection), runtimeOptions: { maxLeases: 8 },
    })
    try {
      const ids = await Promise.all(tasks.map((_, i) => f.createConversation(f.agent.id, "Codex " + i)))
      await Promise.all(ids.map(async (id, i) => {
        const url = CONVERSATIONS + "/" + id + "/messages"
        const body = { clientMessageId: "codex-load-" + i, text: "问题" + i }
        expect((await f.post(url, body)).statusCode).toBe(200)
        expect((await f.post(url, body)).statusCode).toBe(200)
      }))
      await Promise.all(tasks.map(t => t.state.started))
      expect(f.runtime.runs.size).toBe(ids.length)
      for (const t of tasks) t.state.release()
      await Promise.all(ids.map(f.waitForRun))
      expect(f.runtime.leases.size).toBe(8)
      expect(tasks.filter(t => t.connection.alive)).toHaveLength(8)
      expect(tasks.every(t => t.connection.prompts.length === 1)).toBe(true)
      for (const id of ids) expect(f.store.messages(id).at(-1)?.status).toBe("complete")
    } finally {
      for (const t of tasks) t.state.release()
      await f.close()
    }
  })

  it("同一成员跨越原个人和全局上限，并发运行六个会话，重放请求不会启动第二轮", async () => {
    const tasks = Array.from({ length: 6 }, () => {
      const state = hangingScript()
      const connection = new FakeConnection()
      connection.script = state.script
      return { state, connection }
    })
    const f = await start({ connections: tasks.map(item => item.connection) })
    try {
      const ids = await Promise.all(tasks.map((_, i) => f.createConversation(f.agent.id, "并发" + i)))
      await Promise.all(ids.map(async (id, i) => {
        const url = CONVERSATIONS + "/" + id + "/messages"
        const data = { clientMessageId: "parallel-" + i, text: "同时发" }
        const results = await Promise.all([f.post(url, data), f.post(url, data)])
        expect(results.map(r => r.statusCode)).toEqual([200, 200])
        expect(f.store.messages(id)).toHaveLength(2)
        expect(f.store.queue(id)).toEqual([])
      }))
      await Promise.all(tasks.map(t => t.state.started))
      expect(f.runtime.runs.size).toBe(6)
    } finally {
      for (const task of tasks) task.state.release()
      await f.close()
    }
  })

  it("已读回执只接受本人该会话的终态回复，重复或乱序回执不能回退", async () => {
    const f = await start()
    const other = await start({ user: OTHER, store: f.store })
    try {
      const id = await f.createConversation()
      const route = CONVERSATIONS + "/" + id
      const first = f.store.addMessage(id, "assistant", "a", "complete")
      const second = f.store.addMessage(id, "assistant", "b", "complete")
      const active = f.store.addMessage(id, "assistant", "c", "running")
      const foreign = f.store.addMessage(await f.createConversation(f.agent.id, "另一会话"), "assistant", "d", "complete")
      for (const msg of [active, foreign]) expect((await f.patch(route, { readReplyId: msg.id })).statusCode).toBe(400)
      expect((await other.patch(route, { readReplyId: first.id })).statusCode).toBe(404)
      for (const msg of [second, first, second]) {
        expect((await f.patch(route, { readReplyId: msg.id })).json()).toEqual({ readReplyId: second.id })
      }
      expect(f.store.list(OWNER.id).find(c => c.id === id)?.readReplyId).toBe(second.id)
    } finally {
      await other.close()
      await f.close()
    }
  })
})

describe("数字员工路由：会话重命名与删除", () => {
  it("重命名：折成单行并去首尾空白，空白或超长拒绝；不改更新时间，首条消息不覆盖手动命名；改不了他人的会话", async () => {
    const f = await start()
    const theirs = await start({ user: OTHER, agents: [makeAgent(OWNER.id)], agent: makeAgent(OWNER.id), store: f.store })
    try {
      const id = await f.createConversation()
      const before = f.store.get(id, OWNER.id)!
      const renamed = await f.patch(`${CONVERSATIONS}/${id}`, { title: "  季度\n 复盘\t " })
      expect(renamed.statusCode).toBe(200)
      expect(renamed.json().conversation).toMatchObject({ id, title: "季度 复盘", updatedAt: before.updatedAt })

      for (const title of ["", "   ", "\n\t", null, 42, "字".repeat(121), "标题\u0000"]) {
        const rejected = await f.patch(`${CONVERSATIONS}/${id}`, { title })
        expect(rejected.statusCode, String(title)).toBe(400)
        expect(rejected.json(), String(title)).toMatchObject({ ok: false })
      }
      expect((await f.patch(`${CONVERSATIONS}/${id}`)).statusCode).toBe(400)
      expect(f.store.get(id, OWNER.id)?.title).toBe("季度 复盘")
      // 长度按字符（码点）计：120 个扩展区汉字也是合法标题。
      const long = "𠮷".repeat(120)
      expect((await f.patch(`${CONVERSATIONS}/${id}`, { title: long })).statusCode).toBe(200)
      expect(f.store.get(id, OWNER.id)?.title).toBe(long)

      // 自动命名只作用于仍叫「新会话」的会话：手动命名过的不会被首条消息覆盖。
      await f.patch(`${CONVERSATIONS}/${id}`, { title: "季度 复盘" })
      expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-rename-001", text: "这条不该成为标题" })).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(f.store.get(id, OWNER.id)?.title).toBe("季度 复盘")

      expect((await theirs.patch(`${CONVERSATIONS}/${id}`, { title: "改别人的" })).statusCode).toBe(404)
      expect((await theirs.del(`${CONVERSATIONS}/${id}`)).statusCode).toBe(404)
      expect(f.store.get(id, OWNER.id)).toMatchObject({ title: "季度 复盘", ownerId: OWNER.id })
      expect((await f.patch(`${CONVERSATIONS}/missing-conversation`, { title: "不存在" })).statusCode).toBe(404)
      expect((await f.del(`${CONVERSATIONS}/missing-conversation`)).statusCode).toBe(404)
    } finally {
      await theirs.close()
      await f.close()
    }
  })

  it("删除：消息、提问与事件一并清掉；重复删除与删他人的会话都是 404", async () => {
    const f = await start()
    const theirs = await start({ user: OTHER, agents: [makeAgent(OWNER.id)], agent: makeAgent(OWNER.id), store: f.store })
    try {
      const id = await f.createConversation()
      expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-delete-001", text: "会留下记录的消息" })).statusCode).toBe(200)
      await f.waitForRun(id)
      const stuck = f.store.addMessage(id, "assistant", "", "running")
      f.store.addAsk(id, stuck.id, 7, { fields: [] })
      const counts = () => ["digital_employee_messages", "digital_employee_asks", "digital_employee_events"].map(table =>
        (f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id=?`).get(id) as { n: number }).n)
      const before = counts()
      expect(before.every(count => count > 0)).toBe(true)

      // 不是本人的会话：一行都不动。
      expect((await theirs.del(`${CONVERSATIONS}/${id}`)).statusCode).toBe(404)
      expect(f.store.get(id, OWNER.id)).not.toBeNull()
      expect(counts()).toEqual(before)

      const removed = await f.del(`${CONVERSATIONS}/${id}`)
      expect(removed.statusCode).toBe(200)
      expect(removed.json()).toEqual({ ok: true })
      expect(f.store.get(id, OWNER.id)).toBeNull()
      expect(counts()).toEqual([0, 0, 0])
      expect((await f.del(`${CONVERSATIONS}/${id}`)).statusCode).toBe(404)
      expect((await f.get(`${CONVERSATIONS}/${id}/messages`)).statusCode).toBe(404)
      expect(await list(f)).toEqual([])
    } finally {
      await theirs.close()
      await f.close()
    }
  })

  it("运行中删除：先中止这一轮并等它收尾，再删掉全部记录", async () => {
    const hang = hangingScript()
    const connection = new FakeConnection()
    connection.script = hang.script
    const f = await start({ connection })
    try {
      const id = await f.createConversation()
      expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-delete-002", text: "正在运行" })).statusCode).toBe(200)
      await hang.started
      expect(f.runtime.runs.has(id)).toBe(true)

      expect((await f.del(`${CONVERSATIONS}/${id}`)).statusCode).toBe(200)
      expect(f.runtime.runs.has(id)).toBe(false)
      expect(connection.closed).toBe(true)
      expect(f.runtime.leases.size).toBe(0)
      expect(f.store.get(id, OWNER.id)).toBeNull()
      expect(f.store.messages(id)).toEqual([])
      expect(f.store.events(id, 0)).toEqual([])
      // 中止后的收尾写库落在删除之前：删除返回后不再有迟到的写入。
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(f.store.events(id, 0)).toEqual([])
    } finally {
      hang.release()
      await f.close()
    }
  })
})

describe("数字员工路由：断档续聊", () => {
  const notices = (f: Awaited<ReturnType<typeof start>>, conversationId: string) =>
    f.store.events(conversationId, 0).filter(event => event.type === "status").map(event => (event.payload as { notice?: string }).notice).filter(Boolean)

  it("新开 agent 会话时带上此前的对话并提示；沿用租约时只发新消息；首条消息不带", async () => {
    const connection = new FakeConnection()
    const answers = ["第一答", "第二答", "第三答", "第四答"]
    connection.script = async () => ({ text: answers.shift()!, stopReason: "end_turn" })
    const f = await start({ connection })
    try {
      const id = await f.createConversation()
      const send = (clientMessageId: string, text: string) => f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId, text })

      // 首条消息：没有可接续的记录，只发原文。
      expect((await send("cmid-resume-001", "第一问")).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(connection.prompts).toEqual(["第一问"])
      expect(notices(f, id)).toEqual([])

      // 租约还在：沿用同一个 agent 会话，只发新消息，不提示。
      expect((await send("cmid-resume-002", "第二问")).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(connection.prompts[1]).toBe("第二问")
      expect(notices(f, id)).toEqual([])

      // 租约丢了（空闲回收、服务重启或助手配置变化）：新开的会话带着此前两轮对话，并在聊天里如实标注。
      f.runtime.leases.clear()
      expect((await send("cmid-resume-003", "第三问")).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(connection.prompts[2]).toBe([
        "以下是你在本次会话中更早的对话记录，仅用于接续上下文。不要复述或总结这段记录，直接回应「记录结束」之后用户的最新消息。",
        "【此前对话记录】",
        "用户：第一问",
        "助手：第一答",
        "用户：第二问",
        "助手：第二答",
        "【记录结束】",
        "",
        "第三问",
      ].join("\n"))
      expect(notices(f, id)).toEqual(["已为助手接续此前 2 轮对话的上下文"])
      // 本条用户消息只作为「最新消息」出现一次，不会在记录里重复。
      expect(connection.prompts[2]!.split("第三问")).toHaveLength(2)
      expect(f.store.messages(id).map(message => [message.role, message.status])).toEqual([
        ["user", "complete"], ["assistant", "complete"], ["user", "complete"], ["assistant", "complete"], ["user", "complete"], ["assistant", "complete"],
      ])

      // 新开的会话结束后重新建立租约：下一轮又只发新消息。
      expect((await send("cmid-resume-004", "第四问")).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(connection.prompts[3]).toBe("第四问")
      expect(notices(f, id)).toHaveLength(1)
    } finally { await f.close() }
  })

  it("空闲超过配置的时长后回收租约；下一次发送新开连接并接续上下文", async () => {
    const first = new FakeConnection()
    first.script = async () => ({ text: "旧会话的回答", stopReason: "end_turn" })
    const second = new FakeConnection()
    second.script = async () => ({ text: "新会话的回答", stopReason: "end_turn" })
    const f = await start({ connections: [first, second], runtimeOptions: { leaseIdleMs: 40 } })
    try {
      const id = await f.createConversation()
      expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-lease-001", text: "先聊一句" })).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(f.runtime.leases.size).toBe(1)
      // 巡检间隔不短于 1 秒：留出一次巡检的时间。
      for (let round = 0; round < 100 && f.runtime.leases.size > 0; round += 1) await new Promise(resolve => setTimeout(resolve, 50))
      expect(f.runtime.leases.size).toBe(0)
      expect(first.closed).toBe(true)

      expect((await f.post(`${CONVERSATIONS}/${id}/messages`, { clientMessageId: "cmid-lease-002", text: "隔了很久再聊" })).statusCode).toBe(200)
      await f.waitForRun(id)
      expect(second.prompts[0]).toContain("用户：先聊一句\n助手：旧会话的回答\n【记录结束】\n\n隔了很久再聊")
      expect(f.store.messages(id).at(-1)).toMatchObject({ content: "新会话的回答", status: "complete" })
    } finally { await f.close() }
  })

  it("接续记录只含有正文的完整消息；单条截断、总量封顶、条数封顶，轮数按用户消息计", () => {
    const message = (id: string, role: EmployeeMessage["role"], content: string, status: EmployeeMessage["status"] = "complete"): EmployeeMessage =>
      ({ id, conversationId: "c", role, content, status, createdAt: Number(id) })
    // 入参由新到旧。失败与中断的回复正文是写给用户的提示语，不能当作助手说过的话。
    const prefix = continuationPrefix([
      message("9", "assistant", "  最新的回答  "),
      message("8", "user", " \n "),
      message("7", "assistant", "助手未返回完整回复，请重新发送消息", "failed"),
      message("6", "user", "被停止前的那一问"),
      message("5", "assistant", "本轮已停止", "interrupted"),
      message("4", "system", "系统提示"),
      message("3", "user", "最早的问题"),
    ])!
    expect(prefix.turns).toBe(2)
    expect(prefix.prompt).toContain("【此前对话记录】\n用户：最早的问题\n用户：被停止前的那一问\n助手：最新的回答\n【记录结束】\n")
    for (const leak of ["请重新发送消息", "本轮已停止", "系统提示"]) expect(prefix.prompt).not.toContain(leak)
    expect(continuationPrefix([message("1", "assistant", "本轮已停止", "interrupted"), message("0", "user", "  ")])).toBeNull()
    expect(continuationPrefix([])).toBeNull()

    // 单条超过 4000 字截断；合计不超过 16000 字；最新的一条总是带上。
    const single = continuationPrefix([message("1", "assistant", "长".repeat(5_000))])!
    expect(single.prompt).toContain("助手：" + "长".repeat(4_000) + "…")
    expect(single.prompt).not.toContain("长".repeat(4_001))
    const many = Array.from({ length: 12 }, (_, index) => message(String(index), index % 2 ? "assistant" : "user", "长".repeat(3_000)))
    const capped = continuationPrefix(many)!
    expect(capped.prompt.match(/长{3000}/g)).toHaveLength(5)
    expect(capped.prompt.length).toBeLessThan(16_000 + 200)

    // 条数不超过 20：由新到旧的第 21 条不在记录里，轮数只数用户消息。
    const lots = Array.from({ length: 30 }, (_, index) => message(String(index), index % 2 ? "assistant" : "user", `消息${String(index).padStart(2, "0")}`))
    const limited = continuationPrefix(lots)!
    expect(limited.turns).toBe(10)
    expect(limited.prompt).toContain("助手：消息19")
    expect(limited.prompt).not.toContain("消息2")
  })
})

describe("个人会话归档、模型与工作空间", () => {
  it("已归档空会话不会被新建操作复用，恢复后可再次发送", async () => {
    const f = await start()
    try {
      const id = await f.createConversation()
      const url = CONVERSATIONS + "/" + id
      expect((await f.patch(url, { archived: true })).json().conversation.archived).toBe(true)
      expect(await f.createConversation()).not.toBe(id)
      const payload = { text: "你好", clientMessageId: "archive-check" }
      expect((await f.post(url + "/messages", payload)).statusCode).toBe(409)
      await f.patch(url, { archived: false })
      expect((await f.post(url + "/messages", payload)).statusCode).toBe(200)
      await f.waitForRun(id)
    } finally { await f.close() }
  })

  it("分页按会话和写入顺序双向读取，同刻并发追加不丢不重，导出仍完整", async () => {
    const f = await start({ store: new DigitalEmployeeStore(null, () => 1234) })
    try {
      const id = await f.createConversation()
      const other = f.store.create(OWNER.id, f.agent.id).id
      const add = (n: number) => {
        const turn = f.store.startTurn(id, "问题" + n, "page-" + n)
        if (turn.kind !== "started") throw Error()
        f.store.finishRun(id, turn.replyMessage.id, "回复" + n, "complete")
      }
      for (let i = 1; i <= 51; i++) add(i)
      const url = CONVERSATIONS + "/" + id
      const page = url + "/messages?limit=100"
      const latest = (await f.get(page)).json()
      expect(latest.messages).toHaveLength(100)
      expect(latest.hasOlder).toBe(true)
      expect(latest.messages[0].text).toBe("问题2")
      add(52)
      const older = (await f.get(page + "&before=" + latest.messages[0].id)).json()
      expect(older.messages.map((m: { text: string }) => m.text)).toEqual(["问题1", "回复1"])
      expect(older.hasOlder).toBe(false)
      const newer = (await f.get(page + "&after=" + latest.messages.at(-1).id)).json()
      expect(newer.messages.map((m: { text: string }) => m.text)).toEqual(["问题52", "回复52"])
      expect(newer.hasNewer).toBe(false)
      expect((await f.get(CONVERSATIONS + "/" + other + "/messages?limit=100&before=" + latest.messages[0].id)).statusCode).toBe(404)
      for (const query of ["limit=0", "limit=101", "limit=abc", "before=x&after=y", "before="])
        expect((await f.get(url + "/messages?" + query)).statusCode).toBe(400)
      expect((await f.get(url + "/export")).json().messages).toHaveLength(104)
    } finally { await f.close() }
  })

  it("菜单停留超过缓存时间后一次点选就重新探测，仅保存仍可用的档位", async () => {
    const create = (current: string) => Object.assign(new FakeConnection(), {
      thought: { id: "effort", current, values: [current, "low"] },
    })
    const f = await start({ connections: [create("high"), create("high"), create("medium")] })
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    try {
      const id = await f.createConversation()
      const url = CONVERSATIONS + "/" + id
      await f.get(AGENTS + "/" + f.agent.id + "/models")
      clock.mockReturnValue(now + 61_000)
      expect((await f.patch(url, { thought: "low" })).statusCode).toBe(200)
      clock.mockReturnValue(now + 122_000)
      expect((await f.patch(url, { thought: "high" })).statusCode).toBe(400)
      expect(f.store.get(id, OWNER.id)?.thought).toBe("low")
    } finally { clock.mockRestore(); await f.close() }
  })

  it("探测期间其他窗口已切换模型时不保存原模型的档位", async () => {
    const connection = Object.assign(new FakeConnection(), { thought: { id: "effort", current: "low", values: ["low"] } })
    const f = await start({ connection })
    try {
      const id = await f.createConversation()
      connection.initialize = async () => { f.store.preference(id, OWNER.id, "model", "demo/fast") }
      expect((await f.patch(CONVERSATIONS + "/" + id, { thought: "low" })).statusCode).toBe(409)
      expect(f.store.get(id, OWNER.id)?.thought).toBeUndefined()
    } finally { await f.close() }
  })

  it("二级菜单只预览，确认后一次保存目标模型和档位，校验失败不改变原会话", async () => {
    const create = (current: string) => Object.assign(new FakeConnection(), {
      thought: { id: "effort", current, values: [current] }, initialModel: "demo/test",
    })
    const f = await start({ connections: [create("high"), create("light")] })
    try {
      const id = await f.createConversation()
      const url = CONVERSATIONS + "/" + id
      const models = AGENTS + "/" + f.agent.id + "/models"
      await f.get(models)
      expect((await f.patch(url, { thought: "high" })).statusCode).toBe(200)
      const usage = { used: 39, size: 1000 }
      f.store.usage(id, usage)
      const before = f.store.get(id, OWNER.id)
      const model = "demo/fast"
      expect((await f.get(models + "?model=demo%2Ffast")).json().thought.values).toEqual(["light"])
      expect(f.store.get(id, OWNER.id)).toEqual(before)
      for (const patch of [{ model, thought: "high" }, { model, thought: "" }, { model: 3, thought: "light" }]) {
        expect((await f.patch(url, patch)).statusCode).toBe(400)
        expect(f.store.get(id, OWNER.id)).toEqual(before)
      }
      const patch = { model, thought: "light" }
      expect((await f.patch(url, patch)).json().conversation).toMatchObject(patch)
      expect(f.store.get(id, OWNER.id)?.usage).toBeUndefined()
      f.store.usage(id, usage)
      expect((await f.patch(url, patch)).json().conversation).toMatchObject({ ...patch, usage })
      expect((await f.patch(url, { model: "", thought: "high" })).json().conversation.thought).toBe("high")
      expect(f.store.get(id, OWNER.id)?.model).toBeUndefined()
    } finally { await f.close() }
  })

  it("目标模型没有档位时可确认仅使用模型，清除上个模型的档位", async () => {
    const f = await start({ connections: [new FakeConnection()] })
    try {
      const id = await f.createConversation()
      f.store.preference(id, OWNER.id, "thought", "high")
      const result = await f.patch(CONVERSATIONS + "/" + id, { model: "demo/fast", thought: "" })
      expect(result.statusCode).toBe(200)
      expect(f.store.get(id, OWNER.id)?.model).toBe("demo/fast")
      expect(f.store.get(id, OWNER.id)?.thought).toBeUndefined()
    } finally { await f.close() }
  })

  it("不同模型单独探测和校验档位，没有上报时不能借用默认模型的档位", async () => {
    const base = { id: "effort", current: "high", values: ["low", "high"] }
    const fast = { id: "effort", current: "light", values: ["light"] }
    const profile = { preset: "codex", model: "demo/fast" } as never
    const create = (thought?: typeof base) => Object.assign(new FakeConnection(), { initialModel: "demo/test", initialThought: base, thought })
    const f = await start({ agent: makeAgent(OWNER.id, { profile }), connections: [create(fast), create(base), create()] })
    try {
      const url = CONVERSATIONS + "/" + await f.createConversation()
      const models = AGENTS + "/" + f.agent.id + "/models"
      expect((await f.get(models)).json().thought).toEqual(fast)
      expect((await f.get(models + "?model=demo%2Ftest")).json().thought).toEqual(base)
      expect((await f.get(models)).json().thought).toEqual(fast)
      expect((await f.patch(url, { thought: "high" })).statusCode).toBe(400)
      expect((await f.patch(url, { thought: "light" })).statusCode).toBe(200)
      expect((await f.patch(url, { model: "demo/test" })).statusCode).toBe(200)
      expect((await f.patch(url, { thought: "light" })).statusCode).toBe(400)
      expect((await f.patch(url, { thought: "high" })).statusCode).toBe(200)
      expect((await f.get(models + "?model=bad%0A")).statusCode).toBe(400)
      expect((await f.get(models + "?model=demo%2Fother")).json()).not.toHaveProperty("thought")
    } finally { await f.close() }
  })

  it("本人预取模型时一并返回 DeepSeek 报告的技能，缓存命中保留技能", async () => {
    const agent = makeAgent(OWNER.id, { profile: { preset: "deepseek" } as never })
    const connection = Object.assign(new FakeConnection(), { skillNames: ["dsh-doc"], initialModel: "demo/fast" })
    const f = await start({ agent, connection })
    try {
      const url = AGENTS + "/" + agent.id + "/models"
      for (let i = 0; i < 2; i++)
        expect((await f.get(url)).json()).toEqual({ ids: connection.models, defaultModel: "demo/fast", skills: ["dsh-doc"] })
    } finally { await f.close() }
  })

  it("不公开列表外的启动值，也不把第一项当作默认模型", async () => {
    const connection = Object.assign(new FakeConnection(), { initialModel: "unlisted" })
    const f = await start({ connection })
    try {
      const result = (await f.get(AGENTS + "/" + f.agent.id + "/models")).json()
      expect(result.ids).toEqual(connection.models)
      expect(result).not.toHaveProperty("defaultModel")
    } finally { await f.close() }
  })

  it("并发打开与短期重开模型菜单只探测一次，失败可重试", async () => {
    const first = new FakeConnection()
    first.initialize = async () => { throw Error("failed") }
    const second = new FakeConnection()
    const extra = new FakeConnection()
    const f = await start({ connections: [first, second, extra] })
    try {
      const url = AGENTS + "/" + f.agent.id + "/models"
      expect((await f.get(url)).statusCode).toBe(409)
      await Promise.all([f.get(url), f.get(url)])
      expect((await f.get(url)).json().ids).toEqual(second.models)
      expect(second.closed).toBe(true)
      expect(extra.closed).toBe(false)
    } finally { await f.close() }
  })

  it("Mac 三个模型列表同时冷启动，等待不启动额外进程，正式任务结束后分别恢复", async () => {
    const agents = ["codex", "zcode", "deepseek"].map(preset =>
      makeAgent(OWNER.id, { id: preset, fingerprint: "fp-" + preset, profile: { preset } as never }))
    for (const a of agents) a.host = { ...a.host, os: "macos" }
    const first = new FakeConnection(), formal = new FakeConnection(), z = new FakeConnection(), d = new FakeConnection()
    const f = await start({ agents, connections: [first, formal, z, d] })
    const url = (id: string) => AGENTS + "/" + id + "/models?recover=1"
    const exit = first.close.bind(first)
    first.close = vi.fn()
    let finish!: () => void
    const hold = new Promise<void>(resolve => { finish = resolve })
    formal.script = async () => { await hold; return { text: "done", stopReason: "end_turn" } }
    z.models.splice(0, 2, "z/only")
    d.models.splice(0, 2, "d/only")
    z.initialize = vi.fn(async () => {})
    try {
      expect((await f.get(url("codex"))).statusCode).toBe(200)
      for (const id of ["zcode", "deepseek"]) {
        const res = await f.get(url(id))
        expect(res.statusCode).toBe(202)
        expect(res.json()).toEqual({ pending: true, revision: "fp-" + id })
      }
      const c = await f.createConversation("codex")
      const send = await f.post(CONVERSATIONS + "/" + c + "/messages", { text: "执行", clientMessageId: "work-001" })
      expect(send.statusCode).toBe(200)
      await vi.waitFor(() => expect(formal.prompts).toHaveLength(1))
      exit()
      expect((await f.get(url("deepseek"))).statusCode).toBe(202)
      expect(z.initialize).not.toHaveBeenCalled()
      finish()
      await f.waitForRun(c)
      const views = await Promise.all([1, 2].map(() => f.get(url("zcode") + "&revision=fp-zcode")))
      for (const v of views) expect(v.json().ids).toEqual(["z/only"])
      expect(z.initialize).toHaveBeenCalledOnce()
      expect((await f.get(url("deepseek") + "&revision=fp-deepseek")).json().ids).toEqual(["d/only"])
      expect(formal.prompts).toHaveLength(1)
      expect(f.connection.closed).toBe(false)
    } finally { finish(); exit(); await f.close() }
  })

  it("暂忙只回显同一配置上次核实的名称，过期清单不能切换模型，认证失败或配置变化不补试", async () => {
    const first = Object.assign(new FakeConnection(), { thought: { values: ["high"], current: "high" }, compact: true })
    const busy = () => Object.assign(new FakeConnection(), {
      async initialize() { throw new AcpError(ACP_ERROR.HOST_BUSY) },
    })
    const denied = new FakeConnection()
    denied.initialize = async () => { throw new AcpError(ACP_ERROR.AUTH_REQUIRED) }
    const agent = makeAgent(OWNER.id, { profile: { preset: "zcode" } as never })
    const f = await start({ agent, connections: [first, busy(), busy(), busy(), denied] })
    const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now)
    const url = AGENTS + "/" + agent.id + "/models?recover=1"
    try {
      const c = await f.createConversation()
      expect((await f.get(url)).json().thought.current).toBe("high")
      clock.mockReturnValue(now + 61_000)
      const deferred = await f.get(url)
      expect(deferred.statusCode).toBe(202)
      expect(deferred.json()).toEqual({ pending: true, revision: agent.fingerprint, previousIds: first.models })
      expect((await f.patch(CONVERSATIONS + "/" + c, { model: first.models[0] })).statusCode).toBe(400)
      expect((await f.get(url + "&model=demo%2Ffast")).json()).not.toHaveProperty("previousIds")
      clock.mockReturnValue(now + 601_000)
      expect((await f.get(url)).json()).not.toHaveProperty("previousIds")
      const failure = await f.get(url)
      expect(failure.statusCode).toBe(409)
      expect(failure.json()).not.toHaveProperty("pending")
      f.agents.set(agent.id, { ...agent, fingerprint: "changed" })
      expect((await f.get(url + "&revision=" + agent.fingerprint)).statusCode).toBe(409)
      f.agents.delete(agent.id)
      expect((await f.get(url)).statusCode).toBe(404)
      expect(f.connection.closed).toBe(false)
    } finally { clock.mockRestore(); await f.close() }
  })

  it("前一份模型列表已返回但进程尚未退出时，不抢占名额", async () => {
    const first = new FakeConnection(), busy = new FakeConnection(), retry = new FakeConnection()
    const exited = first.close.bind(first)
    first.close = vi.fn()
    busy.initialize = async () => { throw new AcpError(ACP_ERROR.HOST_BUSY) }
    retry.initialize = vi.fn(async () => {})
    const f = await start({ connections: [first, busy, retry] })
    const url = AGENTS + "/" + f.agent.id + "/models"
    try {
      expect((await f.get(url)).statusCode).toBe(200)
      expect(first.close).toHaveBeenCalledOnce()
      const second = f.get(url + "?model=demo%2Ffast").then(r => r.statusCode)
      await vi.waitFor(() => expect(busy.closed).toBe(true))
      expect(retry.initialize).not.toHaveBeenCalled()
      exited()
      expect(await second).toBe(200)
      expect(retry.initialize).toHaveBeenCalledOnce()
    } finally { exited(); await f.close() }
  })

  it.each(["同一台 Mac", "另一台 Mac", "等待时撤销助手"] as const)(
    "单次模型补试给正式任务让位（%s）", async scenario => {
      const a = makeAgent(OWNER.id)
      a.host = { ...a.host, os: "macos" }
      const b = makeAgent(OWNER.id, { id: "second", fingerprint: "second-fp", host: a.host })
      const task = makeAgent(OWNER.id, { id: "task", fingerprint: "task-fp",
        host: scenario === "另一台 Mac" ? { ...a.host, id: "other" } : a.host })
      const first = new FakeConnection(), busy = new FakeConnection(), formal = new FakeConnection(), retry = new FakeConnection()
      const f = await start({ agents: [a, b, task], connections: [first, busy, formal, retry] })
      let releaseProbe!: () => void, releaseTask!: () => void
      const probeDone = new Promise<void>(resolve => { releaseProbe = resolve })
      const taskDone = new Promise<void>(resolve => { releaseTask = resolve })
      first.initialize = vi.fn(() => probeDone)
      busy.initialize = async () => { throw new AcpError(ACP_ERROR.HOST_BUSY) }
      formal.script = async () => { await taskDone; return { text: "完成", stopReason: "end_turn" } }
      retry.initialize = vi.fn(async () => {})
      try {
        const id = await f.createConversation(task.id)
        const previous = f.get(AGENTS + "/" + a.id + "/models").then(r => r.statusCode)
        await vi.waitFor(() => expect(first.initialize).toHaveBeenCalledOnce())
        const next = f.get(AGENTS + "/" + b.id + "/models").then(r => r.statusCode)
        await vi.waitFor(() => expect(busy.closed).toBe(true))
        await f.post(CONVERSATIONS + "/" + id + "/messages", { text: "只执行一次", clientMessageId: "probe-priority" })
        await vi.waitFor(() => expect(formal.prompts).toHaveLength(1))
        releaseProbe()
        expect(await previous).toBe(200)
        if (scenario === "另一台 Mac") {
          await vi.waitFor(() => expect(retry.initialize).toHaveBeenCalledOnce())
        } else {
          await new Promise<void>(resolve => setImmediate(resolve))
          expect(retry.initialize).not.toHaveBeenCalled()
        }
        if (scenario === "等待时撤销助手") f.agents.delete(b.id)
        releaseTask()
        await f.waitForRun(id)
        expect(await next).toBe(scenario === "等待时撤销助手" ? 404 : 200)
        expect(retry.initialize).toHaveBeenCalledTimes(scenario === "等待时撤销助手" ? 0 : 1)
        expect(formal.prompts).toHaveLength(1)
      } finally { releaseProbe(); releaseTask(); await f.close() }
    },
  )

  it.each(["正常", "仍忙", "登记已变", "其他电脑", "认证失败", "前次失败"] as const)(
    "同机模型探测争用时只在前一个探测释放后补试一次，独立校验和缓存（%s）", async scenario => {
      const first = new FakeConnection(), busy = new FakeConnection(), retry = new FakeConnection()
      const a = makeAgent(OWNER.id)
      const b = makeAgent(OWNER.id, { id: "second", fingerprint: "second-fp",
        host: scenario === "其他电脑" ? { ...a.host, id: "other" } : a.host })
      const f = await start({ agents: [a, b], connections: [first, busy, retry] })
      const url = (id: string) => AGENTS + "/" + id + "/models"
      let release!: () => void
      const hold = new Promise<void>(resolve => { release = resolve })
      first.initialize = vi.fn(async () => {
        await hold
        if (scenario === "前次失败") throw new AcpError(ACP_ERROR.HOST_BUSY)
      })
      busy.initialize = async () => {
        throw new AcpError(scenario === "认证失败" ? ACP_ERROR.AUTH_REQUIRED : ACP_ERROR.HOST_BUSY)
      }
      retry.models.splice(0, retry.models.length, "second/only")
      retry.initialize = vi.fn(async () => {
        if (scenario === "仍忙") throw new AcpError(ACP_ERROR.HOST_BUSY)
      })
      try {
        const previous = f.get(url(a.id)).then(res => res.statusCode)
        await vi.waitFor(() => expect(first.initialize).toHaveBeenCalledOnce())
        const next = f.get(url(b.id)).then(res => res)
        await vi.waitFor(() => expect(busy.closed).toBe(true))
        expect(retry.initialize).not.toHaveBeenCalled()
        if (scenario === "登记已变") f.agents.delete(b.id)
        release()
        expect(await previous).toBe(scenario === "前次失败" ? 409 : 200)
        const response = await next
        expect(response.statusCode).toBe(scenario === "正常" ? 200 : scenario === "登记已变" ? 404 : 409)
        expect(retry.initialize).toHaveBeenCalledTimes(scenario === "正常" || scenario === "仍忙" ? 1 : 0)
        if (scenario === "正常") {
          expect(response.json().ids).toEqual(["second/only"])
          expect((await f.get(url(b.id))).json().ids).toEqual(["second/only"])
          expect((await f.get(url(a.id))).json().ids).toEqual(first.models)
        }
        expect(f.connection.closed).toBe(false)
      } finally { release(); await f.close() }
    },
  )

  it("重选当前模型或思考深度保留连接、深度和用量，切换到另一模型才清空", async () => {
    const connection = Object.assign(new FakeConnection(), {
      initialModel: "demo/test",
      initialThought: { id: "effort", current: "high", values: ["off", "low", "high"] },
      thought: { id: "effort", current: "high", values: ["off", "low", "high"] },
    })
    const f = await start({ connection })
    try {
      const id = await f.createConversation()
      const url = CONVERSATIONS + "/" + id
      await f.post(url + "/messages", { text: "测试", clientMessageId: "keep-model" })
      await f.waitForRun(id)
      await f.get(AGENTS + "/" + f.agent.id + "/models")
      const usage = { used: 27, size: 1000 }
      for (const model of ["", "demo/fast"]) {
        if (model) {
          expect((await f.patch(url, { model })).statusCode).toBe(200)
          await f.get(AGENTS + "/" + f.agent.id + "/models?model=" + encodeURIComponent(model))
        }
        expect((await f.patch(url, { thought: "low" })).statusCode).toBe(200)
        f.store.usage(id, usage)
        for (const patch of [{ model }, { thought: "low" }]) {
          const res = await f.patch(url, patch)
          expect(res.json().conversation).toMatchObject({ thought: "low", usage })
          expect(f.store.get(id, OWNER.id)).toMatchObject({ thought: "low", usage })
          if (!model) expect(connection.closed).toBe(false)
        }
      }
      expect((await f.patch(url, { model: "" })).statusCode).toBe(200)
      expect(f.store.get(id, OWNER.id)?.thought).toBeUndefined()
      expect(f.store.get(id, OWNER.id)?.usage).toBeUndefined()
    } finally { await f.close() }
  })

  it("只允许选择助手公布的模型，切换后关掉旧连接，另一个会话保持默认", async () => {
    const f = await start()
    try {
      const id = await f.createConversation()
      const url = CONVERSATIONS + "/" + id
      await f.post(url + "/messages", { text: "测试", clientMessageId: "model-check" })
      await f.waitForRun(id)
      expect((await f.get(AGENTS + "/" + f.agent.id + "/models")).json().ids).toContain("demo/fast")
      expect((await f.patch(url, { model: "fake" })).statusCode).toBe(400)
      expect((await f.patch(url, { model: "demo/fast" })).statusCode).toBe(200)
      expect(f.store.get(id, OWNER.id)?.model).toBe("demo/fast")
      expect(f.connection.closed).toBe(true)
      expect(f.store.get(await f.createConversation(), OWNER.id)?.model).toBeUndefined()
    } finally { await f.close() }
  })

  it("共享使用权不授予读取目录、写文件或切换模型的权限", async () => {
    const f = await start({ agent: makeAgent(OTHER.id, { profile: { shared: true } as never }) })
    try {
      const url = AGENTS + "/" + f.agent.id
      expect((await f.get(url + "/files")).statusCode).toBe(404)
      expect((await f.post(url + "/files", { name: "a.png", data: "YWJj" })).statusCode).toBe(404)
      expect((await f.get(url + "/models")).statusCode).toBe(404)
      expect((await f.patch(CONVERSATIONS + "/" + await f.createConversation(), { model: "demo/test" })).statusCode).toBe(400)
    } finally { await f.close() }
  })
})

describe("超级助理委派", () => {
  it("只选取在线、启用且本人可用的助手，独立运行，撤销共享后旧名册不能再派发", async () => {
    const shared = makeAgent(22, { name: "共享", profile: { shared: true, preset: "demo" } as never })
    const f = await start({ agents: [makeAgent(OWNER.id), shared, makeAgent(33), makeAgent(OWNER.id, { id: "disabled", offline: true }),
      makeAgent(OWNER.id, { id: "offline", host: { id: "unavailable" } as never })],
      runtimeOptions: { presence: () => ({ "host-11": { state: "online" }, "host-22": { state: "online" }, "host-33": { state: "online" } }) } })
    try {
      const targets = f.runtime.delegates!(OWNER.id, OWNER.username)
      expect(targets.map(t => [t.name, t.shared])).toEqual([["测试助手", false], ["共享", true]])
      const run = () => targets[1]!.execute("只发这句", new AbortController().signal, () => {})
      expect(await run()).toBe("默认回答")
      expect(f.connection.closed).toBe(true)
      expect(f.store.list(OWNER.id)).toEqual([])
      expect(f.runtime.leases.size + f.runtime.runs.size).toBe(0)
      shared.profile.shared = false
      await expect(run()).rejects.toThrow()
      expect(f.connection.prompts).toEqual(["只发这句"])
    } finally { await f.close() }
  })
  it("握手期间撤权不发送消息，表单请求不自动代答", async () => {
    const f = await start()
    try {
      const target = f.runtime.delegates!(OWNER.id, OWNER.username)[0]!
      f.connection.initialize = async () => { f.agent.offline = true }
      await expect(target.execute("任务", new AbortController().signal, () => {})).rejects.toThrow()
      expect(f.connection.prompts).toEqual([])
    } finally { await f.close() }
    const second = await start()
    try {
      second.connection.script = async ({ ask }) => { ask({ id: 1, message: "确认", fields: [] }); return { text: "不应返回", stopReason: "end_turn" } }
      await expect(second.runtime.delegates!(OWNER.id, OWNER.username)[0]!.execute("任务", new AbortController().signal, () => {})).rejects.toThrow()
      expect(second.connection.answers).toEqual([])
      expect(second.runtime.runs.size).toBe(0)
    } finally { await second.close() }
  })
})

describe("OpenBot 个人目录和会话", () => {
  const endpoint = "/api/admin/acp/openbot"
  const connectionId = "a4d6c7c6-bad8-44fc-b85b-fdd09ff7da37"
  const connect = { op: "connect", hostId: "host1", key: "", port: 3001, organization: "default" }

  it("按归属、版本和配对代次隔离，远端断线保留启用，删除后保留历史且禁止发送", async () => {
    let generation = 1
    let bots = [{ name: "初始", id: "demo" }]
    let fail = false
    const daemon = { generation: () => generation, openbot: vi.fn(async () => fail ? { error: "内部信息" } : { connectionId, bots }) }
    const baseDir = mkdtempSync(path.join(tmpdir(), "ob-test-"))
    dirs.push(baseDir)
    const f = await start({ acpDaemon: daemon, baseDir })
    const other = await start({ user: OTHER, acpDaemon: daemon, baseDir })
    try {
      const directory = async () => (await f.get(endpoint)).json()
      const revision = (await directory()).revision
      expect((await other.post(endpoint, { ...connect, revision })).statusCode).toBe(404)
      expect(daemon.openbot).not.toHaveBeenCalled()
      const created = await f.post(endpoint, { ...connect, revision })
      expect(created.statusCode).toBe(200)
      expect(created.body).not.toContain(connectionId)
      const id = created.json().bots[0].id
      const toggle = { op: "toggle", hostId: "host1", id, value: true }
      expect((await f.post(endpoint, { ...toggle, revision })).statusCode).toBe(409)
      expect((await f.post(CONVERSATIONS, { agentId: id })).statusCode).toBe(409)
      const mutate = async (params: object) => f.post(endpoint, { hostId: "host1", revision: (await directory()).revision, ...params })
      await mutate(toggle)
      const cid = await f.createConversation(id)
      expect((await f.get(AGENTS + "/" + id + "/models")).statusCode).toBe(404)
      fail = true
      const failed = await mutate({ op: "sync" })
      expect(failed.statusCode).toBe(502)
      expect(failed.body).not.toContain("内部信息")
      expect((await directory()).bots[0].enabled).toBe(true)
      fail = false
      bots[0]!.name = "新名称"
      expect((await mutate({ op: "sync" })).json().bots[0]).toMatchObject({ id, name: "新名称", enabled: true })
      bots = []
      expect((await mutate({ op: "sync" })).json().bots[0]).toMatchObject({ id, missing: true, enabled: false })
      expect((await f.get(CONVERSATIONS + "/" + cid + "/messages")).statusCode).toBe(200)
      expect((await f.post(CONVERSATIONS + "/" + cid + "/messages", { clientMessageId: "client-001", text: "失败" })).statusCode).toBe(409)
      generation++
      expect((await directory()).bots).toEqual([])
    } finally { await f.close(); await other.close() }
  })

  it("同一个 Bot 正忙时可在发送前取消等待中的另一会话，不会中断前一会话", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "ob-test-"))
    dirs.push(baseDir)
    const sent: string[] = []
    let created = 0
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const f = await start({ baseDir, acpDaemon: {
      generation: () => 1,
      openbot: async (_, params) => {
        if (params.op === "connect") return { connectionId, bots: [{ id: "bot", name: "助手" }] }
        if (params.op === "create") { created++; return { conversationId: "remote-" + params.requestId } }
        if (params.op === "send") { sent.push(params.conversationId); return {} }
        if (params.op === "poll") { await gate; return { done: true, text: params.conversationId } }
        throw Error()
      },
    } })
    try {
      const data = (await f.post(endpoint, { ...connect, revision: (await f.get(endpoint)).json().revision })).json()
      const id = data.bots[0].id
      await f.post(endpoint, { op: "toggle", hostId: "host1", revision: data.revision, id, value: true })
      const a = await f.createConversation(id, "甲")
      const b = await f.createConversation(id, "乙")
      const send = (cid: string, n: number) => f.post(CONVERSATIONS + "/" + cid + "/messages", { clientMessageId: "client-test-" + n, text: "测试" })
      await send(a, 1)
      await send(b, 2)
      expect((await f.get(CONVERSATIONS + "/" + b + "/messages")).json().notice).toContain("排队")
      expect((await f.post(CONVERSATIONS + "/" + b + "/cancel")).statusCode).toBe(200)
      expect(created).toBe(1)
      expect(sent).toEqual(["remote-" + a])
      finish()
      await f.waitForRun(a)
      expect(f.store.messages(a).at(-1)?.status).toBe("complete")
      expect(f.store.messages(b).at(-1)?.status).toBe("interrupted")
      const delegate = f.runtime.delegates!(OWNER.id, OWNER.username).find(d => d.kind === "OpenBot")!
      const reply = await delegate.execute("独立任务", new AbortController().signal, () => {})
      expect(reply).toBe(sent[1])
      expect(reply).not.toBe(sent[0])
      expect(f.store.list(OWNER.id)).toHaveLength(2)
      expect(f.store.db.prepare("SELECT * FROM openbot_sessions").all()).toHaveLength(1)
    } finally { finish(); await f.close() }
  })

  it("两个会话独立执行，再次发言只复用自己的远端会话，重复发送不重跑", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "ob-test-"))
    dirs.push(baseDir)
    const sent: string[] = []
    let created = 0
    const f = await start({ baseDir, acpDaemon: {
      generation: () => 1,
      openbot: async (_, params) => {
        if (params.op === "connect") return { connectionId, bots: [{ id: "bot", name: "助手" }] }
        if (params.op === "create") { created++; return { conversationId: "remote-" + params.requestId } }
        if (params.op === "send") { sent.push(params.conversationId); return {} }
        if (params.op === "poll") return { done: true, text: params.conversationId }
        throw Error()
      },
    } })
    try {
      const data = (await f.post(endpoint, { ...connect, revision: (await f.get(endpoint)).json().revision })).json()
      const id = data.bots[0].id
      await f.post(endpoint, { op: "toggle", hostId: "host1", revision: data.revision, id, value: true })
      const a = await f.createConversation(id, "甲")
      const b = await f.createConversation(id, "乙")
      const send = (cid: string, n: number) => f.post(CONVERSATIONS + "/" + cid + "/messages", { clientMessageId: "client-test-" + n, text: "测试" })
      await Promise.all([send(a, 1), send(b, 2)])
      await Promise.all([f.waitForRun(a), f.waitForRun(b)])
      await send(a, 3)
      await f.waitForRun(a)
      await send(a, 3)
      expect(created).toBe(2)
      expect(sent.sort()).toEqual(["remote-" + a, "remote-" + a, "remote-" + b].sort())
      expect(f.store.messages(b).at(-1)?.content).toBe("remote-" + b)
    } finally { await f.close() }
  })
})

it("受控任务停止必须等原代次终态，平台重启只补发停止，停止期间插队不提前执行", async () => {
  const dir = mkdtempSync(path.join(tmpdir(),"employee-activity-"))
  dirs.push(dir)
  const id = "demo", hostId = "host", ownerId = OWNER.id
  const agent = makeAgent(ownerId,{id,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os:"linux"},
    profile:{id,name:id,hostId,ownerId,preset:"codex",cwd:"/tmp"}})
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  const sent:Command[] = []
  const hub = {
    onTurn: undefined as ((node:string,state:import("../src/agent/acp/turn-protocol.js").TurnState)=>void)|undefined,
    nodeStatus:()=>({online:true,hello:{turns:true,ownerTurns:true,employeeTurns:true,employeeChecks:true,activityTurns:true,commandMonitoring:true,turnControl:true}}),
    sendTurn:(_:string,cmd:Command)=>{ sent.push(cmd); return true },
  }
  const daemon = {hub,generation:()=>1,nodes:{byHost:()=>({nodeId:hostId,generation:1,ownerId})}}
  const boot = ()=>start({agent,acpDaemon:daemon as never,store:new DigitalEmployeeStore(path.join(dir,"db"))})
  let now = Date.now()
  vi.spyOn(Date,"now").mockImplementation(()=>now)
  let server = await boot()
  try {
    const cid = await server.createConversation(id)
    await server.post(CONVERSATIONS+"/"+cid+"/messages",{clientMessageId:"long-turn",text:"hello"})
    const url = CONVERSATIONS+"/"+cid
    const first = sent[0]!
    expect(first).toMatchObject({t:"turn.start",generation:1,grantAt:now})
    const state = { t:"turn.state", id:first.id, scope:first.scope, text:"", generation:1 } as const
    hub.onTurn!(hostId,{...state,status:"running",seq:2})
    await server.post(url+"/messages",{clientMessageId:"insert-task",text:"next",mode:"now",replyId:first.id})
    expect(sent.at(-1)).toMatchObject({t:"turn.cancel", id:first.id,generation:1})
    expect(server.store.pendingTurns()[0]?.stopAt).toBe(now)
    expect(sent.filter(c=>c.t==="turn.start")).toHaveLength(1)
    await server.close()
    now+=10000
    server=await boot()
    expect(sent.at(-1)).toMatchObject({t:"turn.cancel",id:first.id,generation:1})
    const stopped = {...state,seq:4,status:"interrupted",stop:"exited"} as const
    hub.onTurn!("other",stopped)
    hub.onTurn!(hostId,{...stopped,generation:2})
    hub.onTurn!(hostId,{...stopped,scope:"b".repeat(64)})
    hub.onTurn!(hostId,{...state,status:"running",seq:3,stop:"pending"})
    expect(server.store.pendingTurns()[0]?.lastSeq).toBe(3)
    await server.close()
    now+=10000
    server=await boot()
    hub.onTurn!(hostId,{...stopped,seq:3})
    hub.onTurn!(hostId,{...stopped,seq:2})
    expect(server.store.pendingTurns()[0]?.id).toBe(first.id)
    hub.onTurn!(hostId,stopped)
    await vi.waitFor(()=>expect(sent.filter(c=>c.t==="turn.start")).toHaveLength(2))
    expect(server.store.messages(cid)[1]?.status).toBe("interrupted")
    const next=server.store.pendingTurns()[0]!
    expect(next.id).not.toBe(first.id)
    hub.onTurn!(hostId,stopped)
    expect(server.store.pendingTurns()[0]?.id).toBe(next.id)
    const response=await server.post(url+"/cancel",{replyId:next.id})
    expect(response.statusCode).toBe(202)
    for(let i=0;i<5;i++)await server.post(url+"/cancel",{replyId:next.id})
    expect(sent.filter(c=>c.t==="turn.cancel" && c.id===next.id)).toHaveLength(1)
    hub.onTurn!(hostId,{...state,id:next.id,seq:5,status:"complete",text:"finished first"})
    expect(server.store.messages(cid).at(-1)).toMatchObject({content:"finished first",status:"complete"})
    expect(server.store.pendingTurns()).toEqual([])

    await server.post(url+"/messages",{clientMessageId:"one-more-turn",text:"third"})
    const third = server.store.pendingTurns()[0]!
    await server.post(url+"/messages",{clientMessageId:"must-stay-queued",text:"fourth",mode:"now",replyId:third.id})
    hub.onTurn!(hostId,{...state,id:third.id,status:"interrupted",stop:"unconfirmed",seq:6})
    await vi.waitFor(()=>expect(server.store.held(cid)).toBe(true))
    expect(server.store.pendingTurns()).toEqual([])
    expect(server.store.queue(cid)).toHaveLength(1)
    await server.close()
    server=await boot()
    hub.onTurn!(hostId,{...state,id:third.id,status:"complete",seq:7,text:"too late"})
    expect((await server.post(url+"/messages",{clientMessageId:"no-fallback",text:"blocked"})).statusCode).toBe(409)
    expect(server.store.messages(cid).at(-1)?.content).toContain("无法确认")
    expect(sent.filter(c=>c.t==="turn.start")).toHaveLength(3)

    // Permission is temporarily unavailable at startup and restored before
    // the old device acknowledges. Never expose a vacant execution slot.
    const cid2 = await server.createConversation(id)
    const url2 = CONVERSATIONS+"/"+cid2
    await server.post(url2+"/messages",{clientMessageId:"before-restart",text:"work"})
    const pending = server.store.pendingTurns()[0]!
    await server.close()
    const recovered = new Map<string, ManagedAgent>()
    server = await start({agentMap:recovered,acpDaemon:daemon as never,store:new DigitalEmployeeStore(path.join(dir,"db"))})
    expect(sent.at(-1)).toMatchObject({t:"turn.cancel",id:pending.id})
    recovered.set(id,agent)
    expect((await server.post(url2+"/messages",{clientMessageId:"blocked-at-restart",text:"wait"})).statusCode).toBe(409)
    expect((await server.del(url2)).statusCode).toBe(409)
    hub.onTurn!(hostId,{...state,scope:pending.scope,id:pending.id,seq:5,status:"interrupted",stop:"exited"})
    await vi.waitFor(()=>expect(server.store.pendingTurns()).toEqual([]))
    expect((await server.del(url2)).statusCode).toBe(200)
  } finally { await server.close();vi.restoreAllMocks() }
})

it("活动续期随任务落库，跨天重启只同步，不接收异机、重放或未来进度", async () => {
  const dir = mkdtempSync(path.join(tmpdir(),"employee-activity-"))
  dirs.push(dir)
  const id = "demo", hostId = "host", ownerId = OWNER.id
  const agent = makeAgent(ownerId,{id,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os:"linux"},
    profile:{id,name:id,hostId,ownerId,preset:"codex",cwd:"/tmp"}})
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  const sent:Command[] = []
  const hub = {
    onTurn: undefined as ((node:string,state:import("../src/agent/acp/turn-protocol.js").TurnState)=>void)|undefined,
    nodeStatus:()=>({online:true,hello:{turns:true,ownerTurns:true,employeeTurns:true,employeeChecks:true,activityTurns:true,commandMonitoring:true}}),
    sendTurn:(_:string,cmd:Command)=>{ sent.push(cmd); return true },
  }
  const daemon = {hub,generation:()=>1,nodes:{byHost:()=>({nodeId:hostId,generation:1,ownerId})}}
  const boot = ()=>start({agent,acpDaemon:daemon as never,store:new DigitalEmployeeStore(path.join(dir,"db"))})
  let now = Date.now()
  vi.spyOn(Date,"now").mockImplementation(()=>now)
  let server = await boot()
  try {
    const cid = await server.createConversation(id)
    await server.post(CONVERSATIONS+"/"+cid+"/messages",{clientMessageId:"long-turn",text:"hello"})
    const first = sent[0]!
    expect(first).toMatchObject({t:"turn.start",renewOnActivity:true,monitorCommands:true,deadline:now+600_000})
    const state = {t:"turn.state",id:first.id,scope:first.scope,status:"running",text:""} as const
    const deadline = ()=>server.store.pendingTurns()[0]?.deadline
    const hour = 3600_000
    for (let seq=1;seq<=49;seq++) {
      now += hour/2
      hub.onTurn!(hostId,{...state,seq,activityAt:now})
      expect(deadline()).toBe(now+hour)
    }
    const latest = now
    now += hour/2
    hub.onTurn!("other",{...state,seq:50,activityAt:now})
    hub.onTurn!(hostId,{...state,seq:49,activityAt:now})
    hub.onTurn!(hostId,{...state,seq:50,activityAt:now+100*hour})
    expect(deadline()).toBe(latest+hour)
    await server.close()
    server = await boot()
    expect(sent.at(-1)?.t).toBe("turn.sync")
    hub.onTurn!(hostId,{...state,seq:49,activityAt:latest})
    expect(deadline()).toBe(latest+hour)
    const notice = async () => (await server.get(CONVERSATIONS+"/"+cid+"/messages")).json().notice
    now = latest+hour
    hub.onTurn!(hostId,{...state,seq:50,activityAt:latest,quietCommandAt:now+hour})
    expect(await notice()).not.toBe("employee_silent_command")
    expect(deadline()).toBe(latest+hour)
    const checked = now
    hub.onTurn!(hostId,{...state,seq:51,activityAt:latest,quietCommandAt:checked})
    expect(await notice()).toBe("employee_silent_command")
    expect(deadline()).toBe(checked+hour)
    now += 60_000
    await server.close()
    server = await boot()
    hub.onTurn!(hostId,{...state,seq:51,activityAt:latest,quietCommandAt:checked})
    expect(await notice()).toBe("employee_silent_command")
    expect(deadline()).toBe(checked+hour)
    hub.onTurn!(hostId,{...state,seq:52,activityAt:now})
    expect(await notice()).toBeUndefined()
    hub.onTurn!(hostId,{...state,seq:53,status:"complete",text:"finished"})
    await server.waitForRun(cid)
    expect(server.store.messages(cid).at(-1)).toMatchObject({status:"complete",content:"finished"})
    expect(sent.filter(c=>c.t==="turn.start")).toHaveLength(1)
  } finally { await server.close() }
})

it("100 台电脑同时恢复，只接收原节点与会话的结果，重复投递、取消及撤销均不覆盖终态", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "turn-recovery-"))
  dirs.push(dir)
  const agents = Array.from({ length: 100 }, (_, i) => {
    const id = "agent-" + i
    const hostId = "host-" + i
    const ownerId = OWNER.id
    return makeAgent(ownerId, {
      id,
      nodeGeneration: 1,
      host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "linux" },
      profile: { id, name: id, ownerId, hostId, cwd: "/tmp", preset: "codex" },
    })
  })
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const sent = new Map<string, Command>()
  let online = true
  const hub = {
    onTurn: undefined as ((node: string, state: State) => void) | undefined,
    nodeStatus: () => ({ online, hello: online ? { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true } : null }),
    sendTurn: (node: string, cmd: Command) => {
      if (online) sent.set(node, cmd)
      return online
    },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: (nodeId: string) => ({ nodeId, generation: 1, ownerId: OWNER.id }) } }
  const boot = () => start({ agents, acpDaemon: daemon as never, store: new DigitalEmployeeStore(path.join(dir, "db")) })
  let server = await boot()
  try {
    const ids = await Promise.all(agents.map((a) => server.createConversation(a.id)))
    await Promise.all(
      ids.map((id) => server.post(CONVERSATIONS + "/" + id + "/messages", { clientMessageId: "one-turn", text: "hello" })),
    )
    expect(sent.size).toBe(100)
    const states = agents.map(({ host }, i): State => {
      const start = sent.get(host.id)!
      expect(start.t).toBe("turn.start")
      expect(start).not.toHaveProperty("renewOnActivity")
      expect(start).toMatchObject({platformControls:true,codexOwner:{conversationId:ids[i],agentName:agents[i]!.name}})
      return { t: "turn.state", id: start.id, scope: start.scope, seq: 3, text: "answer-" + i, status: "complete", bound: true }
    })
    const push = (i: number, patch: Partial<State> = {}) => hub.onTurn!("host-" + i, { ...states[i]!, ...patch })
    expect(server.runtime.runs.get(ids[2]!)?.notice).toBeUndefined()
    push(4, { status: "running", queued: true, seq: 1, text: "", bound: false })
    expect(server.runtime.runs.get(ids[4]!)?.notice).toContain("排队")
    expect(sent.get("host-4")).toMatchObject({ t: "turn.sync", seq: 1 })
    push(4, { status: "running", seq: 2, text: "", bound: false })
    expect(server.runtime.runs.get(ids[4]!)?.notice).toBeUndefined()
    push(4, { status: "running", queued: true, seq: 1, text: "", bound: false })
    expect(server.runtime.runs.get(ids[4]!)?.notice).toBeUndefined()
    push(1, {
      status: "running",
      seq: 2,
      text: "partial",
      ask: { id: 1, message: "question", fields: [{ name: "name", type: "string", required: true }] },
    })
    online = false
    await server.close()
    server = await boot()
    expect(server.runtime.runs.size).toBe(100)
    expect(server.store.messages(ids[1]!)[1]?.content).toBe("")
    expect(server.store.get(ids[1]!, OWNER.id)?.status).toBe("waiting_input")
    const ask = server.store.pendingAsks(ids[1]!)[0]!
    push(2, { status: "running", desktop: true, seq: 2, text: "" })
    expect(server.runtime.runs.get(ids[2]!)?.notice).toBeUndefined()
    await server.post(CONVERSATIONS + "/" + ids[2] + "/cancel", {})
    expect(server.store.messages(ids[2]!).at(-1)?.content).toContain("停止接收")
    agents[3]!.offline = true
    online = true
    expect((await server.post(CONVERSATIONS + "/" + ids[1] + "/asks/" + ask.id + "/answer", { answers: [["OK"]] })).statusCode).toBe(
      200,
    )
    expect(sent.get("host-1")?.t).toBe("turn.answer")
    const asyncForm = (id: number) => ({ id, codexAsync: true as const, message: "提问",
      fields: [{ name: "question_0", type: "string" as const, required: false }] })
    for (const i of [5, 6, 7, 8, 9]) {
      push(i, { seq: 1, status: "running", text: "", ask: asyncForm(0) })
      const cid = ids[i]!
      const pending = server.store.pendingAsks(cid)[0]!
      const url = CONVERSATIONS + "/" + cid + "/asks/" + pending.id + "/answer"
      if (i === 5) {
        push(i, { seq: 2, status: "running", text: "", ask: asyncForm(1),
          formNotes: [{ id: 0, kind: "expired" }] })
        expect((await server.post(url, { answers: [["late"]] })).statusCode).toBe(409)
        expect(server.store.pendingAsks(cid).map(a => a.requestId)).toEqual([1])
        push(i)
        expect(server.store.asks(cid).map(a => a.status).sort()).toEqual(["cancelled", "expired"])
        continue
      }
      const action = i === 6 ? "decline" : i === 7 ? "cancel" : undefined
      expect((await server.post(url, { action, answers: [["ok"]] })).statusCode).toBe(200)
      expect(server.store.getAsk(pending.id, cid)?.status).toBe("sending")
      expect(sent.get("host-" + i)).toMatchObject({ t: "turn.answer", requestId: 0, content: action ? {} : { question_0: "ok" } })
      if (i !== 9) push(i, { seq: 2, status: "running", text: "", answeredRequestId: 0 })
      push(i, { droppedAnswer: i === 8 ? true : undefined })
      expect(server.store.getAsk(pending.id, cid)?.status).toBe(
        i === 6 ? "declined" : i === 7 ? "dismissed" : i === 8 ? "failed" : "unconfirmed")
    }
    push(0, states[1])
    push(0, { scope: states[2]!.scope, text: "wrong scope" })
    for (let i = 99; i >= 0; i--) {
      push(i)
      push(i, { text: "duplicate" })
    }
    await Promise.all(ids.map((id) => server.waitForRun(id)))
    ids.forEach((id, i) => {
      const messages = server.store.messages(id)
      expect(messages).toHaveLength(2)
      if (i === 2 || i === 3) expect(messages[1]!.status).not.toBe("complete")
      else expect(messages[1]).toMatchObject({ status: "complete", content: "answer-" + i, id: states[i]!.id })
    })
  } finally {
    await server.close()
  }
}, 20000)

it("新会话连续查询 Codex 状态后，首条普通消息不恢复临时编号也不重放状态", async () => {
  const host = { id: "mac", name: "Mac", ownerId: OWNER.id, kind: "daemon", os: "macos" } as const
  const agent = makeAgent(OWNER.id, { id: "check", host,
    profile: { id: "check", name: "测试助手", ownerId: OWNER.id, hostId: host.id, cwd: "/tmp", preset: "codex" } })
  type Start = import("../src/agent/acp/turn-protocol.js").TurnStart
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const starts: Start[] = []
  const hub = {
    onTurn: undefined as ((node: string, state: State) => void) | undefined,
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true } }),
    sendTurn: (_: string, cmd: Start) => { if (cmd.t === "turn.start") starts.push(cmd); return true },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: "mac", generation: 1, ownerId: OWNER.id }) } }
  const f = await start({ agent, acpDaemon: daemon as never })
  try {
    const id = await f.createConversation(agent.id)
    for (const [i, text] of ["/status", "/STATUS", "开始"].entries()) {
      const result = await f.post(CONVERSATIONS + "/" + id + "/messages", { text, clientMessageId: "status-" + i })
      expect(result.statusCode).toBe(200)
      const turn = starts[i]!
      expect(turn).toMatchObject({ text, required: false, history: "" })
      hub.onTurn!("mac", { t: "turn.state", id: turn.id, scope: turn.scope, seq: 2, bound: i === 2,
        status: "complete", text: i === 2 ? "正常" : "Codex 会话状态" })
      await f.waitForRun(id)
    }
    expect(f.store.messages(id)).toHaveLength(6)
    expect(f.store.binding(id)).toBe(starts[2]!.scope)
  } finally { await f.close() }
})

it("共享者不能通过请求体冒充 Codex 助手所有者，持续占用提示不丢历史", async () => {
  const host = { id: "mac", name: "Mac", ownerId: OWNER.id, kind: "daemon", os: "macos" } as const
  const agent = makeAgent(OWNER.id, {
    id: "pm", host,
    profile: { id: "pm", name: "测试助手", ownerId: OWNER.id, hostId: host.id, cwd: "/tmp", preset: "codex", shared: true },
  })
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const sent: Command[] = []
  const hub = {
    onTurn: undefined as ((node: string, state: State) => void) | undefined,
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true } }),
    sendTurn: (_: string, cmd: Command) => { sent.push(cmd); return true },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: "mac", generation: 1, ownerId: OWNER.id }) } }
  const f = await start({ user: OTHER, agent, acpDaemon: daemon as never })
  try {
    const id = await f.createConversation(agent.id)
    const body = { clientMessageId: "busy-case", text: "test" }
    const url = CONVERSATIONS + "/" + id + "/messages"
    const response = await f.post(url, { ...body, ownerSession:{conversationId:id,ownerId:OWNER.id,agentId:agent.id,hostId:host.id}, codexOwner: { conversationId:id, agentName:agent.name } })
    if (response.statusCode === 400) {
      expect(sent).toHaveLength(0)
      await f.post(url, body)
    }
    const turn = sent[0]!
    expect(turn.t).toBe("turn.start")
    expect(turn).toMatchObject({employee:{conversationId:id,ownerId:OTHER.id,agentOwnerId:OWNER.id,agentId:agent.id,hostId:host.id}})
    expect(turn).not.toHaveProperty("codexOwner")
    expect(turn).not.toHaveProperty("platformControls")
    expect(turn).not.toHaveProperty("ownerSession")
    expect(turn).not.toHaveProperty("reportFiles")
    hub.onTurn!("mac", {t:"turn.state", id:turn.id, scope:turn.scope, seq:2, status:"failed", text:"", error:"codex_session_busy"})
    await f.waitForRun(id)
    expect(f.store.messages(id).at(-1)?.content).toContain("本次提问未发送")
  } finally { await f.close() }
})

describe("数字员工个人偏好与工作目录", () => {
  it("新会话按目录复用，旧会话保留原目录，拒绝相对目录和越权访问", async () => {
    const agent = makeAgent(OWNER.id)
    Object.assign(agent.host, { os: "macos", ownerId: OWNER.id })
    Object.assign(agent.profile, { cwd: "/original" })
    const workspace = async (_host: string, params: { root: string; path: string }) =>
      params.root === "/" && params.path === "other" ? { entries: [], more: false } : { missing: true }
    const s = await start({ agent, acpDaemon: { workspace } as never })
    try {
      const id = await s.createConversation()
      const body = { agentId: agent.id, cwd: "/other" }
      const second = (await s.post(CONVERSATIONS, body)).json().conversation
      expect((await s.post(CONVERSATIONS, { ...body, cwd: "/missing" })).statusCode).toBe(409)
      expect(second.id).not.toBe(id)
      expect(second.cwd).toBe("/other")
      expect((await s.post(CONVERSATIONS, body)).json().conversation.id).toBe(second.id)
      agent.profile.cwd = "/new"
      expect(s.store.get(id, OWNER.id)?.cwd).toBe("/original")
      expect((await s.post(CONVERSATIONS, { ...body, cwd: "../oops" })).statusCode).toBe(400)
      expect((await s.get(AGENTS + "/" + agent.id + "/files?conversationId=other")).statusCode).toBe(404)
    } finally { await s.close() }
  })

  it("共享者可置顶，不能改目录、头像或思考深度", async () => {
    const agent = makeAgent(OTHER.id)
    Object.assign(agent.profile, { shared: true, cwd: "/private" })
    const s = await start({ agent })
    try {
      const id = await s.createConversation()
      expect((await s.get(CONVERSATIONS)).body).not.toContain("/private")
      expect((await s.post(CONVERSATIONS, { agentId: agent.id, cwd: "/other" })).statusCode).toBe(400)
      expect((await s.patch(AGENTS + "/" + agent.id, { pinned: true })).statusCode).toBe(200)
      expect((await s.get(AGENTS)).json().agents[0].pinned).toBe(true)
      expect((await s.patch(AGENTS + "/" + agent.id, { avatar: { tone: "iris", shape: "cat" } })).statusCode).toBe(403)
      expect((await s.patch(CONVERSATIONS + "/" + id, { thought: "high" })).statusCode).toBe(400)
    } finally { await s.close() }
  })
})

it("头像只接受支持的图片并拒绝陈旧更新，手动未读由显式打开清除", async () => {
  const s = await start()
  try {
    const url = AGENTS + "/" + s.agent.id
    const avatar = { shape: "cat", tone: "iris" }
    expect((await s.patch(url, { avatar: { ...avatar, image: "data:image/gif;base64,AAAA" } })).statusCode).toBe(400)
    const revision = (await s.patch(url, { avatar })).json().revision
    expect(revision).toBeTruthy()
    expect((await s.patch(url, { avatar })).statusCode).toBe(409)
    expect((await s.patch(url, { avatar: { ...avatar, revision, tone: "leaf" } })).statusCode).toBe(200)
    expect((await s.get(AGENTS)).json().agents[0].avatar.tone).toBe("leaf")
    const id = await s.createConversation()
    const route = CONVERSATIONS + "/" + id
    const mark = async () => (await s.patch(route, { manualUnread:true })).json().conversation.manualUnread
    const first = await mark()
    const current = await mark()
    expect(current).not.toBe(first)
    await s.patch(route, { manualUnread:first })
    expect(s.store.list(OWNER.id)[0]?.manualUnread).toBe(current)
    await s.patch(route, { manualUnread:current })
    expect(s.store.list(OWNER.id)[0]?.manualUnread).toBeUndefined()
  } finally { await s.close() }
})

it("原生任务使用会话指定的目录和思考深度，用量只从匹配的终态写回", async () => {
  const ownerId = OWNER.id
  const id = "native-agent"
  const hostId = "native-host"
  const agent = makeAgent(ownerId, {
    id, nodeGeneration: 1,
    host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "linux" },
    profile: { id, name: id, ownerId, hostId, cwd: "/original", preset: "codex" },
  })
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const sent: Command[] = []
  let controls = false
  const hub = {
    onTurn: undefined as ((node: string, state: State) => void) | undefined,
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true, sessionControls: controls || undefined } }),
    sendTurn: (_node: string, cmd: Command) => { sent.push(cmd); return true },
  }
  const daemon = {
    hub, generation: () => 1, nodes: { byHost: (nodeId: string) => ({ nodeId, generation: 1, ownerId }) },
    workspace: async () => ({ entries: [], more: false }),
  }
  const connection = Object.assign(new FakeConnection(), { thought: { id: "effort", current: "low", values: ["low","high"] } })
  const server = await start({ agent, connection, acpDaemon: daemon as never })
  try {
    const cid = (await server.post(CONVERSATIONS, { agentId: id, cwd: "/project" })).json().conversation.id
    const url = CONVERSATIONS + "/" + cid
    const models = () => server.get(AGENTS + "/" + id + "/models")
    const legacy = (await models()).json()
    expect(legacy).toMatchObject({ ids: connection.models, requiresControlUpdate: true })
    expect(legacy).not.toHaveProperty("thought")
    expect((await server.patch(url, { thought: "high" })).statusCode).toBe(400)
    // 同一助手重连时模型列表仍在缓存期内，控制能力取当前连接。
    controls = true
    expect((await models()).json().thought.current).toBe("low")
    controls = false
    expect((await server.patch(url, { thought: "high" })).statusCode).toBe(400)
    controls = true
    expect((await server.patch(url, { thought: "high" })).statusCode).toBe(200)
    await server.post(url + "/messages", { clientMessageId: "native-turn", text: "hello" })
    const command = sent[0]!
    expect(command).toMatchObject({ t: "turn.start", cwd: "/project", thought: "high" })
    const usage = { used: 64, size: 3000 }
    const state: State = { t: "turn.state", id: command.id, scope: command.scope, seq: 2, text: "done", status: "complete", usage }
    hub.onTurn!("other", state)
    expect(server.store.get(cid, ownerId)?.usage).toBeUndefined()
    hub.onTurn!(hostId, state)
    await server.waitForRun(cid)
    expect(server.store.get(cid, ownerId)?.usage).toEqual(usage)
  } finally { await server.close() }
})

it("历史检索涵盖归档、过滤其他成员与已取消共享，定位早期消息并独立分支", async () => {
  const f = await start()
  try {
    const id = await f.createConversation()
    const url = CONVERSATIONS + "/" + id
    const search = (fields = {}) => f.post("/api/admin/digital-employee/search", { query: "a_B%", ...fields })
    const first = f.store.startTurn(id, "请帮我整理 A_b% 报告。不要发邮件", "one")
    if (first.kind !== "started") throw Error()
    const messageId = first.replyMessage.id
    const ask = f.store.recordAsk(id, messageId, 1, { fields: [] })
    f.store.answerAsk(id, ask.id, [["仅汇总"]])
    f.store.appendSteps(id, messageId, [{ kind: "read", files: ["note.md"], status: "completed" }])
    f.store.finishRun(id, messageId, "汇总结果", "complete")
    for (let i = 0; i < 110; i++) f.store.addMessage(id, "user", "axb", "complete")
    f.store.preference(id, OWNER.id, "archived", true)
    for (const other of [f.store.create(OTHER.id, f.agent.id), f.store.create(OWNER.id, "no-longer-visible")]) {
      f.store.addMessage(other.id, "user", "A_b% 其他", "complete")
      expect((await search({ conversationId: other.id })).json().hits).toEqual([])
      expect((await f.post(CONVERSATIONS + "/" + other.id + "/branch", { messageId })).statusCode).toBe(404)
    }
    expect((await search()).json().hits).toMatchObject([{ title: "整理 A_b% 报告", archived: true, id: first.userMessage.id }])
    expect((await search({ query: "" })).statusCode).toBe(400)
    const page = (await f.get(url + "/messages?around=" + messageId)).json()
    expect(page.messages[1]).not.toHaveProperty("steps")
    expect((await f.get(url + "/export")).body).not.toContain("note.md")
    expect(page.hasNewer).toBe(true)
    const branch = (await f.post(url + "/branch", { messageId })).json().conversation
    const copy = f.store.messages(branch.id)
    expect(copy.map(m => m.content)).toEqual([first.userMessage.content, "汇总结果"])
    expect(copy[1]!.id).not.toBe(messageId)
    expect(f.store.asks(branch.id)[0]).toMatchObject({ messageId: copy[1]!.id, answers: [["仅汇总"]] })
    expect((await f.post(url + "/branch", { messageId: copy[0]!.id })).statusCode).toBe(400)
    expect((await f.get(url + "/messages?around=" + copy[0]!.id)).statusCode).toBe(404)
    await f.del(url)
    expect(f.store.messages(branch.id)).toHaveLength(2)
    expect(f.connection.prompts).toEqual([])
    const question = "> 引用 · 我\n> 摘录\n\n继续统计"
    await f.post(CONVERSATIONS + "/" + branch.id + "/messages", { clientMessageId: "follow-up", text: question })
    await f.waitForRun(branch.id)
    expect(f.connection.prompts).toHaveLength(1)
    expect(f.connection.prompts[0]).toContain("汇总结果")
    expect(f.connection.prompts[0]).toContain(question)
    expect(f.connection.prompts[0]).not.toContain("axb")
    f.store.addMessage(branch.id, "user", question, "complete")
    expect(f.store.list(OWNER.id).find(c => c.id === branch.id)?.preview).toBe("继续统计")
  } finally { await f.close() }
})

it("旧客户端不能重新开启模型取名，混合请求不修改个人分组", async () => {
  const f = await start()
  try {
    const path = AGENTS + "/" + f.agent.id
    expect((await f.patch(path, { smartTitle: true, group: "误操作" })).statusCode).toBe(400)
    expect(f.store.roster(OWNER.id, f.agent.id)).toEqual({})
  } finally { await f.close() }
})

it("助手分组只影响本人，可移出且保留固定状态", async () => {
  const f = await start()
  try {
    const path = AGENTS + "/" + f.agent.id
    await f.patch(path, { pinned: true })
    expect((await f.patch(path, { group: "日常工作" })).statusCode).toBe(200)
    expect((await f.get(AGENTS)).json().agents[0]).toMatchObject({ group: "日常工作", pinned: true })
    expect(f.store.roster(OTHER.id, f.agent.id).group).toBeUndefined()
    expect((await f.patch(path, { group: "a\nb" })).statusCode).toBe(400)
    await f.patch(path, { group: "" })
    expect(f.store.roster(OWNER.id, f.agent.id)).toEqual({ pinned: true })
  } finally { await f.close() }
})

it("synchronizes a bound owner's Codex pair without a turn and ignores late or foreign observations", async () => {
  const ownerId = OWNER.id, id = "settings-agent", hostId = "settings-host"
  const agent = makeAgent(ownerId, {
    id, nodeGeneration: 1, host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "macos" },
    profile: { id, name: id, ownerId, hostId, cwd: "/project", preset: "codex" },
  })
  type Params = import("../src/agent/acp/daemon-protocol.js").CodexSettingsRequest
  const writes: Params[] = []
  let local: { at: number; model: string; thought: string } | undefined
  const hub = {
    onCodexChange: undefined as ((node: string, scope: string) => void) | undefined,
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true, sessionControls: true, codexSettings: true, personalSettings: true } }),
    rpc: async (_node: string, method: string, p: Params) => {
      if (method !== "codexSettings") throw Error()
      writes.push(p)
      return { state: "ready", ...(local ?? p) }
    },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: (nodeId: string) => ({ nodeId, generation: 1, ownerId }) } }
  const connection = Object.assign(new FakeConnection(), { thought: { id: "effort", current: "low", values: ["low","high"] } })
  const server = await start({ agent, connection, acpDaemon: daemon as never })
  try {
    const cid = await server.createConversation()
    const url = CONVERSATIONS + "/" + cid
    const { turnScope } = await import("../src/admin/employee-turns.js")
    const scope = turnScope(server.store.get(cid, ownerId)!, agent)
    server.store.bind(cid, scope)
    const patch = { model: "demo/test", thought: "high" }
    expect((await server.patch(url, patch)).json()).toMatchObject({ sync: "ready", conversation: patch })
    expect(writes[0]).toMatchObject({ ...patch, scope, personal: { ownerId, agentId: id, hostId }, codexOwner: { conversationId: cid } })
    hub.onCodexChange!("other", scope)
    expect(writes).toHaveLength(1)
    local = { at: writes[0]!.at + 1, model: "demo/fast", thought: "low" }
    hub.onCodexChange!(hostId, scope)
    await new Promise(resolve => setImmediate(resolve))
    const settings = async () => (await server.get(url + "/settings")).json()
    expect(await settings()).toMatchObject({ settingsAt: local.at, model: "demo/fast", thought: "low" })
    local = { at: writes[0]!.at, ...patch }
    hub.onCodexChange!(hostId, scope)
    await new Promise(resolve => setImmediate(resolve))
    expect((await settings()).model).toBe("demo/fast")
    expect(server.store.messages(cid)).toEqual([])
  } finally { await server.close() }
})

it.each(["zcode", "deepseek"])("synchronizes bound %s settings without sending messages or changing another conversation", async preset => {
  const ownerId = OWNER.id, id = "settings-agent", hostId = "settings-host"
  const agent = makeAgent(ownerId, {
    id, nodeGeneration: 1, host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "macos" },
    profile: { id, name: id, ownerId, hostId, cwd: "/project", preset },
  })
  type Params = import("../src/agent/acp/daemon-protocol.js").DesktopSettingsRequest
  const writes: Params[] = []
  let local: { at: number; model: string; thought: string } | undefined
  const hub = {
    onCodexChange: undefined as ((node: string, scope: string) => void) | undefined,
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true, sessionControls: true, desktopSettings: true } }),
    rpc: async (_node: string, method: string, p: Params) => {
      if (method !== "desktopSettings") throw Error()
      writes.push(p)
      return { state: "ready", ...(local ?? p) }
    },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: (nodeId: string) => ({ nodeId, generation: 1, ownerId }) } }
  const connection = Object.assign(new FakeConnection(), { thought: { id: "effort", current: "low", values: ["low","high"] } })
  const server = await start({ agent, connection, acpDaemon: daemon as never })
  try {
    const cid = await server.createConversation()
    const other = server.store.create(ownerId, id).id
    expect(other).not.toBe(cid)
    const url = CONVERSATIONS + "/" + cid
    const { turnScope } = await import("../src/admin/employee-turns.js")
    const scope = turnScope(server.store.get(cid, ownerId)!, agent)
    server.store.bind(cid, scope)
    const patch = { model: "demo/test", thought: "high" }
    expect((await server.patch(url, patch)).json()).toMatchObject({ sync: "ready", conversation: patch })
    expect(writes[0]).toMatchObject({ ...patch, scope, personal: { ownerId, agentId: id, hostId }, conversationId: cid, preset })
    hub.onCodexChange!("other", scope)
    expect(writes).toHaveLength(1)
    local = { at: writes[0]!.at + 1, model: "demo/fast", thought: "low" }
    hub.onCodexChange!(hostId, scope)
    await new Promise(resolve => setImmediate(resolve))
    const settings = async () => (await server.get(url + "/settings")).json()
    expect(await settings()).toMatchObject({ settingsAt: local.at, model: "demo/fast", thought: "low" })
    local = { at: writes[0]!.at, ...patch }
    hub.onCodexChange!(hostId, scope)
    await new Promise(resolve => setImmediate(resolve))
    expect((await settings()).model).toBe("demo/fast")
    expect(server.store.get(other, ownerId)?.model).toBeUndefined()
    expect(server.store.messages(cid)).toEqual([])
  } finally { await server.close() }
})

describe("数字员工模型目录", () => {
  it("管理页只读模型目录：机主按需探测，共享成员只读已有名称，取消共享即失去访问", async () => {
    const agent = makeAgent(OWNER.id, { profile: { preset: "zcode", shared: true } as never })
    const url = AGENTS + "/" + agent.id + "/model-list"
    const dir = mkdtempSync(path.join(tmpdir(), "assistant-model-list-"))
    dirs.push(dir)
    const file = path.join(dir, "employee.db")
    const connection = Object.assign(new FakeConnection(), { initialModel: "demo/test", modelProviders: { "demo/test": "Demo" } })
    const owner = await start({ agent, connection, store: new DigitalEmployeeStore(file) })
    try {
      expect((await owner.get(ACTIVITY)).json().modelCounts).toEqual([])
      expect(connection.closed).toBe(false)
      const response = await owner.get(url)
      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({ models: [{ id: "demo/test", provider: "Demo" }, { id: "demo/fast" }], defaultModel: "demo/test", recorded: false })
      expect(connection.closed).toBe(true)
      expect(connection.prompts).toEqual([])
      expect((await owner.get(ACTIVITY)).json().modelCounts).toEqual([{ agentId: agent.id, total: 2 }])
    } finally { await owner.close() }
    const member = await start({ user: { ...OTHER, role: "user" }, agent, store: new DigitalEmployeeStore(file) })
    try {
      expect((await member.get(url)).json()).toMatchObject({ models: [{ id: "demo/test", provider: "Demo" }, { id: "demo/fast" }], recorded: true })
      expect((await member.get(ACTIVITY)).json().modelCounts).toEqual([{ agentId: agent.id, total: 2 }])
      expect(member.connection.closed).toBe(false)
      member.agents.set(agent.id, { ...agent, offline: true })
      expect((await member.get(url)).json()).toEqual({ models: [], reason: "disabled" })
      expect((await member.get(ACTIVITY)).json().modelCounts).toEqual([])
      member.agents.set(agent.id, { ...agent, profile: { ...agent.profile, shared: false } })
      expect((await member.get(url)).statusCode).toBe(404)
    } finally { await member.close() }
  })

  for (const preset of ["codex", "zcode", "deepseek"]) it(preset + " 重开页面直接取同名模型各自的档位，刷新移除旧模型，不更改会话", async () => {
    const agent = makeAgent(OWNER.id, { profile: { preset } as never })
    const url = AGENTS + "/" + agent.id + "/models?directory=1"
    const a = "alpha::same", b = "beta::same"
    const probe = (level: string, models = [a, b]) => Object.assign(new FakeConnection(), {
      models, initialModel: a, modelProviders: { [a]: "Alpha", [b]: "Beta" },
      thought: { id: "level", current: level, values: [level] },
    })
    const dir = mkdtempSync(path.join(tmpdir(), "employee-directory-"))
    dirs.push(dir)
    const file = path.join(dir, "employee.db")
    const f = await start({ agent, store: new DigitalEmployeeStore(file), connections: [probe("low"), probe("high")] })
    try {
      expect((await f.get(url)).json().choices).toMatchObject([{ id: a, provider: "Alpha", thought: { current: "low" } }, { id: b, provider: "Beta" }])
      expect((await f.get(url + "&model=" + encodeURIComponent(b) + "&detail=1")).json().thought.current).toBe("high")
    } finally { await f.close() }
    const removed = probe("low", [a])
    const g = await start({ agent, store: new DigitalEmployeeStore(file), connections: [removed] })
    try {
      const id = await g.createConversation()
      expect(g.store.get(id, OWNER.id)).toMatchObject({ model: a, thought: "low" })
      const list = (await g.get(url)).json()
      expect(list.choices[1].thought.current).toBe("high")
      expect((await g.patch(CONVERSATIONS + "/" + id, { model: b, thought: "low" })).statusCode).toBe(400)
      expect((await g.patch(CONVERSATIONS + "/" + id, { model: b, thought: "high" })).statusCode).toBe(200)
      expect(removed.closed).toBe(false)
      expect((await g.get(url + "&refresh=1")).json().ids).toEqual([a])
      expect(g.store.get(id, OWNER.id)?.model).toBe(b)
      expect((await g.patch(CONVERSATIONS + "/" + id, { model: b, thought: "high" })).statusCode).toBe(400)
      await g.post(CONVERSATIONS + "/" + id + "/messages", { text: "模型已删除", clientMessageId: "removed-model" })
      await g.waitForRun(id)
      expect(g.store.messages(id).at(-1)?.status).toBe("failed")
      expect(g.connection.prompts).toEqual([])
      expect(g.connection.closed).toBe(false)
      // 默认模型本身有档位，清除旧覆盖时不应强迫用户手选另一个档位。
      const reset = await g.patch(CONVERSATIONS + "/" + id, { model: "", thought: "" })
      expect(reset.statusCode).toBe(200)
      expect(g.store.get(id, OWNER.id)?.model).toBeUndefined()
      expect(g.store.get(id, OWNER.id)?.thought).toBeUndefined()
      expect(g.store.messages(id).at(-1)?.status).toBe("failed")
    } finally { await g.close() }
  })
})

it("桌面回执缓慢时先返回已保存的模型，设置不会自动重试", async () => {
  const f = await start({ agent: makeAgent(OWNER.id, { profile: { preset: "codex" } as never }) })
  const syncSettings = vi.fn(() => new Promise(() => {}))
  try {
    const id = await f.createConversation()
    f.runtime.turns = { controls: () => true, syncSettings, close: () => {} } as never
    const result = await f.patch(CONVERSATIONS + "/" + id, { model: "demo/fast", thought: "" })
    expect(result.json()).toMatchObject({ sync: "pending", conversation: { model: "demo/fast" } })
    expect(syncSettings).toHaveBeenCalledTimes(1)
  } finally { await f.close() }
})

it("只根据本轮原始文本启用计划，客户端字段、文件路径和普通任务不切换模式", async () => {
  const ownerId = OWNER.id, id = "plan-agent", hostId = "plan-host"
  const agent = makeAgent(ownerId, { id, nodeGeneration: 1,
    host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "linux" },
    profile: { id, name: id, ownerId, hostId, cwd: "/tmp", preset:"codex" } })
  const sendTurn = vi.fn(() => true)
  const hub = { nodeStatus: () => ({ online:true, hello:{ turns:true, ownerTurns:true, employeeTurns:true, employeeChecks:true } }), sendTurn }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: hostId, generation: 1, ownerId }) } }
  const f = await start({ agent, acpDaemon: daemon as never })
  try {
    for (const [text, plan] of [["/plan 整理库存",true],["请只做方案，不改文件",true],["/plan.md 的内容",false],["实施之前的计划",false]] as const) {
      const cid = await f.createConversation(id)
      const res = await f.post(CONVERSATIONS + "/" + cid + "/messages", { text, planOnly:!plan, clientMessageId:"plan-" + cid })
      expect(res.statusCode).toBe(200)
      const sent = sendTurn.mock.calls.at(-1) as unknown as [string, {planOnly?:true,text:string,reportFiles?:true}]
      expect(sent[1].planOnly).toBe(plan || undefined)
      expect(sent[1].reportFiles).toBe(plan ? undefined : true)
      if (plan) expect(sent[1].text).toMatch(/^本轮仅制定方案/)
      expect(f.store.messages(cid)[0]!.content).toBe(text)
    }
  } finally { await f.close() }
})

it.each(["codex", "zcode", "deepseek"] as const)("%s 旧节点不能把尚未确认权限的请求当自主任务", async preset => {
  const ownerId = OWNER.id, id = "old-agent", hostId = "old-host"
  const agent = makeAgent(ownerId, { id, nodeGeneration: 1,
    host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "linux" },
    profile: { id, name: id, ownerId, hostId, cwd: "/tmp", preset } })
  const hub = { nodeStatus: () => ({ online:true, hello:{ turns:true, ownerTurns:true, employeeTurns:true, sessionGuards:true, isolatedSelection:true } }),
    sendTurn: vi.fn() }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: hostId, generation: 1, ownerId }) } }
  const f = await start({ agent, acpDaemon: daemon as never })
  try {
    const cid = await f.createConversation(id)
    const res = await f.post(CONVERSATIONS + "/" + cid + "/messages", { text:"test", clientMessageId:"no-downgrade" })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({code:"daemon_upgrade_required", error:expect.stringContaining("0.31.0")})
    expect(hub.sendTurn).not.toHaveBeenCalled()
    expect(f.store.messages(cid)).toEqual([])
  } finally { await f.close() }
})

it.each(["zcode", "deepseek"] as const)("%s 在写入消息前拦截不支持独立模型选择的旧电脑", async preset => {
  const ownerId = OWNER.id, id = "agent-guard", hostId = "host-guard"
  const agent = makeAgent(ownerId, { id, nodeGeneration: 1,
    host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "linux" },
    profile: { id, name: id, ownerId, hostId, cwd: "/tmp", preset, model: "test-model" } })
  const hub = {
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true, sessionGuards: true, sessionControls: true } }),
    sendTurn: () => { throw Error("unexpected turn") },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: hostId, generation: 1, ownerId }) } }
  const f = await start({ agent, acpDaemon: daemon as never })
  try {
    expect((await f.get(AGENTS)).json().agents[0]).toMatchObject({ requiredDaemon: "0.18.0" })
    const cid = await f.createConversation(id)
    const result = await f.post(CONVERSATIONS + "/" + cid + "/messages", { text: "test", clientMessageId: "guard-check" })
    expect(result.statusCode).toBe(409)
    expect(result.json()).toMatchObject({ code: "daemon_upgrade_required" })
    expect(f.store.messages(cid)).toEqual([])
  } finally { await f.close() }
})

it.each([0, 1])("从仅有文字的历史回复恢复跨目录图片，读取列表不访问电脑（旧索引 %i）", async indexed => {
  const ownerId = OWNER.id, id = "picture-agent", hostId = "picture-host"
  const agent = makeAgent(ownerId, { id, host: { id:hostId, name:id, ownerId, kind:"daemon", os:"macos" },
    profile: { id, name:id, ownerId, hostId, cwd:"/work", preset:"codex" } })
  const workspace = vi.fn()
  const server = await start({ agent, acpDaemon: { workspace } as never })
  const other = await start({ user: OTHER, store: server.store, agent })
  try {
    const cid = await server.createConversation()
    const turn = server.store.startTurn(cid, "生成图片", "image-1")
    if (turn.kind !== "started") throw Error()
    const mid = turn.replyMessage.id
    const text = [
      "[下载文件](/tmp/成片%20%281%29.PNG)", "[下载文件](/tmp/说明.pdf)",
      "[下载文件](https://example.org/x.png)", "[下载文件](/tmp/../private.png)",
      "~~~", "[下载文件](/tmp/代码.png)", "~~~",
    ].join("\n")
    server.store.finishRun(cid, mid, text, "complete")
    server.store.db.prepare("UPDATE digital_employee_messages SET files_indexed=?,client_message_id=? WHERE id=?")
      .run(indexed, "desktop:photo:reply", mid)
    const route = CONVERSATIONS + "/" + cid + "/deliveries"
    expect((await other.get(route)).statusCode).toBe(404)
    const first = (await server.get(route)).json()
    expect(first.files).toEqual([expect.objectContaining({ path: "/tmp/成片 (1).PNG", messageId: mid, cloud:false })])
    expect((await server.get(route)).json()).toEqual(first)
    expect(workspace).not.toHaveBeenCalled()
  } finally { await other.app.close(); await other.runtime.close(); await server.close() }
})

it("交付文件按会话隔离，旧绝对路径可保存，离线预览和下载使用原始快照，删除会话清除副本", async () => {
  const id = "reports", ownerId = OWNER.id, hostId = "reports-host"
  const agent = makeAgent(ownerId, { id, host: { id:hostId,name:"test",ownerId,kind:"daemon",os:"linux" },
    profile: { id, name:id, ownerId, hostId, cwd:"/work", preset:"codex" } })
  let online = true
  const workspace = vi.fn(async (_host, p) => {
    if (!online || p.root !== "/work" || p.path !== "周报.txt") throw Error()
    return { size:3, data:"YWJj" }
  })
  const server = await start({ agent, acpDaemon:{workspace} as never, runtimeOptions: {
    presence: () => ({ [hostId]: online ? {state:"online"} : {state:"offline",
      upgrade:{state:"applying",version:"0.28.0",reason:null,at:1}} }),
  } })
  const other = await start({ user:OTHER,store:server.store,agent })
  try {
    const cid = await server.createConversation()
    const turn = server.store.startTurn(cid,"周报","doc-1")
    if (turn.kind !== "started") throw Error()
    server.store.finishRun(cid,turn.replyMessage.id,"已完成 /work/周报.txt。\n[外部](/etc/密钥.txt)","complete")
    const route = CONVERSATIONS + "/" + cid + "/deliveries"
    const result = (await server.get(route)).json()
    expect(result.files).toEqual([expect.objectContaining({path:"周报.txt",messageId:turn.replyMessage.id,cloud:false})])
    expect(workspace).not.toHaveBeenCalled()
    const save = route + "/" + result.files[0].id
    expect((await other.post(save,{})).statusCode).toBe(404)
    expect((await server.post(save,{})).statusCode).toBe(200)
    const another = await server.createConversation()
    online = false
    const file = AGENTS + "/" + id + "/files?conversationId=" + cid + "&delivery=" + result.files[0].id
    expect((await server.get(AGENTS + "/" + id + "/files?path=x.txt&preview=1")).statusCode).toBe(423)
    expect((await server.get(file+"&preview=1")).body).toBe("abc")
    const receipts = () => server.store.db.prepare("SELECT sent FROM employee_delivery_receipts WHERE delivery=?").get(result.files[0].id)?.sent
    expect(receipts()).toBeUndefined()
    expect((await server.get(file+"&download=1")).body).toBe("abc")
    expect(receipts()).toBe(1)
    expect((await other.get(file+"&download=1")).statusCode).toBe(404)
    expect((await server.get(file.replace(cid,another)+"&download=1")).statusCode).toBe(404)
    expect(receipts()).toBe(1)
    expect(workspace).toHaveBeenCalledTimes(1)
    expect((await server.del(CONVERSATIONS+"/"+cid)).statusCode).toBe(200)
    expect((await server.get(file+"&download=1")).statusCode).toBe(404)
    expect(server.store.db.prepare("SELECT count(*) AS n FROM employee_deliveries").get()?.n).toBe(0)
    expect(receipts()).toBeUndefined()
  } finally { await other.app.close(); await other.runtime.close(); await server.close() }
})

it.each(["codex","zcode","deepseek","codeagent"] as const)("%s 的终态自动同步本轮文件，拒绝错配摘要与重放", async preset => {
  const ownerId = OWNER.id, id = "output-agent", hostId = "test-host"
  const agent = makeAgent(ownerId,{id,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os:"linux"},
    profile:{id,name:id,ownerId,hostId,cwd:"/work",preset}})
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const sent:Command[] = []
  const hub = {
    onTurn: undefined as ((node: string,state: State) => void) | undefined,
    nodeStatus: () => ({online:true,hello:{turns:true,employeeTurns:true,employeeChecks:true,sessionGuards:true,ownerTurns:true}}),
    sendTurn: (_:string,cmd:Command) => {sent.push(cmd);return true},
  }
  const workspace = vi.fn(async () => ({size:3,data:"YWJj"}))
  const daemon = {hub,generation:()=>1,nodes:{byHost:()=>({nodeId:hostId,generation:1,ownerId})},workspace}
  const server = await start({agent,acpDaemon:daemon as never})
  try {
    const cid = await server.createConversation()
    const route = CONVERSATIONS+"/"+cid
    await server.post(route+"/messages",{clientMessageId:"output-1",text:"制作一个周计划"})
    const start = sent[0]!
    expect(start).toMatchObject({t:"turn.start",reportFiles:true,preset,ownerSession:{conversationId:cid,ownerId,agentId:id,hostId}})
    const reply:State = {t:"turn.state",id:start.id,scope:start.scope,seq:2,status:"complete",text:"完成\n[下载文件](/other/原件.txt)",outputs:[
      {path:"资料/周报.docx",size:3,sha256:"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"},
      {path:"编辑中.xlsx",size:3,sha256:"a".repeat(64)}, {path:"未确认.md",size:3},
    ]}
    hub.onTurn!(hostId,reply)
    hub.onTurn!(hostId,reply)
    await server.waitForRun(cid)
    const listing = await server.get(route+"/deliveries")
    expect(listing.json().files).toMatchObject([
      {path:"资料/周报.docx",cloud:true},{path:"编辑中.xlsx",cloud:false,failed:true},{path:"未确认.md",cloud:false},{path:"/other/原件.txt",cloud:false},
    ])
    expect(listing.body).not.toContain("sha256")
    expect(workspace).toHaveBeenCalledTimes(2)
    const file = listing.json().files.at(-1)
    expect((await server.post(route+"/deliveries/"+file.id,{})).statusCode).toBe(200)
    expect(workspace).toHaveBeenLastCalledWith(hostId,{root:"/",path:"other/原件.txt",action:"read",offset:0}, 1)
    expect((await server.get(AGENTS + "/" + id + "/files?conversationId="+cid+"&delivery="+file.id+"&download=1")).body).toBe("abc")
  } finally { await server.close() }
})

it.each(["macos","linux"] as const)("%s 手动归档历史链接时仅转换 Mac 的系统临时目录，保留原链接和分块校验", async os => {
  const ownerId = OWNER.id, id = "archive-agent", hostId = "archive-host"
  const agent = makeAgent(ownerId,{id,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os},
    profile:{id,name:id,ownerId,hostId,cwd:"/work",preset:"codex"}})
  const workspace = vi.fn(async (_host:string, request:{offset:number}) =>
    ({ size:3, data:request.offset === 0 ? "YWI=" : "Yw==" }))
  const server = await start({agent,acpDaemon:{workspace,generation:()=>1} as never})
  try {
    const cid = await server.createConversation()
    const route = CONVERSATIONS + "/" + cid + "/deliveries"
    const paths = ["/tmp/子目录/归档 A.txt","/private/tmp/原件.txt","/tmp2/原件.txt","/work/tmp/原件.txt","/tmp/../越界.txt"]
    const turn = server.store.startTurn(cid,"交付","tmp-archive")
    if (turn.kind !== "started") throw Error("未开始")
    server.store.finishRun(cid,turn.replyMessage.id,"交付","complete",paths.map(path => ({path})))
    const files = (await server.get(route)).json().files
    expect(files.map((f:{path:string}) => f.path)).toEqual(paths.slice(0,4))
    expect(workspace).not.toHaveBeenCalled()
    for (const file of files) {
      const relative = file.path.slice(1)
      const expected = os === "macos" && file.path === paths[0] ? "private/" + relative : relative
      workspace.mockClear()
      expect((await server.post(route + "/" + file.id,{})).statusCode).toBe(200)
      expect(workspace.mock.calls).toEqual([0,2].map(offset =>
        [hostId,{root:"/",path:expected,action:"read",offset}, 1]))
      expect((await server.get(AGENTS + "/" + id + "/files?conversationId="+cid+"&delivery="+file.id+"&download=1")).body).toBe("abc")
      expect((await server.post(route + "/" + file.id,{})).statusCode).toBe(200)
      expect(workspace).toHaveBeenCalledTimes(2)
    }
    expect((await server.get(route)).json().files).toMatchObject(paths.slice(0,4).map(path => ({path,cloud:true})))
  } finally { await server.close() }
})

it("只有本人能看升级进度，传输期允许预览，切换时返回可重试状态，恢复后重新校验", async () => {
  const ownerId = OWNER.id, id = "reports", hostId = "mac"
  const agent = makeAgent(ownerId,{id,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os:"macos"},
    profile:{id,name:id,ownerId,hostId,cwd:"/report",preset:"codex",shared:true}})
  const update = {state:"transferring",version:"0.28.0",received:4,total:10,reason:"private"}
  const runtimeOptions = {presence:()=>({[hostId]:{state:"online" as const,update}})}
  const workspace = vi.fn(async () => ({ size:3,data:"YWJj" }))
  const f = await start({agent,runtimeOptions,acpDaemon:{workspace,generation:()=>1} as never})
  const other = await start({user:OTHER,agent,runtimeOptions})
  try {
    const response = await f.get(AGENTS)
    expect(response.statusCode, response.body).toBe(200)
    const info = response.json().agents[0].daemonUpdate
    expect(info).toEqual({state:"transferring",version:"0.28.0",received:4,total:10})
    expect((await other.get(AGENTS)).json().agents[0]).not.toHaveProperty("daemonUpdate")
    const url = AGENTS+"/"+id+"/files?path=x.txt&preview=1"
    expect((await f.get(url)).body).toBe("abc")
    update.state = "applying"
    expect((await f.get(url)).json()).toMatchObject({code:"daemon_updating"})
    expect(workspace).toHaveBeenCalledTimes(1)
    expect((await other.get(url)).statusCode).toBe(404)
    update.state = "failed"
    expect((await f.get(url)).body).toBe("abc")
  } finally { await f.close(); await other.close() }
})

it("默认模型档位只初始化本人新会话，历史选择和共享成员不被改写", async () => {
  const agent = makeAgent(OWNER.id, { profile: { preset: "deepseek", model: "demo/fast", thought: "high", shared: true } as never })
  const s = await start({ agent })
  try {
    expect((await s.get(AGENTS)).json().agents[0]).toMatchObject({ defaultModel: "demo/fast", defaultThought: "high" })
    const first = await s.createConversation()
    expect(s.store.get(first, OWNER.id)).toMatchObject({ model: "demo/fast", thought: "high" })
    agent.profile.thought = "low"
    expect(await s.createConversation()).toBe(first)
    const next = await s.createConversation(agent.id, "另一会话")
    expect(s.store.get(next, OWNER.id)).toMatchObject({ model: "demo/fast", thought: "low" })
    expect(s.store.get(first, OWNER.id)?.thought).toBe("high")
    const shared = await start({ agent: makeAgent(OTHER.id, { profile: agent.profile }) })
    try {
      expect((await shared.get(AGENTS)).json().agents[0]).not.toHaveProperty("defaultThought")
      expect(shared.store.get(await shared.createConversation(), OWNER.id)?.thought).toBeUndefined()
    } finally { await shared.close() }
  } finally { await s.close() }
})

it.each(["codex","zcode","deepseek"] as const)("%s 旧会话按原生设置续聊并补齐档位，后续不再读取助手默认值", async preset => {
  const ownerId = OWNER.id, id = "legacy", hostId = "mac"
  const agent = makeAgent(ownerId, {
    id, nodeGeneration: 1, host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "macos" },
    profile: { id, name: id, ownerId, hostId, cwd: "/project", preset, model: "new", thought: "low" },
  })
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const starts: Command[] = []
  const hub = {
    onTurn: undefined as ((node: string, state: State) => void) | undefined,
    nodeStatus: () => ({online:true,hello:{turns:true,employeeTurns:true,employeeChecks:true,ownerTurns:true,
      sessionControls:true,sessionGuards:true,isolatedSelection:true}}),
    sendTurn: (_:string, cmd:Command) => { if (cmd.t === "turn.start") starts.push(cmd); return true },
  }
  const daemon = {hub,generation:()=>1,nodes:{byHost:()=>({nodeId:hostId,generation:1,ownerId})}}
  const s = await start({agent, acpDaemon:daemon as never})
  try {
    const { turnScope } = await import("../src/admin/employee-turns.js")
    const c = s.store.create(ownerId,id,"历史")
    s.store.bind(c.id,turnScope(c,agent))
    const run = async (model:string, thought:string) => {
      const response = await s.post(CONVERSATIONS+"/"+c.id+"/messages",{clientMessageId:"round-test-"+starts.length,text:"hello"})
      expect(response.statusCode).toBe(200)
      const cmd = starts.at(-1)!
      const state = {t:"turn.state",id:cmd.id,scope:cmd.scope,seq:2,status:"complete",text:"ok",bound:true,selection:{model,thought}} as const
      hub.onTurn!(hostId,state)
      await s.waitForRun(c.id)
      return cmd
    }
    const first = await run("original","max")
    expect(first).toMatchObject({required:true,model:undefined,thought:undefined})
    expect(s.store.get(c.id,ownerId)).toMatchObject({model:"original",thought:"max"})
    agent.profile.model = "later"
    expect(await run("different","high")).toMatchObject({required:true,model:"original",thought:"max"})
    expect(s.store.get(c.id,ownerId)).toMatchObject({model:"original",thought:"max"})
    expect(s.store.get(await s.createConversation(id),ownerId)).toMatchObject({model:"later",thought:"low"})
    delete agent.profile.thought
    const only = await s.createConversation(id,"仅指定模型")
    expect(s.store.get(only,ownerId)?.model).toBe("later")
  } finally {await s.close()}
})

it.each(["codex", "zcode", "deepseek"] as const)("%s 本人已绑定的原生模型不被隔离探测目录误判为已删除", async preset => {
  const ownerId = OWNER.id, id = "bound-directory", hostId = "mac"
  const agent = makeAgent(ownerId, {
    id, nodeGeneration: 1, host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "macos" },
    profile: { id, name: id, ownerId, hostId, cwd: "/project", preset },
  })
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  type State = import("../src/agent/acp/turn-protocol.js").TurnState
  const starts: Command[] = []
  const hub = {
    onTurn: undefined as ((node: string, state: State) => void) | undefined,
    nodeStatus: () => ({ online: true, hello: { turns: true, employeeTurns: true, employeeChecks: true, ownerTurns: true,
      sessionControls: true, sessionGuards: true, isolatedSelection: true, sessionOwnership: true } }),
    sendTurn: (_: string, cmd: Command) => { if (cmd.t === "turn.start") starts.push(cmd); return true },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: hostId, generation: 1, ownerId }) } }
  const s = await start({ agent, acpDaemon: daemon as never })
  try {
    const c = s.store.create(ownerId, id, "桌面模型")
    const url = CONVERSATIONS + "/" + c.id + "/messages"
    await s.post(url, { clientMessageId: "initial-probe", text: "hello" })
    const first = starts[0]!
    const selection = { model: "native-only", thought: "low" }
    hub.onTurn!(hostId, { t: "turn.state", id: first.id, scope: first.scope, seq: 2, status: "complete", text: "ok", bound: true, selection })
    await s.waitForRun(c.id)
    expect(s.store.get(c.id, ownerId)).toMatchObject(selection)
    const list = await s.get(AGENTS + "/" + id + "/models?directory=1&refresh=1")
    expect(list.json().ids).toEqual(["demo/test", "demo/fast"])
    await s.post(url, { clientMessageId: "followup-probe", text: "continue" })
    expect(starts).toHaveLength(2)
    const next = starts[1]!
    expect(next).toMatchObject({ ...selection, scope: first.scope, required: true })
    hub.onTurn!(hostId, { t: "turn.state", id: next.id, scope: next.scope, seq: 2, status: "failed", text: "", bound: true, error: "acp_model_unavailable" })
    await s.waitForRun(c.id)
    expect(s.store.messages(c.id).at(-1)?.status).toBe("failed")
    expect(starts).toHaveLength(2)
  } finally { await s.close() }
})

it.each(["normal","deleted","expired","changed","unsent"])("跨进程恢复只接受提交前证据且只交接到原队列项 %s", async scenario => {
  const dir = mkdtempSync(path.join(tmpdir(),"employee-activity-"))
  dirs.push(dir)
  const id = "demo", hostId = "host", ownerId = OWNER.id
  const agent = makeAgent(ownerId,{id,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os:"linux"},
    profile:{id,name:id,hostId,ownerId,preset:"codex",cwd:"/tmp"}})
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  const sent:Command[] = []
  const hub = {
    onTurn: undefined as ((node:string,state:import("../src/agent/acp/turn-protocol.js").TurnState)=>void)|undefined,
    nodeStatus:()=>({online:true,hello:{turns:true,ownerTurns:true,employeeTurns:true,employeeChecks:true,activityTurns:true,commandMonitoring:true,turnControl:true,turnRecovery:true}}),
    sendTurn:(_:string,cmd:Command)=>{ sent.push(cmd); return true },
  }
  const daemon = {hub,generation:()=>1,nodes:{byHost:()=>({nodeId:hostId,generation:1,ownerId})}}
  const boot = ()=>start({agent,acpDaemon:daemon as never,store:new DigitalEmployeeStore(path.join(dir,"db"))})
  let now = Date.now()
  vi.spyOn(Date,"now").mockImplementation(()=>now)
  let server = await boot()
  try {
    const cid = await server.createConversation(id)
    await server.post(CONVERSATIONS+"/"+cid+"/messages",{clientMessageId:"long-turn",text:"hello"})
    const url = CONVERSATIONS+"/"+cid
    const first = sent[0]!
    expect(first).toMatchObject({t:"turn.start",generation:1,grantAt:now,recoverable:true})
    const state = { t:"turn.state", id:first.id, scope:first.scope, text:"", generation:1 } as const
    const pending=server.store.pendingTurns()[0]!
    expect(pending.dispatchHash).toMatch(/^[a-f0-9]{64}$/)
    expect(server.store.markDispatch(first.id,"b".repeat(64))).toBe(false)
    const starts=()=>sent.filter(c=>c.t==="turn.start")
    await server.close()
    now+=5000
    server=await boot()
    expect(starts()).toHaveLength(1)
    const ready = {...state,status:"running",queued:true,recovery:"ready",seq:2} as const
    hub.onTurn!(hostId,{...ready,generation:2})
    hub.onTurn!(hostId,{...ready,scope:"d".repeat(64)})
    hub.onTurn!(hostId,{...ready,recovery:"reading"})
    expect(starts()).toHaveLength(1)
    hub.onTurn!(hostId,{...ready,seq:3})
    hub.onTurn!(hostId,{...ready,seq:3})
    expect(starts()).toHaveLength(2)
    expect(starts().at(-1)).toMatchObject({...first,grantAt:now,resumeSeq:3})
    hub.onTurn!(hostId,{...state,status:"running",seq:4})
    if (scenario==="unsent") {
      server.store.finishRun(cid,first.id,"ok","complete")
      server.store.startTurn(cid,"reconstruct","unsent-client",pending)
      await server.close()
      server=await boot()
      expect(starts().at(-1)).toMatchObject({text:"reconstruct",recoverable:true})
      expect(starts()).toHaveLength(3)
      return
    }
    await server.post(url+"/messages",{clientMessageId:"next-001",text:"successor"})
    await server.post(url+"/messages",{clientMessageId:"next-002",text:"different"})
    // Crash after terminal commit, before the in-memory completion callback.
    server.store.finishRun(cid,first.id,"ok","complete",undefined,undefined,true)
    expect(server.store.handoffs()).toHaveLength(1)
    if (scenario==="deleted") await server.patch(url,{removeQueued:"next-001"})
    if (scenario==="expired") now+=24*3600000
    if (scenario==="changed") agent.profile.model="changed"
    await server.close()
    server=await boot()
    expect(server.store.handoffs()).toHaveLength(0)
    expect(starts()).toHaveLength(scenario==="normal"?3:2)
    if (scenario==="normal") expect(starts().at(-1)?.text).toBe("successor")
    hub.onTurn!(hostId,{...state,status:"complete",seq:5,text:"replayed"})
    await server.close()
    server=await boot()
    expect(starts()).toHaveLength(scenario==="normal"?3:2)
    expect(server.store.messages(cid)[1]?.content).toBe("ok")
  } finally {
    await server.close()
    vi.restoreAllMocks()
  }
})

it.each(["codex","zcode","deepseek"] as const)("%s 只允许机主有条件地导入原会话，桌面占用时只接受顺序交接",async preset=>{
  const ownerId = OWNER.id, id = "sync-agent", hostId = "mac"
  const agent = makeAgent(ownerId,{ id,nodeGeneration:1,host:{id:hostId,name:hostId,ownerId,kind:"daemon",os:"macos"},
    profile:{id,name:id,ownerId,hostId,cwd:"/project",preset} })
  const {turnScope} = await import("../src/admin/employee-turns.js")
  const sent:unknown[]=[]
  let terminalRunning = false
  const hub = {
    onSessionReady:undefined as import("../src/agent/acp/daemon-hub.js").DaemonHub["onSessionReady"],
    onDesktopPair:undefined as import("../src/agent/acp/daemon-hub.js").DaemonHub["onDesktopPair"],
    rpc:vi.fn(async()=>({state:"accepted"})),
    sessionOwnership:vi.fn(()=>"desktop"),sessionDetail:()=>({reason:"running",
      ...(preset==="codex" || terminalRunning ? {live:{turn:"a".repeat(64),steer:true,inputs:[{text:"hello",key:"b".repeat(64)}]}} : {})}),
    forgetOwnership:vi.fn(() => { terminalRunning = false }),
    nodeStatus:()=>({online:true,hello:{turns:true,ownerTurns:true,employeeTurns:true,employeeChecks:true,
      desktopLive: terminalRunning ? ["zcode"] : [],
      activityTurns:true,commandMonitoring:true,turnControl:true,turnRecovery:true,sessionOwnership:true,
      codexLive:preset==="codex",sessionSync:true,personalSettings:true,codexSettings:true,desktopSettings:true,sessionGuards:true,
      isolatedSelection:true,sessionControls:true}}),
    sendTurn:(_:string,cmd:unknown)=>{ sent.push(cmd);return true },
  }
  const daemon = {hub,generation:()=>1,nodes:{byHost:()=>({nodeId:hostId,generation:1,ownerId})}}
  const s = await start({agent,acpDaemon:daemon as never})
  try {
    const c=s.store.create(ownerId,id,"collaboration"),scope=turnScope(c,agent)
    const url=CONVERSATIONS+"/"+c.id, configure=url+"/collaboration"
    const enable={enabled:true,revision:null}
    expect((await s.post(configure,enable)).statusCode).toBe(409)
    s.store.bind(c.id,scope)
    expect((await s.post(configure,{...enable,scope})).statusCode).toBe(400)
    expect((await s.post(configure,enable)).statusCode).toBe(200)
    expect((await s.post(configure,enable)).statusCode).toBe(409)
    const {collaboration}= (await s.get(url+"/settings")).json()
    expect(collaboration).toMatchObject({enabled:true,available:true,reason:"running"})
    const cursor={revision:collaboration.revision}
    const pair={id:crypto.randomUUID(),question:"/compact",answer:"text only"}
    hub.onDesktopPair!("other",scope,cursor,pair)
    hub.onDesktopPair!(hostId,scope,{revision:crypto.randomUUID()},pair)
    expect(s.store.messages(c.id)).toHaveLength(0)
    const supplement={mode:"steer",turn:"a".repeat(64),text:"continue",clientMessageId:"live-more"}
    expect((await s.post(url+"/messages",{...supplement,turn:"b".repeat(64)})).statusCode).not.toBe(200)
    expect(hub.rpc).not.toHaveBeenCalled()
    expect((await s.post(url+"/messages",supplement)).statusCode).toBe(preset==="codex" ? 200 : 404)
    if (preset==="codex") expect(hub.rpc).toHaveBeenCalledWith(hostId,"codexSteer",
      expect.objectContaining({...cursor,scope,turn:supplement.turn,request:supplement.clientMessageId}),expect.any(Number))
    expect(s.store.messages(c.id)).toHaveLength(0)
    const ask={text:"wait",clientMessageId:"queued-sync"}
    expect((await s.post(url+"/messages",{...ask,mode:"now"})).statusCode).toBe(409)
    terminalRunning = preset === "zcode"
    for (const r of await Promise.all([s.post(url+"/messages",ask),s.post(url+"/messages",ask)]))
      expect(r.json().queue).toHaveLength(1)
    expect(s.store.handoffs()).toHaveLength(1)
    if (preset === "zcode") {
      const current = (await s.get(url+"/settings")).json().collaboration
      expect(current.live).toMatchObject({ turn: supplement.turn, steer: true, inputs: [{ text: "hello" }] })
      expect((await s.post(url+"/messages",{...supplement, clientMessageId:"after-queue"})).statusCode).toBe(200)
      expect(s.store.queue(c.id)).toEqual([ask])
    }
    // A cached ready indication, even from the correct node, predates this
    // request. A response from a stale consent revision cannot release it.
    hub.onSessionReady!(hostId,scope,cursor,Date.now()-5000)
    hub.onSessionReady!(hostId,scope,{revision:crypto.randomUUID()},Date.now()+1000)
    expect(sent).toEqual([])
    hub.onDesktopPair!(hostId,scope,cursor,pair)
    hub.onDesktopPair!(hostId,scope,cursor,pair)
    expect(s.store.messages(c.id).map(m=>m.content)).toEqual(["/compact","text only"])
    expect((await s.post(configure,{...cursor,enabled:false})).statusCode).toBe(200)
    expect(s.store.handoffs()).toHaveLength(0)
    expect((await s.post(url+"/messages",supplement)).statusCode).not.toBe(200)
    expect(hub.rpc).toHaveBeenCalledTimes(preset==="deepseek" ? 0 : 1)
    expect(s.store.queue(c.id)).toEqual([ask])
    expect(sent).toEqual([])
  } finally {await s.close()}
})

it("共享助手的使用者不能开启机主的原生消息同步", async () => {
  const agent = makeAgent(OWNER.id)
  agent.profile.shared = true
  const s = await start({agent,user:{...OTHER,role:"user"}})
  try {
    const c=s.store.create(OTHER.id,agent.id,"mine")
    s.store.bind(c.id,"scope")
    const url=CONVERSATIONS+"/"+c.id
    expect((await s.post(url+"/collaboration",{enabled:true,revision:null})).statusCode).toBe(404)
    expect((await s.get(url+"/settings")).statusCode).toBe(404)
    expect(s.store.collaboration(c.id)).toBeUndefined()
  } finally {await s.close()}
})

describe("数字员工交付前核验", () => {
  const link = "[下载报告](./reports/result.md)"
  const table = (rows: string, head = "名称") =>
    ["| " + head + " |", "|---|", ...[...rows].map((x) => "| " + x + " |")].join("\n")
  const pair = (a: number, b: number) =>
    "共 " + a + " 个风险\n" + table("甲乙") + "\n\n共 " + b + " 个行动\n" + table("丙丁戊")
  const grouped = "共 5 项\n第一组\n" + table("甲乙") + "\n第二组\n" + table("丙丁戊")
  const send = async (steps: [string, string, string][]) => {
    const f = await start()
    try {
      const id = await f.createConversation()
      for (const [i, [text, draft, expected]] of steps.entries()) {
        f.connection.script = async () => ({ text: draft, stopReason: "end_turn" })
        const payload = { clientMessageId: "cmid-verified-" + i, text }
        const url = CONVERSATIONS + "/" + id + "/messages"
        await f.post(url, payload)
        await f.waitForRun(id)
        await f.post(url, payload)
        const messages = f.store.messages(id)
        expect(messages).toHaveLength((i + 1) * 2)
        expect(messages.at(-1)).toMatchObject({ status: "complete", content: expected })
        const replies = f.store
          .events(id, 0)
          .filter(
            (e) =>
              e.type === "message" &&
              (e.payload as { id: string }).id === messages.at(-1)!.id &&
              (e.payload as { status: string }).status === "complete",
          )
        expect(replies.map((e) => (e.payload as { content: string }).content)).toEqual([expected])
      }
    } finally {
      await f.close()
    }
  }
  it.each([
    [5, 3],
    [2, 4],
    [2, 3],
  ])("OPS-403CD68723026187 同表头独立完整清单只改错误段 %i/%i", async (a, b) => {
    await send([["完整列出风险和行动", pair(a, b), pair(2, 3)]])
  })
  it("OPS-403CD68723026187 完整清单核算跨表总数和连续编号，保留正文与换行", async () => {
    await send([
      ["汇总清单", grouped.replace("5", "3"), grouped],
      ["列出可用工具", "目前共有 3 个工具\r\n1. 甲\r\n2. 乙", "目前共有 2 个工具\r\n1. 甲\r\n2. 乙"],
    ])
  })
  it("OPS-403CD68723026187 明确更正上一轮时列出原数与新数，不跨会话补数据", async () => {
    const f = await start()
    try {
      const id = await f.createConversation()
      f.store.addMessage(id, "assistant", "共 3 项\n1. 甲\n2. 乙", "complete")
      f.connection.script = async () => ({ text: "共 2 项。", stopReason: "end_turn" })
      await f.post(CONVERSATIONS + "/" + id + "/messages", {
        clientMessageId: "correct-prior-1",
        text: "请更正上次清单的总数",
      })
      await f.waitForRun(id)
      expect(f.store.messages(id).at(-1)?.content).toBe("原报 3 项，更正为 2 项。")
      const other = await f.createConversation()
      await f.post(CONVERSATIONS + "/" + other + "/messages", {
        clientMessageId: "correct-prior-2",
        text: "请更正上次清单的总数",
      })
      await f.waitForRun(other)
      expect(f.store.messages(other).at(-1)?.content).toBe("共 2 项。")
    } finally {
      await f.close()
    }
  })
  it("OPS-403CD68723026187 保留部分清单、引用、不同口径、分组小计和原始内容", async () => {
    const ambiguous = [
      "共 5 个风险，仅列部分示例\n" + table("甲乙"),
      grouped.replace("第二组", "第二组小计共 2 项"),
      "共 3 个风险\n" + table("甲乙") + "\n" + table("丙丁", "属性"),
      "共 4 项\n1. 甲\n3. 丙",
      "共有 10 名成员，选出以下代表\n1. 甲\n2. 乙",
      "共 4 项\n1. 甲\n2. 乙\n……",
    ]
    await send([
      ...ambiguous.map((s) => ["汇总清单", s, s] as [string, string, string]),
      ["只列前两项", pair(4, 4), pair(4, 4)],
      ["原样转录", pair(4, 4), pair(4, 4)],
    ])
  })
  it("OPS-861152EE6D4B9C15 按当轮行序保留摘要和链接，下一轮只回复一行时去掉遗留下载行", async () => {
    await send([
      ["第一行写摘要，第二行只放下载链接", "已更新\n\n" + link, "已更新\n" + link],
      ["仅回复一行修改内容", "已修改标题\n\n" + link, "已修改标题"],
      ["仅回复一行下载链接", "下载地址如下：\n\n" + link, link],
    ])
  })
  it("OPS-861152EE6D4B9C15 一行保留正文信息，不把依据计入字数，不伪造标识或截断数据", async () => {
    const uuid = "f71f3252-7369-46cd-b9b7-cb632d901b24"
    await send([
      ["只回复一行", "已核实。\n\n等待回执。", "已核实。 等待回执。"],
      ["只回复一行，小写 UUID v4，格式为名称|加标识", "报告|" + uuid.toUpperCase(), "报告|" + uuid],
      [
        "保留原 UUID，末尾用竖线追加12位小写十六进制，仅回复一行",
        "报告|" + uuid + "|123ABC456DEF",
        "报告|" + uuid + "|123abc456def",
      ],
      ["正文不超过4字，只写一句，另列依据", "已核实。\n依据：本地模拟回执", "已核实。\n依据：本地模拟回执"],
    ])
  })
  it("OPS-861152EE6D4B9C15 正文按限字限句核验，不删除依据或截断业务事实", async () => {
    await send([
      [
        "正文不超过4字，只写一句，另列依据",
        "正文：已核实。\n依据：已核实原始受理回执",
        "已核实。\n依据：已核实原始受理回执",
      ],
      [
        "正文限12字，只写一句，另列依据",
        "收到。待核实。\n依据：工单回执。",
        "收到，待核实。\n依据：工单回执。",
      ],
      ["第一行写摘要，第二行只放下载链接", "已更新\n\n下载链接：" + link, "已更新\n" + link],
      ["只回复一行，含下载链接", "新交付\n" + link, "新交付 " + link],
      ["不要只返回一行，保留空行", "进度\n\n待核实", "进度\n\n待核实"],
    ])
  })
  it("OPS-861152EE6D4B9C15 自由表达、否定要求、代码块和多行表格不裁剪", async () => {
    const free = "说明\n\n" + link
    await send([
      ["解释一下", free, free],
      ["不要只回复一行", free, free],
      ["只回复一行", pair(2, 3), pair(2, 3)],
      ["仅回复一行", "~~~\na\nb\n~~~", "~~~\na\nb\n~~~"],
    ])
  })
})

it.each(["codex", "deepseek", "zcode"] as const)("%s 新绑定自动同步，旧绑定等待本机核验，关闭后迟到回执不能重开", async preset => {
  const flag = preset === "codex" ? "codexAutoSync" : "desktopAutoSync"
  const ownerId = OWNER.id, id = "auto-codex", hostId = "mac"
  const agent = makeAgent(ownerId, { id, nodeGeneration: 1, host: { id: hostId, name: hostId, ownerId, kind: "daemon", os: "macos" },
    profile: { id, name: id, ownerId, hostId, cwd: "/project", preset } })
  const { turnScope } = await import("../src/admin/employee-turns.js")
  type Hub = import("../src/agent/acp/daemon-hub.js").DaemonHub
  type Command = import("../src/agent/acp/turn-protocol.js").TurnCommand
  const sent: Command[] = []
  const hello = { turns: true, ownerTurns: true, employeeTurns: true, employeeChecks: true, activityTurns: true,
    commandMonitoring: true, turnControl: true, turnRecovery: true, sessionOwnership: true, codexLive: true,
    desktopSettings:true, desktopLive:["deepseek","zcode"], codexAutoSync: true, sessionSync: true, personalSettings: true, codexSettings: true, sessionGuards: true,
    isolatedSelection: true, sessionControls: true }
  const hub = {
    onCodexAligned: undefined as Hub["onCodexAligned"], onTurn: undefined as Hub["onTurn"],
    sessionOwnership: vi.fn((_:string, _query:unknown) => "ready"), sessionDetail: () => ({}), forgetOwnership: vi.fn(),
    nodeStatus: () => ({ online: true, hello }),
    sendTurn: (_:string, cmd:Command) => { sent.push(cmd); return true },
  }
  const daemon = { hub, generation: () => 1, nodes: { byHost: () => ({ nodeId: hostId, generation: 1, ownerId }) } }
  const s = await start({ agent, acpDaemon: daemon as never })
  try {
    const cid = await s.createConversation(id)
    await s.post(CONVERSATIONS + "/" + cid + "/messages", { clientMessageId: "first-sync", text: "hello" })
    const first = sent[0]!
    expect(first).toMatchObject({ t: "turn.start", [flag]: true, required: false })
    hub.onTurn!(hostId, { t: "turn.state", id: first.id, scope: first.scope, seq: 2, status: "complete",
      text: "ok", bound: true, generation: 1, [flag]: true })
    await s.waitForRun(cid)
    expect(s.store.collaboration(cid)?.enabled).toBe(true)
    const old = s.store.create(ownerId, id, "original")
    const scope = turnScope(old, agent), url = CONVERSATIONS + "/" + old.id
    s.store.bind(old.id, scope)
    const read = async () => (await s.get(url + "/settings")).json().collaboration
    expect((await read()).enabled).toBe(false)
    expect(hub.sessionOwnership.mock.lastCall?.[1]).toMatchObject({ align: true })
    expect(hub.sessionOwnership.mock.lastCall?.[1]).not.toHaveProperty("mirror")
    hub.onCodexAligned!("another-host", scope)
    expect(s.store.collaboration(old.id)).toBeUndefined()
    hello.desktopLive = []
    hello.codexAutoSync = false
    hub.onCodexAligned!(hostId, scope)
    expect((await read()).enabled).toBe(false)
    expect(hub.sessionOwnership.mock.lastCall?.[1]).not.toHaveProperty("align")
    hello.desktopLive = ["deepseek","zcode"]
    hello.codexAutoSync = true
    hub.onCodexAligned!(hostId, scope)
    const sync = await read()
    expect(sync).toMatchObject({ enabled: true, realtime: true })
    expect((await s.post(url + "/collaboration", { enabled: false, revision: sync.revision })).statusCode).toBe(200)
    hub.onCodexAligned!(hostId, scope)
    expect((await read()).enabled).toBe(false)
    expect(hub.sessionOwnership.mock.lastCall?.[1]).not.toHaveProperty("align")
    expect((await s.post(url + "/collaboration", { enabled: true, revision: (await read()).revision })).statusCode).toBe(200)
  } finally { await s.close() }
})
