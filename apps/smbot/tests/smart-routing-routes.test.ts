/**
 * 智能路由接口：管理面（真实 registerAdminRoutes 装配 + Cookie 会话）与外部 Webhook 入站。
 * 覆盖：匿名/仅 Bearer/他人资源的拒绝口径、规则与密钥的归属、revision 冲突、
 * 入站鉴权与限流口径、幂等与内容冲突、执行记录与待办的属主隔离。
 */
import Fastify from "fastify"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, hashPassword, SESSION_COOKIE, USERS_FILE, type AuthUser } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import type { ManagedAgent } from "../src/agent/acp/registry.js"
import { ConfigLoader } from "../src/config/loader.js"
import { projectService } from "../src/admin/projects.js"
import { runtimeDataPath, CONFIG_DIR_NAME } from "../src/paths.js"
import type { RoutingExecutorInput } from "../src/smart-routing/executor.js"
import { ADMIN_PATH, INGEST_PATH, type RoutingRule } from "../src/smart-routing/models.js"
import { registerSmartRoutingIngest } from "../src/smart-routing/routes.js"
import { createSmartRoutingRuntime, type SmartRoutingRuntime } from "../src/smart-routing/runtime.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"

const TOKEN = "synthetic-shared-admin-bearer"
const OWNER: AuthUser = { id: 11, username: "srowner11", role: "user", mustChangePassword: false, displayName: "路由所有者" }
const OTHER: AuthUser = { id: 22, username: "srother22", role: "user", mustChangePassword: false, displayName: "另一个账号" }
const dirs: string[] = []
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeAgent(ownerId: number, patch: Partial<ManagedAgent> = {}): ManagedAgent {
  return {
    id: `agent-${ownerId}`, name: `助手${ownerId}`, ownerId, offline: false, nodeGeneration: 1, fingerprint: `fp-${ownerId}`,
    profile: { preset: "通用" } as never, host: { id: `host-${ownerId}`, ownerId } as never,
    ...patch,
  }
}

const rule = (patch: Partial<RoutingRule> = {}): RoutingRule => ({
  id: randomUUID(), name: "检查新工单", enabled: true, source: "tickets", eventType: "", keyword: "",
  agentId: `agent-${OWNER.id}`, attention: "needed", ...patch,
})

const event = (patch: Record<string, unknown> = {}) => ({ event_id: "ticket-17", source: "tickets", type: "created", title: "待跟进", ...patch })

async function start(outcome?: (input: RoutingExecutorInput) => object,tracked=false) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-smart-routing-routes-"))
  dirs.push(base)
  const configDir = path.join(base, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ bot_display_name: "测试机器人", access_policy: emptyAccessPolicy() }), "utf8")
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
  const store = new SmartRoutingStore(null)
  const agents = new Map([makeAgent(OWNER.id), makeAgent(OTHER.id), makeAgent(OWNER.id, { id: "agent-off", offline: true })].map(agent => [agent.id, agent]))
  const calls: RoutingExecutorInput[] = []
  const runtime: SmartRoutingRuntime = createSmartRoutingRuntime(store, {
    projects:tracked?projectService(auth,runtimeDataPath(base,"projects","isolated")):undefined,
    registry: { catalog: () => ({ status: "ready" as const, agents }), open: () => { throw new Error("测试里不应打开真实连接") } },
    executor: {
      async run(input) {
        calls.push(input)
        if (input.prompt.startsWith("事件处理策略优化")) return { text: JSON.stringify({ principles: "先调查，涉及费用须本人确认。" }) }
        if (input.prompt.startsWith("智能路由规则草稿")) {
          const { id, enabled, ...fields } = rule({ keyword:"投诉" })
          return {text:JSON.stringify({rule:{...fields,instruction:"分析",completion:"列出原因"},note:"明确条件"})}
        }
        if (input.prompt.startsWith("智能路由超级助手")) return { text:JSON.stringify({ action:"handle", reason:"投诉", instruction:"分析原因" }) }
        return { text: JSON.stringify(outcome?.(input) ?? { status: "needs_attention", summary: "需要选值班人", options: ["今天"] }) }
      },
    },
  })
  const app = Fastify({ logger: false })
  await registerAdminRoutes(app, {
    baseDir: base, loader, token: TOKEN,
    ports: { host: "127.0.0.1", callback: 4181, admin: 4182, ui: 3111, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
    hostDiagnostics: false, auth, env: {}, accessPolicy: () => loader.accessPolicy(), smartRouting: runtime,
  })
  const ingest = Fastify({ logger: false })
  registerSmartRoutingIngest(ingest, { auth }, runtime)
  closers.push(async () => { await runtime.close(); store.close(); await app.close(); await ingest.close() })

  const login = async (account: AuthUser) => {
    const result = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: account.username, password: `pw-${account.id}` } })
    expect(result.statusCode).toBe(200)
    const session = result.cookies.find(item => item.name === SESSION_COOKIE)
    return { cookie: `${SESSION_COOKIE}=${session!.value}` }
  }
  const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, headers: Record<string, string>, payload?: object) =>
    app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) })
  const send = (token: string | null, payload: object) =>
    ingest.inject({ method: "POST", url: INGEST_PATH, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })

  /** 等某条执行记录结束（页面与测试都靠状态判断，而不是靠时间猜）。 */
  const settled = async (headers: Record<string, string>, id: string) => {
    for (let round = 0; round < 400; round += 1) {
      const run = (await call("GET", `${ADMIN_PATH}/runs/${id}`, headers)).json().run as { status: string }
      if (run.status !== "accepted" && run.status !== "running") return run
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error("执行记录没有在预期时间内结束")
  }

  /** 走一遍「保存规则 → 启用 → 签发密钥」，返回密钥明文。 */
  const ready = async (headers: Record<string, string>, rules: RoutingRule[] = [rule()]) => {
    const view = (await call("GET", ADMIN_PATH, headers)).json()
    expect((await call("PUT", `${ADMIN_PATH}/rules`, headers, { rules, revision: view.revision })).statusCode).toBe(200)
    const current = (await call("GET", ADMIN_PATH, headers)).json()
    expect((await call("PUT", `${ADMIN_PATH}/settings`, headers, { enabled: true, revision: current.revision })).statusCode).toBe(200)
    const created = await call("POST", `${ADMIN_PATH}/keys`, headers, { name: "值班系统" })
    expect(created.statusCode).toBe(201)
    return created.json().token as string
  }

  return { app, ingest, store, runtime, auth, calls, login, call, send, settled, ready }
}

