/**
 * 后台定时任务 API·治理模式（permission-governance）专用测试：
 * - AdminDeps.accessPolicy 未提供=旧回归兼容；提供后：Bearer（无会话身份）不能创建/编辑/删除（403）；
 * - 任务 owner=登录会话经 access_policy.adminBindings 绑定的工号（不信任 body owner/网页登录名）；
 * - 结构化多选 recipients + 兼容行；创建/编辑按 owner 当前授权逐个校验（越权 400 逐人原因）；
 * - owner 需 schedule+agent 双能力；GET access 块（owner/能力/候选）与 identity 暂停标记。
 * 全部使用临时基目录，绝不读写仓库 data/。
 */
import Fastify from "fastify"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, hashPassword, SESSION_COOKIE } from "../src/admin/auth.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { readAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"

const ROLE = (over: { name: string; scope?: string; recipients?: string[]; immediate?: boolean; scheduled?: boolean; agent?: boolean; schedule?: boolean; tools?: string[]; workspace?: string }) => ({
  name: over.name,
  push: { scope: over.scope ?? "reply_only", recipients: over.recipients ?? [], immediate: over.immediate ?? false, scheduled: over.scheduled ?? false },
  capabilities: { agent: over.agent ?? false, schedule: over.schedule ?? false, tools: over.tools ?? [], workspace: over.workspace ?? "none", behaviorPrompt: "" },
})

function rawPolicy(over: { people?: Record<string, string>; adminRecipients?: string[]; adminBindings?: Record<string, string> } = {}): Record<string, unknown> {
  return {
    version: 1,
    people: over.people ?? { h00914276: "admin", z00100001: "member", t00100002: "member", v00100003: "viewer" },
    blocked: [],
    roles: {
      guest: ROLE({ name: "游客" }),
      admin: ROLE({ name: "管理员", scope: "selected", recipients: over.adminRecipients ?? ["h00914276", "z00100001"], immediate: true, scheduled: true, agent: true, schedule: true, tools: ["read"], workspace: "read" }),
      member: ROLE({ name: "成员", scope: "self", immediate: true, scheduled: true, agent: true, schedule: true }),
      viewer: ROLE({ name: "观察" }),
    },
    adminBindings: over.adminBindings ?? { "1": "h00914276", "2": "z00100001" },
  }
}

function policyOf(raw: Record<string, unknown>): AccessPolicy {
  const p = readAccessPolicy({ access_policy: raw })
  if (!p) throw new Error("测试策略夹具非法")
  return p
}

interface FixtureOpts {
  policy?: () => AccessPolicy | null
  user?: Record<string, unknown> | null
  /** 预置后台账号（默认单 admin；两个账号时用于跨人编辑回归）。 */
  users?: Array<{ id: number; username: string }>
  /** 数据模式（默认 isolated；shared 用于系统任务表 PUT）。 */
  mode?: "isolated" | "shared"
}

async function appAt(opts: FixtureOpts = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-policy-admin-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
  }, null, 2))
  // 预置后台账号（id 1=admin 默认；可加第二账号用于跨人编辑回归）
  const users = opts.users ?? [{ id: 1, username: "admin" }]
  const nowIso = new Date().toISOString()
  writeFileSync(path.join(base, "eabot_config", "smbot_admin_users.json"), JSON.stringify({
    users: users.map((u) => ({ id: u.id, username: u.username, passwordHash: hashPassword("admin123"), mustChangePassword: false, createdAt: nowIso, updatedAt: nowIso })),
  }))
  const loader = new ConfigLoader(base)
  loader.load()
  const auth = new AuthService({ dir: path.join(base, "eabot_config"), env: {} })
  const tokens = new Map<number, string>()
  for (const u of users) tokens.set(u.id, auth.createSession(u.id).token)
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: "test-token-value",
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
    env: { SMBOT_DATA_MODE: opts.mode ?? "isolated" },
    auth,
    ...(opts.policy ? { accessPolicy: opts.policy } : {}),
  })
  const bearer = { authorization: "Bearer test-token-value", "content-type": "application/json" }
  const sessionOf = (userId: number): Record<string, string> => ({ cookie: `${SESSION_COOKIE}=${tokens.get(userId)}`, "content-type": "application/json" })
  const session = sessionOf(1)
  const session2 = tokens.has(2) ? sessionOf(2) : session
  const userDir = path.join(base, "data", (opts.mode ?? "isolated") === "shared" ? "" : "smbot-dev")
  if (opts.user !== null) {
    mkdirSync(userDir, { recursive: true })
    writeFileSync(path.join(userDir, "tasks_user.json"), JSON.stringify(opts.user ?? { tasks: [] }, null, 2), "utf8")
  }
  const get = (url: string, headers: Record<string, string> = bearer) => app.inject({ method: "GET", url, headers })
  const post = (url: string, payload: unknown, headers: Record<string, string> = bearer) => app.inject({ method: "POST", url, headers, payload: payload as never })
  const patch = (url: string, payload: unknown, headers: Record<string, string> = bearer) => app.inject({ method: "PATCH", url, headers, payload: payload as never })
  const put = (url: string, payload: unknown, headers: Record<string, string> = bearer) => app.inject({ method: "PUT", url, headers, payload: payload as never })
  const del = (url: string, headers: Record<string, string> = { authorization: "Bearer test-token-value" }) => app.inject({ method: "DELETE", url, headers })
  return { app, base, userDir, get, post, patch, put, del, bearer, session, session2, sessionOf }
}