describe("智能路由管理面：身份与归属", () => {
  it("匿名 401；只有全局 Bearer 没有账号身份，403", async () => {
    const w = await start()
    expect((await w.call("GET", ADMIN_PATH, {})).statusCode).toBe(401)
    const bearer = { authorization: `Bearer ${TOKEN}` }
    expect((await w.call("GET", ADMIN_PATH, bearer)).json()).toMatchObject({ ok: false, code: "session_required" })
    expect((await w.call("PUT", `${ADMIN_PATH}/rules`, bearer, { rules: [], revision: "a".repeat(64) })).statusCode).toBe(403)
  })

  it("登录后只看得到自己的助手、密钥与记录", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const other = await w.login(OTHER)
    const view = (await w.call("GET", ADMIN_PATH, owner)).json()
    expect(view).toMatchObject({ enabled: false, rules: [], keys: [], endpoint: INGEST_PATH, pendingCount: 0 })
    expect(view.agents.map((agent: { id: string }) => agent.id)).toEqual([`agent-${OWNER.id}`])
    expect((await w.call("GET", ADMIN_PATH, other)).json().agents.map((agent: { id: string }) => agent.id)).toEqual([`agent-${OTHER.id}`])
  })

  it("规则只能选本人已启用的助手，且至少要有一个条件", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const { revision } = (await w.call("GET", ADMIN_PATH, owner)).json()
    for (const invalid of [rule({ agentId: `agent-${OTHER.id}` }), rule({ agentId: "agent-off" }), rule({ source: "", keyword: "" })]) {
      const result = await w.call("PUT", `${ADMIN_PATH}/rules`, owner, { rules: [invalid], revision })
      expect(result.statusCode).toBe(400)
      expect(result.json().error).not.toContain(invalid.agentId)
    }
    expect((await w.call("GET", ADMIN_PATH, owner)).json().rules).toEqual([])
  })

  it("保存规则带 revision：并发保存返回 409，不覆盖", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const first = (await w.call("GET", ADMIN_PATH, owner)).json()
    const saved = await w.call("PUT", `${ADMIN_PATH}/rules`, owner, { rules: [rule()], revision: first.revision })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().revision).not.toBe(first.revision)
    const stale = await w.call("PUT", `${ADMIN_PATH}/rules`, owner, { rules: [], revision: first.revision })
    expect(stale.statusCode).toBe(409)
    expect((await w.call("GET", ADMIN_PATH, owner)).json().rules).toHaveLength(1)
  })

  it("通道密钥仅本人按需查看，列表不含明文；轮换、撤销及过期版本受限", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const other = await w.login(OTHER)
    const created = await w.call("POST", `${ADMIN_PATH}/keys`, owner, { name: "值班系统" })
    expect(created.statusCode).toBe(201)
    const { key, token } = created.json()
    expect(token.startsWith("smrt_")).toBe(true)
    const listed = (await w.call("GET", ADMIN_PATH, owner)).json().keys
    expect(listed).toEqual([expect.objectContaining({ id: key.id, name: "值班系统", active: true })])
    expect(JSON.stringify(listed)).not.toContain(token)
    const path = `${ADMIN_PATH}/channels/${key.id}`
    const view = (headers:Record<string,string>, revision=0) => w.call("POST", path+"/reveal", headers, {revision})
    const revealed = await view(owner)
    expect(revealed.statusCode).toBe(200)
    expect(revealed.headers["cache-control"]).toContain("no-store")
    expect(revealed.json().token === token).toBe(true)
    expect((await view(other)).statusCode).toBe(404)
    expect((await view({...owner, origin:"https://wrong.invalid"})).statusCode).toBe(403)
    expect((await view({authorization:"Bearer "+TOKEN})).statusCode).toBe(403)
    const next = (await w.call("POST", path+"/rotate", owner, {revision:0})).json()
    expect((await view(owner)).statusCode).toBe(409)
    expect((await view(owner,1)).json().token === next.token).toBe(true)
    expect(next.token !== token).toBe(true)
    expect((await w.call("DELETE", `${ADMIN_PATH}/keys/${key.id}`, other)).statusCode).toBe(404)
    expect((await w.call("DELETE", `${ADMIN_PATH}/keys/${key.id}`, owner)).statusCode).toBe(200)
    expect((await view(owner,1)).statusCode).toBe(404)
    expect((await w.call("GET", ADMIN_PATH, owner)).json().keys).toEqual([])
  })
})

describe("智能路由入站：Webhook", () => {
  it("没有密钥、密钥无效或已撤销一律 401，且不回显密钥", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const token = await w.ready(owner)
    expect((await w.send(null, event())).statusCode).toBe(401)
    const wrong = await w.send("smrt_not-a-real-key", event())
    expect(wrong.statusCode).toBe(401)
    expect(JSON.stringify(wrong.json())).not.toContain("smrt_")
    const key = (await w.call("GET", ADMIN_PATH, owner)).json().keys[0]
    await w.call("DELETE", `${ADMIN_PATH}/keys/${key.id}`, owner)
    expect((await w.send(token, event())).statusCode).toBe(401)
    expect(w.calls).toHaveLength(0)
  })

  it("改密后旧密钥失效：凭据版本一变就拒绝，不等撤销", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const token = await w.ready(owner)
    expect((await w.send(token, event())).statusCode).toBe(202)
    expect(w.auth.changePassword(OWNER.id, `pw-${OWNER.id}`, "new-password-11")).toBe("ok")
    expect((await w.send(token, event({ event_id: "ticket-18" }))).statusCode).toBe(401)
  })

  it("事件格式错误、超大或夹带属主/助手字段一律拒绝，不进入规则", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const token = await w.ready(owner)
    for (const invalid of [event({ ownerId: OWNER.id }), event({ agentId: `agent-${OWNER.id}` }), event({ url: "javascript:alert(1)" }), { ...event(), title: "" }]) {
      expect((await w.send(token, invalid)).statusCode).toBe(400)
    }
    const oversized = await w.ingest.inject({
      method: "POST", url: INGEST_PATH, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify(event({ body: "a".repeat(40_000) })),
    })
    expect(oversized.statusCode).toBe(413)
    expect(w.calls).toHaveLength(0)
    expect((await w.call("GET", `${ADMIN_PATH}/runs`, owner)).json().total).toBe(0)
  })

  it("受理后立即返回 202；同一事件重复到达不重复执行，内容变化返回 409", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const token = await w.ready(owner)
    const first = await w.send(token, event({ body: "需要 review" }))
    expect(first.statusCode).toBe(202)
    expect(first.json().run).toMatchObject({ status: "accepted", replayed: false })
    const again = await w.send(token, event({ body: "需要 review" }))
    expect(again.json().run).toMatchObject({ id: first.json().run.id, replayed: true })
    expect((await w.send(token, event({ body: "改过的正文" }))).statusCode).toBe(409)
    await w.settled(owner, first.json().run.id)
    expect(w.calls).toHaveLength(1)
  })

  it("未启用或没有规则命中时留下可解释的记录，不启动助手", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const first = (await w.call("GET", ADMIN_PATH, owner)).json()
    await w.call("PUT", `${ADMIN_PATH}/rules`, owner, { rules: [rule({ source: "other" })], revision: first.revision })
    const token = (await w.call("POST", `${ADMIN_PATH}/keys`, owner, { name: "值班系统" })).json().token

    // 已启用但没有规则命中。
    const enabled = (await w.call("GET", ADMIN_PATH, owner)).json()
    await w.call("PUT", `${ADMIN_PATH}/settings`, owner, { enabled: true, revision: enabled.revision })
    const unmatched = await w.send(token, event())
    expect(unmatched.json().run.status).toBe("ignored")
    expect(await w.settled(owner, unmatched.json().run.id)).toMatchObject({ status: "ignored", reason: "没有规则命中这条事件" })

    // 暂停后即使有规则也不执行。
    const current = (await w.call("GET", ADMIN_PATH, owner)).json()
    await w.call("PUT", `${ADMIN_PATH}/settings`, owner, { enabled: false, revision: current.revision })
    const paused = await w.send(token, event({ event_id: "ticket-18" }))
    expect(await w.settled(owner, paused.json().run.id)).toMatchObject({ status: "ignored", reason: "智能路由已暂停，未执行" })
    expect(w.calls).toHaveLength(0)
  })

  it("同一把密钥限流：超过每分钟上限返回 429，不执行", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const token = await w.ready(owner)
    for (let i = 0; i < 20; i += 1) expect((await w.send(token, event({ event_id: `ticket-${i}` }))).statusCode).toBe(202)
    const limited = await w.send(token, event({ event_id: "ticket-21" }))
    expect(limited.statusCode).toBe(429)
    expect(w.calls.length).toBeLessThanOrEqual(20)
  })
})

describe("智能路由执行记录与待办", () => {
  it("记录与待办按属主隔离；正文只在详情里出现，处理后待办清零", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const other = await w.login(OTHER)
    const token = await w.ready(owner)
    const accepted = await w.send(token, event({ body: "需要 review 的正文" }))
    const id = accepted.json().run.id
    const run = await w.settled(owner, id)
    expect(run).toMatchObject({ status: "completed", result: "需要选值班人", agentName: `助手${OWNER.id}`, rule: { name: "检查新工单" } })

    const list = (await w.call("GET", `${ADMIN_PATH}/runs`, owner)).json()
    expect(list.total).toBe(1)
    expect(list.items[0].body).toBeUndefined()
    expect((await w.call("GET", `${ADMIN_PATH}/runs/${id}`, owner)).json().run.body).toBe("需要 review 的正文")
    expect((await w.call("GET", `${ADMIN_PATH}/runs/${id}`, other)).statusCode).toBe(404)
    expect((await w.call("GET", `${ADMIN_PATH}/runs`, other)).json().total).toBe(0)

    const attention = (await w.call("GET", `${ADMIN_PATH}/attention`, owner)).json()
    expect(attention.items).toEqual([expect.objectContaining({ runId: id, title: "检查新工单：待跟进", summary: "需要选值班人", options: ["今天"] })])
    expect((await w.call("GET", `${ADMIN_PATH}/attention/count`, owner)).json().pendingCount).toBe(1)
    expect((await w.call("GET", ADMIN_PATH, owner)).json().pendingCount).toBe(1)

    const item = attention.items[0]
    expect((await w.call("PATCH", `${ADMIN_PATH}/attention/${item.id}`, other, { status: "handled" })).statusCode).toBe(404)
    expect((await w.call("PATCH", `${ADMIN_PATH}/attention/${item.id}`, owner, { status: "handled" })).json()).toEqual({ ok: true })
    expect((await w.call("GET", `${ADMIN_PATH}/attention/count`, owner)).json().pendingCount).toBe(0)
    expect((await w.call("PATCH", `${ADMIN_PATH}/attention/${item.id}`, owner, { status: "ignored" })).statusCode).toBe(404)
  })

  it("运行库不可用时入站一律 503，不放行任何事件；平台其余接口照常", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const unavailable = Fastify({ logger: false })
    registerSmartRoutingIngest(unavailable, { auth: new AuthService({ dir: path.join(dirs[0]!, CONFIG_DIR_NAME), env: {} }) }, null)
    closers.push(async () => { await unavailable.close() })
    const result = await unavailable.inject({ method: "POST", url: INGEST_PATH, headers: { authorization: "Bearer smrt_whatever" }, payload: event() })
    expect(result.statusCode).toBe(503)
    expect(result.json()).toMatchObject({ ok: false, code: "routing_unavailable" })
    expect((await w.call("GET", ADMIN_PATH, owner)).statusCode).toBe(200)
  })
})