function readUserTasks(userDir: string): Array<Record<string, unknown>> {
  const raw = JSON.parse(readFileSync(path.join(userDir, "tasks_user.json"), "utf8")) as { tasks?: Array<Record<string, unknown>> }
  return raw.tasks ?? []
}

const GOOD_TASK = { label: "每日汇总", cron: "0 9 * * *", instruction: "汇总待我检视的 MR\n收件人：h00914276,z00100001" }

describe("admin schedule api·治理模式", () => {
  it("Bearer（无会话身份）不能创建/编辑/删除（403 + 拒绝审计）；登录会话绑定工号可创建", async () => {
    const f = await appAt({ policy: () => policyOf(rawPolicy()) })
    const denied = await f.post("/api/admin/schedule/tasks", GOOD_TASK)
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error).toContain("绑定 WeLink 工号")
    expect(readAdminAudit(f.base).some((r) => r.action === "schedule-task-create" && !r.allowed)).toBe(true)

    const ok = await f.post("/api/admin/schedule/tasks", GOOD_TASK, f.session)
    expect(ok.statusCode).toBe(200)
    const task = ok.json().task as Record<string, unknown>
    expect(task).toMatchObject({
      created_by: "h00914276",
      creator_role: "admin",
      origin: "admin",
      webOperatorId: 1,
      receiver: { type: "private", id: "h00914276" },
      recipients: ["h00914276", "z00100001"],
      notify_on: "never",
    })
    expect(readUserTasks(f.userDir)).toHaveLength(1)
    await f.app.close()
  })

  it("登录但未绑定工号（adminBindings 无此账号）→ 403；策略未配置（null）→ 403", async () => {
    const noBind = await appAt({ policy: () => policyOf(rawPolicy({ adminBindings: {} })) })
    expect((await noBind.post("/api/admin/schedule/tasks", GOOD_TASK, noBind.session)).statusCode).toBe(403)
    await noBind.app.close()

    const none = await appAt({ policy: () => null })
    expect((await none.post("/api/admin/schedule/tasks", GOOD_TASK, none.session)).statusCode).toBe(403)
    await none.app.close()
  })

  it("绑定工号仅有 schedule 时，不显示 Agent 任务管理权限，创建仍被拒绝", async () => {
    const policy = policyOf(rawPolicy({ adminBindings: { "1": "v00100003" } }))
    policy.roles.viewer!.capabilities.schedule = true
    const f = await appAt({ policy: () => policy })
    expect((await f.get("/api/admin/schedule", f.session)).json().access).toMatchObject({
      owner: "v00100003", schedule: true, canManageAgentTasks: false,
    })
    const res = await f.post("/api/admin/schedule/tasks", GOOD_TASK, f.session)
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toContain("缺少 agent 能力")
    expect(readUserTasks(f.userDir)).toHaveLength(0)
    await f.app.close()
  })

  it("结构化多选 recipients（body.recipients 优先于兼容行）；越权/无效工号逐人 400", async () => {
    const f = await appAt({ policy: () => policyOf(rawPolicy()) })
    const ok = await f.post("/api/admin/schedule/tasks", { label: "巡检", cron: "0 9 * * *", instruction: "只执行不通知的巡检", recipients: ["h00914276", "z00100001"] }, f.session)
    expect(ok.statusCode).toBe(200)
    expect(ok.json().task.recipients).toEqual(["h00914276", "z00100001"])
    // body.recipients 优先：与指令行不一致时以结构化为准
    const override = await f.post("/api/admin/schedule/tasks", { label: "改收件人", cron: "0 9 * * *", instruction: "正文\n收件人：h00914276", recipients: ["z00100001"] }, f.session)
    expect(override.json().task.recipients).toEqual(["z00100001"])

    const outOfScope = await f.post("/api/admin/schedule/tasks", { label: "越权", cron: "0 9 * * *", instruction: "正文", recipients: ["t00100002"] }, f.session)
    expect(outOfScope.statusCode).toBe(400)
    expect(outOfScope.json().fields[0].message).toContain("recipient_out_of_scope")
    const invalid = await f.post("/api/admin/schedule/tasks", { label: "群号", cron: "0 9 * * *", instruction: "正文", recipients: ["1022664912033419453"] }, f.session)
    expect(invalid.statusCode).toBe(400)
    expect(readUserTasks(f.userDir)).toHaveLength(2)
    await f.app.close()
  })

  it("PATCH：编辑者须绑定；越权收件人 400；旧任务（无标记）不能改执行内容（403）", async () => {
    const f = await appAt({
      policy: () => policyOf(rawPolicy()),
      user: { tasks: [{ id: "old-1", cron: "0 9 * * *", action: "agent", created_by: "bearer-token", label: "旧任务", instruction: "正文\n收件人：h00914276" }] },
    })
    const id = String((await f.post("/api/admin/schedule/tasks", GOOD_TASK, f.session)).json().task.id)
    expect((await f.patch(`/api/admin/schedule/tasks/${id}`, { label: "改名" })).statusCode).toBe(403)
    expect((await f.patch(`/api/admin/schedule/tasks/${id}`, { label: "改名" }, f.session)).statusCode).toBe(200)
    expect((await f.patch(`/api/admin/schedule/tasks/${id}`, { recipients: ["t00100002"] }, f.session)).statusCode).toBe(400)
    // 旧任务：label（展示元数据）可改；执行内容（收件人）不可改——无可信身份不复活
    expect((await f.patch("/api/admin/schedule/tasks/old-1", { label: "仅改标题" }, f.session)).statusCode).toBe(200)
    expect((await f.patch("/api/admin/schedule/tasks/old-1", { recipients: ["h00914276"] }, f.session)).statusCode).toBe(403)
    await f.app.close()
  })

  it("PATCH 执行内容仅任务可信 owner 本人可改（跨人 403、本人 200；admin origin 须同一后台账号；暂停单向开放；不换绑）", async () => {
    const f = await appAt({
      policy: () => policyOf(rawPolicy()),
      users: [{ id: 1, username: "admin" }, { id: 2, username: "alice" }],
      user: {
        tasks: [
          // admin 入口创建（owner=h00914276，操作人账号 1）
          { id: "adm-task", cron: "0 9 * * *", action: "agent", label: "管理员任务", instruction: "正文\n收件人：h00914276", created_by: "h00914276", origin: "admin", webOperatorId: 1, recipients: ["h00914276"], notify_on: "never", enabled: true },
          // chat 入口创建（owner=z00100001）
          { id: "chat-task", cron: "0 9 * * *", action: "agent", label: "成员任务", instruction: "正文", created_by: "z00100001", origin: "chat", notify_on: "never", enabled: true },
          // admin origin 但操作人绑定与 owner 不符（换绑形态）：无可信身份
          { id: "mismatch-task", cron: "0 9 * * *", action: "agent", label: "错绑任务", instruction: "正文", created_by: "h00914276", origin: "admin", webOperatorId: 2, notify_on: "never", enabled: true },
        ],
      },
    })
    // 另一绑定账号（z00100001）改他人高权限任务执行内容 → 403（以任务所有人当前权限校验，不代替所有者授予）
    for (const payload of [
      { instruction: "改成借高权限跑的指令\n收件人：h00914276,z00100001" },
      { cron: "30 8 * * 1-5" },
      { recipients: ["z00100001"] },
      { enabled: true },
      { timeout_sec: 900 },
      { retries: 2 },
    ]) {
      const res = await f.patch("/api/admin/schedule/tasks/adm-task", payload, f.session2)
      expect(res.statusCode, JSON.stringify(payload)).toBe(403)
      expect(res.json().error).toContain("仅限任务可信所有者本人")
    }
    // 合法本人（owner）仍可编辑执行内容
    expect((await f.patch("/api/admin/schedule/tasks/adm-task", { instruction: "新正文\n收件人：h00914276", cron: "30 8 * * 1-5" }, f.session)).statusCode).toBe(200)
    const admTask = readUserTasks(f.userDir).find((t) => t.id === "adm-task")!
    expect(admTask.instruction).toContain("新正文")
    expect(admTask.cron).toBe("30 8 * * 1-5")
    // 暂停（enabled=false）是单向收紧：任意绑定账号可操作；重新启用仅 owner
    expect((await f.patch("/api/admin/schedule/tasks/adm-task", { enabled: false }, f.session2)).statusCode).toBe(200)
    expect((await f.patch("/api/admin/schedule/tasks/adm-task", { enabled: true }, f.session2)).statusCode).toBe(403)
    expect((await f.patch("/api/admin/schedule/tasks/adm-task", { enabled: true }, f.session)).statusCode).toBe(200)
    // chat origin：owner 本人（z00100001，绑定账号 2）可改；他人（h00914276）不可
    expect((await f.patch("/api/admin/schedule/tasks/chat-task", { instruction: "成员自己的新指令" }, f.session2)).statusCode).toBe(200)
    expect((await f.patch("/api/admin/schedule/tasks/chat-task", { instruction: "越权改成员任务" }, f.session)).statusCode).toBe(403)
    // admin origin 但 webOperatorId 与当前绑定不符（换绑/错绑）→ 无可信身份，不能改执行内容
    expect((await f.patch("/api/admin/schedule/tasks/mismatch-task", { instruction: "x" }, f.session)).statusCode).toBe(403)
    expect((await f.patch("/api/admin/schedule/tasks/mismatch-task", { instruction: "x" }, f.session2)).statusCode).toBe(403)
    // 不换绑：body 的身份字段一律忽略（不落库）
    expect((await f.patch("/api/admin/schedule/tasks/adm-task", { label: "改名2", origin: "chat", webOperatorId: 999, created_by: "x00999999" }, f.session)).statusCode).toBe(200)
    const after = readUserTasks(f.userDir).find((t) => t.id === "adm-task")!
    expect(after.origin).toBe("admin")
    expect(after.webOperatorId).toBe(1)
    expect(after.created_by).toBe("h00914276")
    await f.app.close()
  })

  it("PUT 系统任务表（治理）：行内身份字段一律拒收 400；无身份字段的旧配置照常回写", async () => {
    const f = await appAt({ policy: () => policyOf(rawPolicy()), mode: "shared" })
    const spoofed = [
      { id: "spoof", cron: "0 9 * * *", action: "agent", instruction: "伪造身份", origin: "chat", created_by: "h00914276" },
      { id: "spoof2", cron: "0 9 * * *", action: "agent", instruction: "伪造后台", origin: "admin", webOperatorId: 1 },
      { id: "spoof3", cron: "0 9 * * *", action: "agent", instruction: "伪造角色", creator_role: "admin" },
    ]
    for (const task of spoofed) {
      const res = await f.put("/api/admin/schedule", { system: { tasks: [task] } }, f.session)
      expect(res.statusCode, JSON.stringify(task)).toBe(400)
      expect(res.json().fields[0].field).toMatch(/^tasks\[0\]\.(origin|created_by|creator_role|webOperatorId)$/)
    }
    // 旧配置（无身份字段 + 未知顶层字段）照常：不扩大范围
    const ok = await f.put("/api/admin/schedule", { system: { timezone: "Asia/Shanghai", note: "keep", tasks: [{ id: "sys-1", cron: "0 9 * * *", action: "faq_merge" }] } }, f.session)
    expect(ok.statusCode).toBe(200)
    await f.app.close()
  })

  it("PUT 系统任务表（旧回归兼容）：未接线不拒身份字段（运行侧另有来源 fail-closed 兜底）", async () => {
    const f = await appAt({ mode: "shared" })
    const res = await f.put("/api/admin/schedule", { system: { tasks: [{ id: "legacy", cron: "0 9 * * *", action: "agent", instruction: "正文", origin: "chat", created_by: "h00914276" }] } })
    expect(res.statusCode).toBe(200)
    await f.app.close()
  })

  it("DELETE：Bearer 403；登录会话可删除", async () => {
    const f = await appAt({ policy: () => policyOf(rawPolicy()) })
    const id = String((await f.post("/api/admin/schedule/tasks", GOOD_TASK, f.session)).json().task.id)
    expect((await f.del(`/api/admin/schedule/tasks/${id}`)).statusCode).toBe(403)
    expect((await f.del(`/api/admin/schedule/tasks/${id}`, { cookie: String(f.session.cookie) })).statusCode).toBe(200)
    expect(readUserTasks(f.userDir)).toHaveLength(0)
    await f.app.close()
  })

  it("GET 概览：access 块（owner/能力/候选）与 identity 暂停标记（旧任务 paused）", async () => {
    const f = await appAt({
      policy: () => policyOf(rawPolicy()),
      user: { tasks: [{ id: "old-1", cron: "0 9 * * *", action: "agent", created_by: "h00914276", label: "旧任务", instruction: "正文" }] },
    })
    const created = String((await f.post("/api/admin/schedule/tasks", GOOD_TASK, f.session)).json().task.id)
    const bySession = (await f.get("/api/admin/schedule", f.session)).json()
    expect(bySession.access).toEqual({
      governed: true,
      owner: "h00914276",
      operatorId: 1,
      schedule: true,
      canManageAgentTasks: true,
      recipientCandidates: ["h00914276", "z00100001"],
    })
    expect(bySession.identity["old-1"]).toMatchObject({ owner: null, reason: "no_trusted_marker", origin: "unknown", paused: true })
    expect(bySession.identity[created]).toMatchObject({ owner: "h00914276", origin: "admin", paused: false })
    // Bearer 读概览仍可（只读），owner 为空
    const byBearer = (await f.get("/api/admin/schedule")).json()
    expect(byBearer.access).toMatchObject({ governed: true, owner: null, canManageAgentTasks: false, recipientCandidates: [] })
    await f.app.close()
  })

  it("POST /preview：按登录者授权逐人复核（denied 带原因）；未绑定给提示", async () => {
    const f = await appAt({ policy: () => policyOf(rawPolicy()) })
    const res = await f.post("/api/admin/schedule/preview", { cron: "0 9 * * *", instruction: "正文\n收件人：h00914276,t00100002" }, f.session)
    expect(res.statusCode).toBe(200)
    expect(res.json().denied).toEqual([{ id: "t00100002", reason: "recipient_out_of_scope" }])
    const unbound = await f.post("/api/admin/schedule/preview", { cron: "0 9 * * *", instruction: "正文" })
    expect(unbound.statusCode).toBe(200)
    expect(unbound.json().warnings.some((w: string) => w.includes("绑定"))).toBe(true)
    const structured = await f.post("/api/admin/schedule/preview", { cron: "0 9 * * *", instruction: "正文", recipients: ["h00914276"] }, f.session)
    expect(structured.json().recipients).toEqual(["h00914276"])
    await f.app.close()
  })

  it("未提供 accessPolicy（旧回归兼容）：Bearer 创建沿用旧行为（created_by=bearer-token，无标记）", async () => {
    const f = await appAt()
    const res = await f.post("/api/admin/schedule/tasks", GOOD_TASK)
    expect(res.statusCode).toBe(200)
    const task = res.json().task as Record<string, unknown>
    expect(task).toMatchObject({ created_by: "bearer-token", creator_role: "admin", receiver: { type: "private", id: "bearer-token" } })
    expect(task).not.toHaveProperty("origin")
    expect(task).not.toHaveProperty("webOperatorId")
    const body = (await f.get("/api/admin/schedule")).json()
    expect(body.access).toEqual({ governed: false, owner: null, operatorId: null, schedule: false, canManageAgentTasks: false, recipientCandidates: [] })
    expect(body.identity).toBeUndefined()
    await f.app.close()
  })
})