describe("事项续办", () => {
  it("项目关联复核事项版本和归属，重复确认只建一次，进度从项目读取", async () => {
    const w = await start()
    const owner = await w.login(OWNER), other = await w.login(OTHER)
    const token = await w.ready(owner, [rule()])
    const first = await w.send(token, event({ thread_id: "INC-17", body: "个人消息不写入项目" }))
    await w.settled(owner, first.json().run.id)
    const item = w.store.items.list(OWNER.id, 1).items[0]!
    const url = ADMIN_PATH + "/items/" + item.id
    const body = { updatedAt: item.updatedAt, eventCount: item.eventCount, target: {
      name: "客户验收", title: "整体复测", description: "本人确认的摘要", due: "",
    } }
    const link = (payload: object) => w.call("POST", url + "/task", owner, payload)
    expect((await w.call("POST", url + "/task", other, body)).statusCode).toBe(404)
    expect((await link({ ...body, updatedAt: 0 })).statusCode).toBe(409)
    expect((await Promise.all([link(body), link(body)])).map(r => r.statusCode)).toEqual([200,200])
    const projects = "/api/admin/projects"
    const space = (await w.call("GET", projects, owner)).json()
    expect(space.projects).toHaveLength(1)
    expect(space.projects[0].tasks).toHaveLength(1)
    expect(JSON.stringify(space)).not.toContain("个人消息")
    const task = space.projects[0].tasks[0]
    expect((await link({ ...body, target:{ ...body.target, title:"另一个" } })).statusCode).toBe(409)
    expect((await w.call("GET", projects, other)).json().projects).toEqual([])
    expect((await w.call("PATCH", projects + "/tasks/" + task.id + "/progress", owner, {revision:task.revision, progress:70})).statusCode).toBe(200)
    expect((await w.call("GET", url, owner)).json().projectTask).toMatchObject({taskId:task.id,progress:70})
    expect((await w.call("GET", ADMIN_PATH + "/items?tasks=1", owner)).json().items[0].task.progress).toBe(70)
    const target = { projectId:space.projects[0].id, projectRevision:space.projects[0].revision, taskId:task.id, taskRevision:task.revision }
    const second = await w.send(token, event({ event_id:"two", thread_id:"INC-18" }))
    await w.settled(owner, second.json().run.id)
    const next = w.store.items.list(OWNER.id, 1).items.find(i => i.threadId === "INC-18")!
    const attach = (taskRevision: number) => w.call("POST", ADMIN_PATH + "/items/" + next.id + "/task", owner, {
      updatedAt:next.updatedAt, eventCount:next.eventCount, target:{...target, taskRevision},
    })
    expect((await attach(task.revision)).statusCode).toBe(409)
    expect((await attach(task.revision + 1)).statusCode).toBe(200)
    expect((await w.call("GET", projects, owner)).json().projects[0].tasks).toHaveLength(1)
    const secondKey = await w.ready(other, [rule({agentId:"agent-22"})])
    const foreign = await w.send(secondKey, event({event_id:"foreign"}))
    await w.settled(other,foreign.json().run.id)
    const own = w.store.items.list(OTHER.id,1).items[0]!
    expect((await w.call("POST", ADMIN_PATH + "/items/" + own.id + "/task", other, {
      updatedAt:own.updatedAt, eventCount:own.eventCount, target:{...target,taskRevision:task.revision + 1},
    })).statusCode).toBe(409)
  })

  it("同一工单在待决期间只补上下文，答案仅本人可提交一次，新一轮收到最新消息和决定", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const other = await w.login(OTHER)
    const token = await w.ready(owner, [rule({ instruction: "提出建议", completion: "列出依据" })])
    const first = await w.send(token, event({ thread_id: "INC-17" }))
    await w.settled(owner, first.json().run.id)
    const update = event({ thread_id: "INC-17", event_id: "ticket-18", body: "网络已恢复" })
    await w.send(token, update)
    const card = (await w.call("GET", `${ADMIN_PATH}/attention`, owner)).json().items[0]
    expect(card.itemId).toBeTruthy()
    const path = `${ADMIN_PATH}/items/${card.itemId}`
    const answer = `${ADMIN_PATH}/attention/${card.id}/answer`
    expect((await w.call("GET", path, other)).statusCode).toBe(404)
    expect((await w.call("GET", `${ADMIN_PATH}/items`, other)).json()).toMatchObject({
      total: 0, overview: { all: 0, sources: [], nextWakeAt: null, recent: [], hours: [], messages: 0 },
    })
    expect((await w.call("GET", `${ADMIN_PATH}/items?filter=decision`, owner)).json()).toMatchObject({
      total: 1, overview: { intake: { received: 2, sources: 1 }, all: 1, messages: 2, hours: [{ decision: 1 }], counts: { decision: 1 }, sources: [{ source: "tickets", count: 1 }] },
    })
    expect((await w.call("GET", `${ADMIN_PATH}/items?search=unmatched`, owner)).json()).toMatchObject({ total: 0, overview: { all: 1 } })
    expect((await w.call("GET", `${ADMIN_PATH}/items?search=${"a".repeat(101)}`, owner)).statusCode).toBe(400)
    expect((await w.call("GET", `${ADMIN_PATH}/items?filter=completed`, owner)).json()).toMatchObject({
      items: [], total: 0, overview: { all: 1 },
    })
    for (const filter of ["unknown", "blocked&filter=completed"]) {
      expect((await w.call("GET", `${ADMIN_PATH}/items?filter=${filter}`, owner)).statusCode).toBe(400)
    }
    expect((await w.call("POST", answer, other, {answer:"今天"})).statusCode).toBe(404)
    expect((await w.call("POST", answer, owner, {answer:"  "})).statusCode).toBe(400)
    expect((await w.call("GET", path, owner)).json()).toMatchObject({
      item: { eventCount: 2, status: "decision" }, decision: card,
    })
    expect(w.calls).toHaveLength(1)
    const responses = await Promise.all(["今天","今天"].map(value => w.call("POST", answer, owner, {answer:value})))
    expect(responses.map(r => r.statusCode).sort()).toEqual([200,200])
    expect(w.calls).toHaveLength(2)
    expect(w.calls[1]!.prompt).toContain('"kind":"answer","text":"今天"')
    expect(w.calls[1]!.prompt).toContain("网络已恢复")
    const detail = (await w.call("GET", path, owner)).json()
    expect(detail.decision.id).not.toBe(card.id)
    expect(detail.decision).toEqual((await w.call("GET", ADMIN_PATH + "/attention", owner)).json().items[0])
    expect(detail.history.map((h:{kind:string}) => h.kind)).toEqual(["event","result","event","answer","result"])
    expect((await w.call("POST", path+"/close", other, {updatedAt:detail.item.updatedAt})).statusCode).toBe(409)
    expect((await w.call("POST", path+"/close", owner, {updatedAt:0})).statusCode).toBe(409)
    expect((await w.call("POST", path+"/close", owner, {updatedAt:detail.item.updatedAt})).statusCode).toBe(200)
    expect(w.store.pendingCount(OWNER.id)).toBe(0)
    expect((await w.send(token, update)).json().run.replayed).toBe(true)
    expect(w.calls).toHaveLength(2)
  })

  it("事项列表只为本人当前具有待办的行提供办理操作", async () => {
    const w = await start()
    const owner = await w.login(OWNER)
    const other = await w.login(OTHER)
    const token = await w.ready(owner, [
      rule({ eventType: "created" }),
      rule({ eventType: "quiet", attention: "silent" }),
    ])
    for (const [event_id, type] of [["actionable", "created"], ["record-only", "quiet"]]) {
      const result = await w.send(token, event({ event_id, type, title: event_id }))
      await w.settled(owner, result.json().run.id)
    }
    const path = ADMIN_PATH + "/items"
    const list = (await w.call("GET", path, owner)).json()
    expect(list.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "actionable", status: "decision", hasAttention: true }),
      expect.objectContaining({ title: "record-only", status: "decision", hasAttention: true }),
    ]))
    const row = list.items.find((item: { title: string }) => item.title === "actionable")
    const detail = (await w.call("GET", path + "/" + row.id, owner)).json()
    expect(detail.decision).toMatchObject({ itemId: row.id })
    expect((await w.call("GET", path + "/" + row.id, other)).statusCode).toBe(404)
    await w.call("PATCH", ADMIN_PATH + "/attention/" + detail.decision.id, owner, { status: "handled" })
    expect((await w.call("GET", path, owner)).json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: row.id, status: "closed", hasAttention: false }),
    ]))
  })

  it("为本人显示可核对的决策材料，按当前卡片记录批准范围", async () => {
    const quote = "初测有两组关系查询失败"
    const brief = {
      question: "是否启动图数据库隔离验证？", background: "记忆检索出现遗漏。", analysis: "研发已复现多跳关系查询失败。",
      whyYou: "需你确认验证投入。", defer: "暂缓会延后复测结论。", recommendation: "先在隔离环境验证收益。", recommended: 0,
      evidence: [quote],
      options: [
        { label: "隔离验证", benefit: "可验证收益", tradeoff: "需投入测试工时", scope: "只用合成数据验证，不迁移现有库" },
        { label: "维持现状", benefit: "无需额外环境", tradeoff: "关系查询问题仍待解决", scope: "记录问题，继续使用现有库" },
      ],
    }
    const w = await start(({ prompt }) => prompt.includes("本次决定范围")
      ? { status: "completed", summary: "已整理验证清单" }
      : { status: "needs_attention", summary: "验证投入待定", brief })
    const owner = await w.login(OWNER)
    const other = await w.login(OTHER)
    const token = await w.ready(owner, [rule()])
    const receive = async (patch: Record<string, unknown>) => {
      const run = (await w.send(token, event(patch))).json().run
      await w.settled(owner, run.id)
      return (await w.call("GET", ADMIN_PATH + "/attention", owner)).json().items.find((item: { runId: string }) => item.runId === run.id)
    }
    const expired = await receive({ event_id: "first", thread_id: "memory-1", body: quote })
    expect(expired.brief).toMatchObject({ ...brief, evidence: [{ quote, kind: "event", at: expect.any(Number) }], unverified: false })
    const expiredPath = `${ADMIN_PATH}/attention/${expired.id}/answer`
    await w.send(token, event({ event_id: "update", thread_id: "memory-1", body: "研发已修复原始问题" }))
    expect((await w.call("POST", expiredPath, owner, { option: 0 })).statusCode).toBe(409)
    expect((await w.call("GET", `${ADMIN_PATH}/items/${expired.itemId}`, owner)).json().decision.brief).toBeUndefined()

    // An identical quote in another work item cannot become this item's evidence.
    const missing = await receive({ event_id: "missing", body: "其他事项没有提供测试数据" })
    expect(missing.brief).toMatchObject({ evidence: [], unverified: true })
    expect((await w.call("POST", `${ADMIN_PATH}/attention/${missing.id}/answer`, owner, { option: 0 })).statusCode).toBe(409)

    const card = await receive({ event_id: "valid", body: quote })
    const path = `${ADMIN_PATH}/items/${card.itemId}`
    const answer = `${ADMIN_PATH}/attention/${card.id}/answer`
    expect((await w.call("GET", path, owner)).json().decision).toEqual(card)
    expect((await w.call("GET", path, other)).statusCode).toBe(404)
    expect((await w.call("POST", answer, other, { option: 0 })).statusCode).toBe(404)
    expect((await w.call("POST", answer, owner, { option: 2 })).statusCode).toBe(409)
    expect((await w.call("POST", answer, owner, { option: 0, scope: "迁移现有库" })).statusCode).toBe(400)
    const submits = await Promise.all([0, 0].map(option => w.call("POST", answer, owner, { option })))
    expect(submits.map(r => r.statusCode).sort()).toEqual([200, 200])
    const detail = (await w.call("GET", path, owner)).json()
    expect(detail.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "result", text: expect.stringContaining("收益：可验证收益") }),
      expect.objectContaining({ kind: "answer", text: "选择：隔离验证\n本次决定范围：只用合成数据验证，不迁移现有库" }),
    ]))
    expect(w.calls.at(-1)?.prompt).toContain(brief.options[0]!.scope)
  })
})

it("自然语言起草及超级助理预览只读，身份、助手和规则范围均受限", async () => {
  const w = await start()
  const owner = await w.login(OWNER)
  const draft = ADMIN_PATH + "/draft"
  const preview = ADMIN_PATH + "/preview"
  const request = {agentId:"agent-11",description:"帮我识别投诉并分析原因"}
  expect((await w.call("POST",draft,{},request)).statusCode).toBe(401)
  expect((await w.call("POST",draft,owner,{...request,agentId:"agent-22"})).statusCode).toBe(400)
  expect((await w.call("POST",draft,owner,{...request,description:"x".repeat(1501)})).statusCode).toBe(400)
  expect(w.calls).toHaveLength(0)
  const generated = (await w.call("POST",draft,owner,request)).json()
  expect(generated.rule).toMatchObject({keyword:"投诉",agentId:"agent-11"})
  const sample = {source:"tickets",type:"created",title:"已经催了三次"}
  const foreign = {...generated.rule,judgeId:"agent-22"}
  expect((await w.call("POST",preview,owner,{...sample,rules:[foreign]})).statusCode).toBe(400)
  const revision = w.store.settings(OWNER.id).revision
  expect((await w.call("PUT",ADMIN_PATH+"/rules",owner,{rules:[foreign],revision})).statusCode).toBe(400)
  const assistant = ADMIN_PATH + "/assistant"
  const settings = (await w.call("GET",ADMIN_PATH,owner)).json().assistant
  const profile = {...settings, enabled:true,agentId:"agent-11",principles:"先分析客户反馈"}
  expect((await w.call("PUT",assistant,{},profile)).statusCode).toBe(401)
  for (const agentId of ["agent-off","agent-22","agent-11"]) {
    expect((await w.call("PUT",assistant,owner,{...profile,delegates:[{agentId,capability:"分析"}]})).statusCode).toBe(400)
  }
  expect((await w.call("PUT",assistant,owner,{...profile,agentId:"agent-22"})).statusCode).toBe(400)
  expect((await w.call("PUT",assistant,owner,profile)).statusCode).toBe(200)
  expect((await w.call("PUT",assistant,owner,profile)).statusCode).toBe(409)
  expect((await w.call("GET",ADMIN_PATH,await w.login(OTHER))).json().assistant).toEqual(settings)
  const filtered = {...generated.rule,source:"alerts"}
  const resp = await w.call("POST",preview,owner,{...sample,rules:[filtered,generated.rule]})
  expect(resp.json()).toMatchObject({mode:"assistant",index:null,reason:"投诉",action:"handle"})
  expect(w.calls).toHaveLength(2)
  expect(w.store.settings(OWNER.id).rules).toEqual([])
  expect(w.store.listRuns(OWNER.id,1).total).toBe(0)
  expect(w.store.items.list(OWNER.id,1).total).toBe(0)
})

it("通道验证不产生业务事件，暂停只拒绝该通道新投递，状态变更检查归属与版本", async () => {
  const w = await start()
  const owner = await w.login(OWNER)
  const other = await w.login(OTHER)
  const token = await w.ready(owner)
  const key = async () => (await w.call("GET", ADMIN_PATH, owner)).json().keys[0]
  const { id } = await key()
  const path = ADMIN_PATH + "/keys/" + id
  expect((await w.send(token, { probe: "wrong" })).statusCode).toBe(400)
  expect((await w.send(token, { probe: id })).statusCode).toBe(200)
  expect(await key()).toMatchObject({ verifiedAt: expect.any(Number), lastUsedAt: null, revision: 0 })
  expect(w.store.listRuns(OWNER.id, 1).total).toBe(0)
  expect(w.calls).toHaveLength(0)
  const pause = { active: false, revision: 0 }
  expect((await w.call("PATCH", path, other, pause)).statusCode).toBe(404)
  expect((await w.call("PATCH", path, owner, { active: false })).statusCode).toBe(400)
  expect((await w.call("PATCH", path, owner, pause)).statusCode).toBe(200)
  expect(await key()).toMatchObject({ active: false, revision: 1 })
  expect((await w.call("PATCH", path, owner, pause)).statusCode).toBe(409)
  expect((await w.send(token, event())).statusCode).toBe(403)
  expect((await w.send(token, { probe: id })).statusCode).toBe(403)
  expect(w.store.listRuns(OWNER.id, 1).total).toBe(0)
  expect((await w.call("PATCH", path, owner, { active: true, revision: 1 })).statusCode).toBe(200)
  expect((await w.send(token, event())).statusCode).toBe(202)
  expect(await key()).toMatchObject({ active: true, lastUsedAt: expect.any(Number) })
})

it("按事件编号、工单、标题或状态追溯本人执行，不搜索正文，不跨账号", async () => {
  const w = await start()
  const owner = await w.login(OWNER)
  const other = await w.login(OTHER)
  const token = await w.ready(owner)
  const run = (await w.send(token, event({ thread_id: "INC-99", body: "hiddenbody" }))).json().run
  await w.settled(owner, run.id)
  await w.send(token, event({ source: "other", event_id: "unmatched" }))
  const runs = async (q: string, who = owner) => (await w.call("GET", ADMIN_PATH + "/runs?" + q, who)).json()
  for (const q of ["ticket-17", "inc-99", "待跟进", "tickets", "检查新工单"]) {
    const found = await runs("search=" + encodeURIComponent(q) + "&status=completed")
    expect(found).toMatchObject({ total: 1, pendingCount: 1, items: [{ id: run.id, status: "completed", itemStatus: "decision", itemId: expect.any(String), threadId: "INC-99" }] })
    expect(found.items[0]).not.toHaveProperty("body")
  }
  expect((await runs("status=ignored")).total).toBe(1)
  expect((await runs("search=hiddenbody")).total).toBe(0)
  expect((await runs("search=inc-99", other)).total).toBe(0)
  expect((await w.call("GET", ADMIN_PATH + "/runs?status=bogus", owner)).statusCode).toBe(400)
})

it("按真实收件关联通道和来源，暂停自动处理仍计入，验证、跨通道重放和他人消息不混入", async () => {
  const w = await start()
  const owner = await w.login(OWNER)
  const other = await w.login(OTHER)
  const create = async (name: string) => (await w.call("POST", ADMIN_PATH + "/keys", owner, { name })).json()
  const a = await create("客户服务")
  const b = await create("监控")
  await w.send(a.token, { probe: a.key.id })
  await w.send(a.token, event())
  await w.send(b.token, event())
  await w.send(a.token, event({ source: "noc", event_id: "2" }))
  await w.send(b.token, event({ source: "noc", event_id: "3" }))
  const listed = async () => (await w.call("GET", ADMIN_PATH, owner)).json().keys
  expect(await listed()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a.key.id, received24h: 2, sources: expect.arrayContaining(["tickets", "noc"]) }),
    expect.objectContaining({ id: b.key.id, received24h: 2, sources: expect.arrayContaining(["noc","tickets"]) }),
  ]))
  expect((await w.call("GET", ADMIN_PATH, other)).json().keys).toEqual([])
  await w.call("DELETE", ADMIN_PATH + "/keys/" + a.key.id, owner)
  expect(await listed()).toMatchObject([{ id: b.key.id, sources: expect.arrayContaining(["noc","tickets"]) }])
  expect(w.store.listRuns(OWNER.id, 1).total).toBe(4)
})

it("未保存策略先模拟，规则优先且不写入事项、授权或记录", async () => {
  const w = await start()
  const owner = await w.login(OWNER)
  const path = ADMIN_PATH + "/preview"
  const optimize = ADMIN_PATH + "/optimize"
  const saved = w.store.assistant(OWNER.id)
  const assistant = { ...saved, enabled: true, agentId: "agent-11", principles: "先调查，再决定" }
  const sample = { source: "tickets", type: "created", title: "费用调整", rules: [], assistant }
  expect((await w.call("POST", optimize, {}, assistant)).statusCode).toBe(401)
  for (const bad of [{ agentId: "agent-22" }, { delegates: [{ agentId: "agent-22", capability: "分析" }] },
    { principles: "字".repeat(4001) }, { extra: true }]) {
    expect((await w.call("POST", path, owner, { ...sample, assistant: { ...assistant, ...bad } })).statusCode).toBe(400)
    expect((await w.call("POST", optimize, owner, { ...assistant, ...bad })).statusCode).toBe(400)
  }
  expect((await w.call("POST", path, owner, { ...sample, rules: [rule()] })).json()).toMatchObject({ index: 0, mode: "direct" })
  expect((await w.call("POST", path, owner, { ...sample, assistant: saved })).json()).toMatchObject({ mode: "none" })
  expect(w.calls).toHaveLength(0)
  expect((await w.call("POST", path, owner, sample)).json()).toMatchObject({ action: "handle", instruction: "分析原因" })
  expect(w.calls[0]?.prompt).toContain('处理原则："先调查，再决定"')
  expect((await w.call("POST", optimize, owner, assistant)).json()).toEqual({ principles: "先调查，涉及费用须本人确认。" })
  expect(w.calls[1]?.prompt).toContain("先调查，再决定")
  expect(w.store.assistant(OWNER.id)).toEqual(saved)
  expect(w.store.listRuns(OWNER.id, 1).total).toBe(0)
  expect(w.store.items.list(OWNER.id, 1).total).toBe(0)
  expect(w.store.pendingCount(OWNER.id)).toBe(0)
  w.store.saveAssistant(OWNER.id, assistant)
  expect((await w.call("POST", path, owner, sample)).statusCode).toBe(409)
  expect((await w.call("POST", optimize, owner, assistant)).statusCode).toBe(409)
  expect(w.calls).toHaveLength(2)
})

it("通道限定、摘要与类型预演一致，轮换密钥后按通道防重", async () => {
  const w = await start(),
    owner = await w.login(OWNER)
  const create = async (name: string) => (await w.call("POST", ADMIN_PATH + "/keys", owner, { name })).json()
  const a = await create("甲"),
    b = await create("乙")
  const rules = [rule({ keyword: "登录失败", eventType: "", channelId: a.key.id, eventTypes: ["created", "updated"] })]
  const post = async (channelId: string) =>
    (
      await w.call("POST", ADMIN_PATH + "/preview", owner, {
        rules,
        channelId,
        source: "tickets",
        type: "created",
        title: "工单",
        summary: "登录失败",
        explainOnly: true,
      })
    ).json()
  expect(await post(a.key.id)).toMatchObject({ index: 0 })
  expect(await post(b.key.id)).toMatchObject({ index: null })
  const input = event({ summary: "登录失败" })
  expect((await w.send(a.token, input)).json().run.replayed).toBe(false)
  const rotated = (await w.call("POST", ADMIN_PATH + "/channels/" + a.key.id + "/rotate", owner, { revision: 0 })).json()
  expect((await w.send(a.token, input)).statusCode).toBe(401)
  expect((await w.send(rotated.token, input)).json().run.replayed).toBe(true)
  expect((await w.send(b.token, input)).json().run.replayed).toBe(false)
})

it("使用真实项目库验收分流、样本、草稿竞争、受限公开字段和两位成员的消息权限", async () => {
  const w = await start(() => ({ status: "completed", summary: "私密草稿", evidence: "内部记录" }), true)
  const owner = await w.login(OWNER),
    other = await w.login(OTHER)
  const api = (path: string) => ADMIN_PATH + path
  const channel = async (name: string) => (await w.call("POST", api("/keys"), owner, { name })).json()
  const a = await channel("接入甲"),
    b = await channel("接入乙")
  const testPath = api("/channels/" + a.key.id + "/test")
  const { nonce } = (await w.call("POST", testPath, owner, {})).json()
  const post = (token: string, payload: object) =>
    w.ingest.inject({ method: "POST", url: "/api/smart-routing/test-ingest", headers: { authorization: "Bearer " + token }, payload })
  const e = event({ title: "敏感标题", summary: "私密内容", thread_id: "T42" })
  expect((await post(a.token, { nonce, event: {} })).statusCode).toBe(400)
  expect((await post(b.token, { nonce, event: e })).statusCode).toBe(409)
  expect((await post(a.token, { nonce, event: e })).statusCode).toBe(200)
  expect((await post(a.token, { nonce, event: e })).statusCode).toBe(409)
  const list = async () => (await w.call("GET", api("/events"), owner)).json()
  expect((await list()).total).toBe(0)
  const projects = projectService(w.auth, runtimeDataPath(dirs.at(-1)!, "projects", "isolated"))
  const access = projects.access(OWNER.id)
  const projectId = access.create({ name: "共享跟进" }).id
  access.saveTask("POST", projectId, {
    title: "协作",
    assignee: OTHER.username,
    description: "",
    due: "",
    start: "",
    priority: "normal",
    projectRevision: 1,
  })
  const rules = [rule({ channelId: a.key.id, projectId, publicTitle: "处理反馈" }), rule({ channelId: b.key.id, goal: "draft" })]
  const base = w.store.settings(OWNER.id).revision
  const draft = { base, rules, version: 0 }
  expect((await w.call("PUT", api("/draft"), owner, draft)).statusCode).toBe(200)
  expect((await w.call("PUT", api("/draft"), owner, draft)).statusCode).toBe(409)
  expect(w.store.settings(OWNER.id).rules).toHaveLength(0)
  const saved = await w.call("PUT", api("/rules"), owner, { revision: base, rules })
  expect(saved.statusCode).toBe(200)
  const revision = saved.json().revision
  expect((await w.call("PUT", api("/rules"), owner, { revision: base, rules: [] })).statusCode).toBe(409)
  await w.call("PUT", api("/settings"), owner, { enabled: true, revision })
  const first = (await w.send(a.token, e)).json()
  await w.settled(owner, first.run.id)
  const choices = (await w.call("GET", ADMIN_PATH, owner)).json().keys
  expect(choices.find((k: {id: string}) => k.id === a.key.id).kinds).toEqual([{source: e.source, type: e.type}])
  expect(choices.find((k: {id: string}) => k.id === b.key.id).kinds).toEqual([])
  const second = (await w.send(b.token, e)).json()
  await w.settled(owner, second.run.id)
  expect((await w.send(a.token, e)).json().eventRef).toBe(first.eventRef)
  expect((await w.send(a.token, { ...e, title: "changed" })).statusCode).toBe(409)
  const path = api("/events/" + first.eventRef)
  expect((await w.call("GET", path, other)).statusCode).toBe(404)
  const trace = (await w.call("GET", path, owner)).json()
  expect(trace).toMatchObject({ event: { rounds: 1, repeats: 1, ruleId: rules[0]!.id }, task: { projectId, progress: 0, title: "处理反馈" } })
  expect(trace.steps.map((s: { kind: string }) => s.kind)).toEqual(["创建任务", "开始办理", "本轮结束", "项目已同步"])
  expect((await w.call("GET", api("/events/" + second.eventRef), owner)).json().task.progress).toBe(100)
  expect((await w.call("GET", api("/events?search=" + encodeURIComponent("敏感")), owner)).json().total).toBe(2)
  const shared = JSON.stringify(projects.access(OTHER.id).workspace())
  expect(shared).toContain("处理反馈")
  expect(shared).not.toMatch(/敏感|私密|事件收件箱/)
  expect(w.calls).toHaveLength(2)
  expect((await list()).total).toBe(2)
  const current=w.store.settings(OWNER.id)
  w.store.saveEnabled(OWNER.id,false,current.revision)
  for(let n=0;n<21;n++)w.runtime.ingest(OWNER.id,{source:"manual",event_id:"arch-"+n,title:"仅收件标题"+n,type:"note"})
  const url=api("/events?page=2&search="+encodeURIComponent("仅收件标题"))
  const pages=await Promise.all([1,2].map(async n=>(await w.call("GET",url.replace("page=2","page="+n),owner)).json()))
  expect(pages[1]).toMatchObject({total:21,items:[{title:expect.stringContaining("仅收件标题")}]})
  expect(new Set(pages.flatMap(p=>p.items.map((i:{ref:string})=>i.ref))).size).toBe(21)
  expect((await w.call("GET",url,other)).json().total).toBe(0)
  projects.close()
})

it.each(["reuse","split"])("跨项目先停下等本人选择 %s，单次续办和私有成果采纳",async choice=>{
  let count=0
  const w=await start(()=>({status:"completed",summary:"内部草稿 "+(++count)}),true)
  const me=await w.login(OWNER), other=await w.login(OTHER)
  const root="/api/admin/projects"
  const create=async(name:string)=>(await w.call("POST",root,me,{name})).json().id
  const first=await create("原项目"), second=await create("新项目")
  const token=await w.ready(me,[rule({eventType:"created",projectId:first,publicTitle:"原任务"}),rule({eventType:"updated",projectId:second,publicTitle:"新任务"})])
  const send=async(type:string,id:string)=>{
    const r=(await w.send(token,event({event_id:id,thread_id:"thread-1",type}))).json()
    await w.settled(me,r.run.id)
    return async()=>(await w.call("GET",ADMIN_PATH+"/events/"+r.eventRef,me)).json()
  }
  const original=await send("created","open")
  const next=await send("updated","update")
  expect(count).toBe(1)
  const card=(await w.call("GET",ADMIN_PATH+"/attention",me)).json().items[0]
  expect(card.conflict).toMatchObject({title:"原任务",from:"原项目",to:"新项目",publicTitle:"新任务"})
  const answer=ADMIN_PATH+"/attention/"+card.id+"/answer"
  expect((await w.call("POST",answer,other,{choice})).statusCode).toBe(404)
  expect((await w.call("POST",answer,me,{answer:"改项目"})).statusCode).toBe(409)
  expect((await w.call("POST",answer,me,{choice})).statusCode).toBe(200)
  expect((await w.call("POST",answer,me,{choice})).statusCode).toBe(200)
  expect((await w.call("POST",answer,me,{choice:choice==="reuse"?"split":"reuse"})).statusCode).toBe(409)
  await new Promise(resolve=>setImmediate(resolve))
  expect(count).toBe(2)
  const a=(await original()).task,b=(await next()).task
  expect(a.projectId).toBe(first)
  expect(b.projectId).toBe(choice==="reuse"?first:second)
  expect(b.taskId===a.taskId).toBe(choice==="reuse")
  const path=root+"/tasks/"+a.taskId+"/event-results"
  expect((await w.call("GET",path,other)).statusCode).toBe(404)
  const versions=(await w.call("GET",path,me)).json()
  expect(versions.items).toHaveLength(choice==="reuse"?2:1)
  expect(versions.items[0].body).toContain("内部草稿")
  const input={op:versions.items[0].op,revision:versions.revision}
  expect((await w.call("POST",path,other,input)).statusCode).toBe(404)
  expect((await w.call("POST",path,me,input)).statusCode).toBe(200)
  expect((await w.call("POST",path,me,input)).statusCode).toBe(200)
  const current=(await w.call("GET",path,me)).json()
  expect(current.items[0].adopted).toBe(true)
  if(choice==="reuse"){
    expect((await w.call("POST",path,me,{...input,op:versions.items[1].op})).statusCode).toBe(409)
    expect((await w.call("POST",path,me,{op:versions.items[1].op,revision:current.revision})).statusCode).toBe(200)
    expect((await w.call("GET",path,me)).json().items.map((i:{adopted:boolean})=>i.adopted)).toEqual([false,true])
  }
  expect((await original()).task.progress).toBe(0)
})

describe("本人核对事件处理方案", () => {
  it("生成仅返回草稿，保存时检查委派、版本及总开关，规则和原则一起生效", async () => {
    let channel = ""
    const w = await start(() => ({
      rules: [
        { name: "明日排查", channel, agent: "agent-11", eventType: "created", tomorrow: true, attention: "urgent" },
        { name: "仅归档", channel, agent: "archive", eventType: "closed" },
      ],
      askWhen: "变更先请示",
    }))
    const owner = await w.login(OWNER)
    await w.ready(owner, [rule({ source: "sales" })])
    const read = async () => (await w.call("GET", ADMIN_PATH, owner)).json()
    const base = await read()
    channel = base.keys[0].id
    const path = ADMIN_PATH + "/strategy"
    const request = {
      memberId: OWNER.id,
      description: "新增交给我的助手，关闭仅归档",
      agentId: "agent-11",
      revision: base.revision,
      assistantRevision: base.assistant.revision,
    }
    expect((await w.call("POST", path, owner, { ...request, agentId: "agent-22" })).statusCode).toBe(400)
    const result = await w.call("POST", path, owner, request)
    expect(result.statusCode, result.body).toBe(200)
    const draft = result.json()
    expect(draft.rules[1].startsAt).toBeGreaterThan(Date.now())
    expect(draft.rules[2].action).toBe("archive")
    expect((await read()).rules).toEqual(base.rules)
    const save = { ...draft, memberId: OWNER.id, revision: base.revision, expectedEnabled: true, enabled: true }
    expect(
      (
        await w.call("PUT", path, owner, {
          ...save,
          assistant: { ...draft.assistant, delegates: [{ agentId: "agent-11", capability: "跟进" }] },
        })
      ).statusCode,
    ).toBe(400)
    expect((await w.call("PUT", path, owner, { ...save, expectedEnabled: false })).statusCode).toBe(409)
    expect((await read()).assistant).toEqual(base.assistant)
    const saved = await w.call("PUT", path, owner, save)
    expect(saved.statusCode, saved.body).toBe(200)
    expect((await read()).assistant.askWhen).toBe("变更先请示")
    expect((await read()).rules).toHaveLength(3)
    expect((await w.call("PUT", path, owner, save)).statusCode).toBe(409)
  })

  it("无法确定意图时追问，通道来自其他人也不猜测", async () => {
    const w = await start(({ prompt }) =>
      prompt.includes("不确定")
        ? { question: "哪个通道？" }
        : { rules: [{ name: "错误通道", channel: randomUUID(), agent: "agent-11" }] },
    )
    const owner = await w.login(OWNER)
    const base = (await w.call("GET", ADMIN_PATH, owner)).json()
    const body = {
      memberId: OWNER.id,
      description: "不确定",
      agentId: "agent-11",
      revision: base.revision,
      assistantRevision: base.assistant.revision,
    }
    const path = ADMIN_PATH + "/strategy"
    expect((await w.call("POST", path, owner, body)).json()).toEqual({ question: "哪个通道？" })
    expect((await w.call("POST", path, owner, { ...body, description: "处理消息" })).statusCode).toBe(422)
  })

  it("按账号开启弹窗，旧积压不补弹，同批多条跨窗口只领取一次，稍后到期能重新提醒", async () => {
    const w = await start()
    const owner = await w.login(OWNER), other = await w.login(OTHER)
    const path = ADMIN_PATH + "/notices"
    const read = async () => (await w.call("GET", path + "?username=" + OWNER.username, owner)).json()
    const settings = { memberId: OWNER.id, revision: 0, autoOpen: true }
    const key = await w.ready(owner, [rule({ attention: "urgent" })])
    async function add(id: string) {
      const run = (await w.send(key, event({ event_id: id, body: "排班 " + id }))).json().run
      await w.settled(owner, run.id)
    }
    await add("old")
    expect(await read()).toMatchObject({ preference: { autoOpen: false, revision: 0 }, popup: null, total: 1 })
    expect((await w.call("PUT", path, {}, settings)).statusCode).toBe(401)
    expect((await w.call("PUT", path, { authorization: "Bearer " + TOKEN }, settings)).statusCode).toBe(403)
    expect((await w.call("PUT", path, { ...owner, origin: "https://wrong.invalid" }, settings)).statusCode).toBe(403)
    expect((await w.call("PUT", path, other, settings)).statusCode).toBe(409)
    expect((await w.call("PUT", path, owner, { ...settings, autoOpen: 1 })).statusCode).toBe(400)
    expect((await w.call("PUT", path, owner, settings)).json()).toEqual({ autoOpen: true, revision: 1 })
    expect((await w.call("PUT", path, owner, settings)).statusCode).toBe(409)
    expect((await w.call("GET", ADMIN_PATH, other)).json().noticePreference.autoOpen).toBe(false)
    expect((await read()).popup).toBeNull()
    await add("blocked")
    w.store.db.prepare("UPDATE sr_items SET status='blocked' WHERE current_run=(SELECT id FROM smart_routing_runs ORDER BY rowid DESC LIMIT 1)").run()
    const blocked = await read()
    expect(blocked.popup).toBeNull()
    expect(blocked.queue[0]).toMatchObject({ urgent: true, decision: false })
    await w.call("POST", path + "/" + blocked.queue[0].id, owner, { action: "dismiss", generation: null, surface: "workspace" })
    await add("first")
    const first = await read()
    expect(first.popup).toBeTruthy()
    await add("second")
    const batch = await read()
    const quiet = (await w.call("GET", path + "?username=" + OWNER.username + "&after=" + batch.asOf, owner)).json()
    expect(quiet).toMatchObject({ popup: null, total: 3 })
    expect((await read()).popup).toBeTruthy()
    const account = { memberId: OWNER.id, revision: 1 }
    const claim = { ...account, action: "reserve", version: batch.version }
    // Older pages cannot silently consume an offer during a rolling update.
    expect((await w.call("POST", path, owner, { ...account, version: batch.version })).statusCode).toBe(400)
    expect((await w.call("POST", path, owner, { ...claim, version: first.version })).json().popup).toBeNull()
    expect((await w.call("POST", path, other, claim)).statusCode).toBe(409)
    const reserve = async () => (await w.call("POST", path, owner, claim)).json()
    const attempts = await Promise.all([reserve(), reserve()])
    expect(attempts.filter(r => r.popup).map(r => r.popup)).toEqual([batch.popup])
    const won = attempts.find(r => r.popup)
    expect(won.lease).toBeTruthy()
    const pending = await read()
    expect(pending).toMatchObject({ popup: null, total: 3 })
    expect(JSON.stringify(pending)).not.toContain(won.lease)
    expect(pending.queue.every((r: { opened: boolean }) => !r.opened)).toBe(true)
    const report = async (lease: string, action = "presented") =>
      (await w.call("POST", path, owner, { ...account, action, lease, surface: "mobile" })).json()
    expect((await report(won.lease, "release")).popup).toBeNull()
    expect((await read()).popup).toBe(batch.popup)
    const orphan = await reserve()
    expect(orphan.lease).not.toBe(won.lease)
    expect((await report(won.lease)).popup).toBeNull()
    expect((await read()).popup).toBeNull()
    w.store.db.prepare("UPDATE sr_popup_leases SET expires=0 WHERE owner=?").run(OWNER.id)
    expect((await read()).popup).toBe(batch.popup)
    const replacement = await reserve()
    expect((await report(orphan.lease, "release")).popup).toBeNull()
    expect((await report(orphan.lease)).popup).toBeNull()
    expect((await w.call("POST", path, other, { ...account, action: "presented", lease: replacement.lease, surface: "mobile" })).statusCode).toBe(409)
    expect((await report(replacement.lease)).popup).toBe(batch.popup)
    expect((await report(replacement.lease)).popup).toBe(batch.popup)
    expect((await read()).queue.filter((r: { opened: boolean }) => r.opened)).toHaveLength(1)
    expect(w.store.db.prepare("SELECT detail FROM sr_steps WHERE kind='查看提醒'").all()).toEqual([{ detail: "底部导航上方" }])
    await add("while-reading")
    expect((await read()).popup).toBeNull()
    await report(replacement.lease, "release")
    expect(await read()).toMatchObject({ popup: null, total: 4 })
    const action = path + "/" + batch.popup
    for (const value of ["opened", "quarter"]) {
      expect((await w.call("POST", action, owner, { action: value, surface: "workspace", generation: null })).statusCode).toBe(200)
    }
    expect(await read()).toMatchObject({ popup: null, total: 3 })
    w.store.db.prepare("UPDATE sr_notices SET due=? WHERE id=?").run(Date.now(), batch.popup)
    const due = await read()
    expect(due.popup).toBe(batch.popup)
    const rescheduled = (await w.call("POST", path, owner, { ...claim, version: due.version })).json()
    expect(rescheduled.popup).toBe(batch.popup)
    expect((await w.call("PUT", path, owner, { ...settings, revision: 1, autoOpen: false })).statusCode).toBe(200)
    expect((await report(rescheduled.lease)).popup).toBeNull()
    expect((await w.call("POST", path, owner, { ...claim, version: due.version })).json().popup).toBeNull()
    expect(await read()).toMatchObject({ popup: null, total: 4 })
  })

  it("仅本人收到提醒，显示回执幂等，稍后和收起都不代答", async () => {
    const w = await start()
    const owner = await w.login(OWNER),
      other = await w.login(OTHER)
    const token = await w.ready(owner, [rule({ attention: "urgent" })])
    const run = (await w.send(token, event({ body: "需要一名值班人" }))).json().run
    await w.settled(owner, run.id)
    const path = ADMIN_PATH + "/notices"
    const read = path + "?username=" + OWNER.username
    expect((await w.call("GET", read, other)).statusCode).toBe(409)
    expect((await w.call("GET", path + "?username=" + OTHER.username, other)).json().ready).toEqual([])
    const response = await w.call("GET", read, owner)
    expect(response.statusCode, response.body).toBe(200)
    const notice = response.json().ready[0]
    expect(notice).toMatchObject({ urgent: true, item: { summary: "需要选值班人", excerpt: "需要一名值班人" } })
    const action = path + "/" + notice.id
    const input = { generation: null, surface: "chat", action: "shown" }
    expect((await w.call("POST", action, other, input)).statusCode).toBe(409)
    for (let i = 0; i < 2; i++) expect((await w.call("POST", action, owner, input)).statusCode).toBe(200)
    expect(w.store.db.prepare("SELECT * FROM sr_steps WHERE kind='已展示提醒'").all()).toHaveLength(1)
    expect(w.store.db.prepare("SELECT detail FROM sr_steps WHERE kind='已展示提醒'").get()).toMatchObject({detail: "超级助理对话"})
    expect((await w.call("POST", action, owner, { ...input, action: "opened", surface: "employee" })).statusCode).toBe(200)
    expect(w.store.db.prepare("SELECT detail FROM sr_steps WHERE kind='查看提醒'").get()).toMatchObject({detail: "数字员工对话"})
    expect((await w.call("POST", action, owner, { ...input, action: "quarter" })).statusCode).toBe(200)
    expect((await w.call("POST", action, owner, { ...input, action: "dismiss" })).statusCode).toBe(409)
    expect((await w.call("GET", read, owner)).json().ready).toEqual([])
    expect(w.store.pendingCount(OWNER.id)).toBe(1)
  })
})
