/**
 * 后台定时任务 API（定时任务 v1）：
 * - GET 概览（含数据模式/调度器开关/执行记录路径）
 * - POST/PATCH/DELETE 用户任务 CRUD（默认值、校验、审计、系统任务只读）
 * - PUT 仅系统任务表（合并保留未知字段；隔离模式拒绝；不再接受 user）
 * - POST 预览（下次执行时间 + 收件人解析）
 * - GET 执行记录
 * 全部使用临时基目录，绝不读写仓库 data/。
 */
import Fastify from "fastify"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

interface FixtureOpts {
  mode?: "isolated" | "shared"
  system?: Record<string, unknown> | null
  user?: Record<string, unknown> | null
  state?: Record<string, unknown> | null
  /** 预置执行记录（每项一行 JSON）。 */
  runs?: Array<Record<string, unknown>>
  schedulerEnabled?: boolean
}

const DEFAULT_SYSTEM = {
  timezone: "Asia/Shanghai",
  tick_sec: 60,
  note: "keep-me",
  tasks: [{ id: "sys-1", cron: "0 9 * * *", enabled: true, action: "ping" }],
}

function dataDirOf(base: string, mode: "isolated" | "shared"): string {
  return mode === "shared" ? path.join(base, "data") : path.join(base, "data", "smbot-dev")
}

async function appAt(opts: FixtureOpts = {}) {
  const mode = opts.mode ?? "isolated"
  const base = mkdtempSync(path.join(tmpdir(), "smbot-admin-schedule-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  const dataDir = dataDirOf(base, mode)
  if (opts.system !== null) {
    writeFileSync(path.join(base, "data", "tasks.json"), JSON.stringify(opts.system ?? DEFAULT_SYSTEM, null, 2), "utf8")
  }
  if (opts.user) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(path.join(dataDir, "tasks_user.json"), JSON.stringify(opts.user, null, 2), "utf8")
  }
  if (opts.state) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(path.join(dataDir, "smbot_scheduler_state.json"), JSON.stringify(opts.state, null, 2), "utf8")
  }
  if (opts.runs) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(path.join(dataDir, "scheduler_runs.jsonl"), opts.runs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")
  }
  const env: NodeJS.Dict<string> = { SMBOT_DATA_MODE: mode }
  if (opts.schedulerEnabled) env.SMBOT_SCHEDULER = "1"
  const loader = new ConfigLoader(base)
  loader.load()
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
    env,
  })
  const header = { authorization: "Bearer test-token-value", "content-type": "application/json" }
  const get = (url: string) => app.inject({ method: "GET", url, headers: header })
  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, headers: header, payload: payload as never })
  const patch = (url: string, payload: unknown) => app.inject({ method: "PATCH", url, headers: header, payload: payload as never })
  const del = (url: string) => app.inject({ method: "DELETE", url, headers: { authorization: "Bearer test-token-value" } })
  const put = (url: string, payload: unknown) => app.inject({ method: "PUT", url, headers: header, payload: payload as never })
  return { app, base, dataDir, get, post, patch, del, put }
}

/** 从文件读用户任务表。 */
function readUserTasks(dataDir: string): Array<Record<string, unknown>> {
  const raw = JSON.parse(readFileSync(path.join(dataDir, "tasks_user.json"), "utf8")) as { tasks?: Array<Record<string, unknown>> }
  return raw.tasks ?? []
}

const GOOD_TASK = { label: "每日汇总", cron: "0 9 * * *", instruction: "汇总待我检视的 MR\n收件人：h00914276,z00100001" }

describe("admin schedule api（定时任务 v1）", () => {
  it("GET 隔离模式：路径落在 data/smbot-dev，标明不可写系统任务表", async () => {
    const { app, base, get } = await appAt({ state: { tasks: { "sys-1": { lastRun: "x" } } } })
    const res = await get("/api/admin/schedule")
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.mode).toBe("isolated")
    expect(body.canWriteSystem).toBe(false)
    expect(body.schedulerEnabled).toBe(false)
    expect(body.userTasksPresent).toBe(false)
    expect(body.user).toEqual({ tasks: [] })
    expect(body.state).toEqual({ tasks: { "sys-1": { lastRun: "x" } } })
    expect(body.paths.system).toBe(path.join(base, "data", "tasks.json"))
    expect(body.paths.user).toBe(path.join(base, "data", "smbot-dev", "tasks_user.json"))
    expect(body.paths.schedulerState).toBe(path.join(base, "data", "smbot-dev", "smbot_scheduler_state.json"))
    expect(body.paths.runs).toBe(path.join(base, "data", "smbot-dev", "scheduler_runs.jsonl"))
    await app.close()
  })

  it("GET 共享模式：路径落在 data/，系统任务表可写，调度器开关跟随 SMBOT_SCHEDULER", async () => {
    const { app, base, get } = await appAt({
      mode: "shared", schedulerEnabled: true,
      user: { tasks: [{ id: "usr-1", cron: "0 10 * * *", action: "note" }] },
    })
    const body = (await get("/api/admin/schedule")).json()
    expect(body.mode).toBe("shared")
    expect(body.canWriteSystem).toBe(true)
    expect(body.schedulerEnabled).toBe(true)
    expect(body.userTasksPresent).toBe(true)
    expect(body.paths.user).toBe(path.join(base, "data", "tasks_user.json"))
    expect(body.paths.runs).toBe(path.join(base, "data", "scheduler_runs.jsonl"))
    expect(body.system.tasks[0].id).toBe("sys-1")
    expect(body.user.tasks[0].id).toBe("usr-1")
    await app.close()
  })

  it("POST /tasks：按默认值创建（管理员不自动收通知），写入用户任务表并审计", async () => {
    const { app, base, dataDir, post } = await appAt({ system: null })
    const res = await post("/api/admin/schedule/tasks", GOOD_TASK)
    expect(res.statusCode).toBe(200)
    const task = res.json().task as Record<string, unknown>
    expect(String(task.id)).toMatch(/^web_[0-9a-z]+_[0-9a-f]{6}$/)
    expect(task).toMatchObject({
      label: GOOD_TASK.label, cron: "0 9 * * *", enabled: true, action: "agent", send_via: "bot",
      notify_on: "never", raw_notify: false, catchup: true, catchup_window_sec: 3600, timeout_sec: 600, retries: 1,
      creator_role: "admin", created_by: "bearer-token", chat_key: "",
    })
    expect(task.receiver).toEqual({ type: "private", id: "bearer-token" })
    expect(task.recipients).toEqual(["h00914276", "z00100001"])
    expect(task.instruction).toContain("收件人：")
    expect(task.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    const saved = readUserTasks(dataDir)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.id).toBe(task.id)
    const audit = readAdminAudit(base).find((r) => r.action === "schedule-task-create")
    expect(audit).toBeTruthy()
    expect(audit!.category).toBe("定时任务")
    expect(audit!.target).toBe(String(task.id))
    expect(audit!.scope).toContain("收件人=h00914276,z00100001")
    await app.close()
  })

  it("POST /tasks：无收件人行的任务也默认 notify_on=never（只执行不通知）", async () => {
    const { app, post } = await appAt({ system: null })
    const res = await post("/api/admin/schedule/tasks", { ...GOOD_TASK, instruction: "只执行不通知的巡检" })
    expect(res.statusCode).toBe(200)
    expect(res.json().task.recipients).toEqual([])
    expect(res.json().task.notify_on).toBe("never")
    await app.close()
  })

  it("POST /tasks：字段校验 400（标题/内容/cron/超时/重试/收件人行）", async () => {
    const { app, post } = await appAt({ system: null })
    const bad = [
      { ...GOOD_TASK, label: "   " },
      { ...GOOD_TASK, label: "长".repeat(81) },
      { ...GOOD_TASK, instruction: "  " },
      { ...GOOD_TASK, cron: "bad" },
      { ...GOOD_TASK, timeout_sec: 30 },
      { ...GOOD_TASK, retries: 4 },
      { ...GOOD_TASK, instruction: "正文\n收件人：" },
      { ...GOOD_TASK, instruction: "收件人：h00914276" },
      { ...GOOD_TASK, instruction: "正文\n收件人：1022664912033419453" },
      { ...GOOD_TASK, enabled: "yes" },
    ]
    for (const payload of bad) {
      const res = await post("/api/admin/schedule/tasks", payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(res.json().ok).toBe(false)
    }
    await app.close()
  })

  it("POST /tasks：自定义 id 重复或与系统任务冲突 409", async () => {
    const { app, post } = await appAt({
      system: DEFAULT_SYSTEM,
      user: { tasks: [{ id: "dup-1", cron: "0 8 * * *", action: "x" }] },
    })
    const a = await post("/api/admin/schedule/tasks", { ...GOOD_TASK, id: "dup-1" })
    expect(a.statusCode).toBe(409)
    const b = await post("/api/admin/schedule/tasks", { ...GOOD_TASK, id: "sys-1" })
    expect(b.statusCode).toBe(409)
    const c = await post("/api/admin/schedule/tasks", { ...GOOD_TASK, id: "bad id!" })
    expect(c.statusCode).toBe(400)
    const ok = await post("/api/admin/schedule/tasks", { ...GOOD_TASK, id: "custom-1" })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().task.id).toBe("custom-1")
    await app.close()
  })

  it("PATCH /tasks/:id：改标题/频率/内容（重算收件人）并审计；系统任务 409、不存在 404", async () => {
    const { app, base, dataDir, post, patch } = await appAt({ system: DEFAULT_SYSTEM })
    const created = (await post("/api/admin/schedule/tasks", GOOD_TASK)).json().task as Record<string, unknown>
    const id = String(created.id)
    const res = await patch(`/api/admin/schedule/tasks/${id}`, {
      label: "改名", cron: "30 8 * * 1-5", instruction: "新内容\n收件人:h12345678",
    })
    expect(res.statusCode).toBe(200)
    const task = res.json().task as Record<string, unknown>
    expect(task).toMatchObject({ label: "改名", cron: "30 8 * * 1-5", recipients: ["h12345678"] })
    expect(readUserTasks(dataDir).find((t) => t.id === id)).toMatchObject({ label: "改名", recipients: ["h12345678"] })
    const audit = readAdminAudit(base).filter((r) => r.action === "schedule-task-update").pop()!
    expect(audit.target).toBe(id)
    expect(audit.scope).toContain("label=改名")
    expect((await patch("/api/admin/schedule/tasks/sys-1", { label: "x" })).statusCode).toBe(409)
    expect((await patch("/api/admin/schedule/tasks/nope", { label: "x" })).statusCode).toBe(404)
    expect((await patch(`/api/admin/schedule/tasks/${id}`, { id: "other" })).statusCode).toBe(400)
    expect((await patch(`/api/admin/schedule/tasks/${id}`, { instruction: "收件人：h00914276" })).statusCode).toBe(400)
    await app.close()
  })

  it("DELETE /tasks/:id：删除用户任务；系统任务 409、不存在 404", async () => {
    const { app, base, dataDir, post, del } = await appAt({ system: DEFAULT_SYSTEM })
    const id = String((await post("/api/admin/schedule/tasks", GOOD_TASK)).json().task.id)
    expect((await del("/api/admin/schedule/tasks/sys-1")).statusCode).toBe(409)
    expect((await del("/api/admin/schedule/tasks/nope")).statusCode).toBe(404)
    const res = await del(`/api/admin/schedule/tasks/${id}`)
    expect(res.statusCode).toBe(200)
    expect(res.json().deleted).toBe(id)
    expect(readUserTasks(dataDir)).toHaveLength(0)
    const audit = readAdminAudit(base).filter((r) => r.action === "schedule-task-delete").pop()!
    expect(audit.target).toBe(id)
    await app.close()
  })

  it("PUT /schedule：隔离模式拒绝写系统任务表（409 + 拒绝审计），且不改文件", async () => {
    const { app, base, put } = await appAt({ system: DEFAULT_SYSTEM })
    const res = await put("/api/admin/schedule", { system: { tasks: [{ id: "sys-9", cron: "0 9 * * *", action: "ping" }] } })
    expect(res.statusCode).toBe(409)
    const file = path.join(base, "data", "tasks.json")
    expect(JSON.parse(readFileSync(file, "utf8")).tasks[0].id).toBe("sys-1")
    const audit = readAdminAudit(base).find((r) => r.action === "schedule-write" && !r.allowed)
    expect(audit).toBeTruthy()
    expect(audit!.scope).toContain("隔离模式")
    await app.close()
  })

  it("PUT /schedule：不再接受 user（400 + 拒绝审计），提示改用 /tasks", async () => {
    const { app, base, put } = await appAt({ mode: "shared" })
    const res = await put("/api/admin/schedule", { user: { tasks: [] } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain("/api/admin/schedule/tasks")
    const audit = readAdminAudit(base).find((r) => r.action === "schedule-write" && !r.allowed)
    expect(audit!.scope).toContain("不再支持直接写用户任务表")
    await app.close()
  })

  it("PUT /schedule 共享模式：只写 system.tasks，保留 timezone/tick_sec/未知顶层字段；格式 2 空格+换行", async () => {
    const { app, base, put } = await appAt({ mode: "shared", system: DEFAULT_SYSTEM })
    const res = await put("/api/admin/schedule", { system: { tasks: [{ id: "sys-2", cron: "30 8 * * 1", action: "ping" }] } })
    expect(res.statusCode).toBe(200)
    const text = readFileSync(path.join(base, "data", "tasks.json"), "utf8")
    expect(text.endsWith("\n")).toBe(true)
    expect(text).toBe(JSON.stringify({
      timezone: "Asia/Shanghai", tick_sec: 60, note: "keep-me",
      tasks: [{ id: "sys-2", cron: "30 8 * * 1", action: "ping" }],
    }, null, 2) + "\n")
    const audit = readAdminAudit(base).find((r) => r.action === "schedule-write" && r.allowed)!
    expect(audit.scope).toContain("系统任务 1→1 条")
    await app.close()
  })

  it("PUT /schedule 共享模式：系统任务表校验失败 400 且不写文件", async () => {
    const { app, base, put } = await appAt({ mode: "shared", system: DEFAULT_SYSTEM })
    const before = readFileSync(path.join(base, "data", "tasks.json"), "utf8")
    const cases = [
      { tasks: [{ id: "a", cron: "0 9 * * *", action: "x" }, { id: "a", cron: "0 9 * * *", action: "x" }] },
      { tasks: [{ id: "a", cron: "bad", action: "x" }] },
      { tasks: [{ id: "a", cron: "0 9 * * *" }] },
      { tasks: [{ id: "a", cron: "0 9 * * *", action: "agent" }] },
      { tasks: "nope" },
    ]
    for (const system of cases) {
      const res = await put("/api/admin/schedule", { system })
      expect(res.statusCode, JSON.stringify(system)).toBe(400)
      expect(res.json().fields?.length).toBeGreaterThan(0)
    }
    expect(readFileSync(path.join(base, "data", "tasks.json"), "utf8")).toBe(before)
    await app.close()
  })

  it("PUT /schedule 共享模式：时区/心跳非法 400 且不写文件", async () => {
    const { app, base, put } = await appAt({ mode: "shared", system: DEFAULT_SYSTEM })
    const file = path.join(base, "data", "tasks.json")
    const before = readFileSync(file, "utf8")
    const cases = [
      { timezone: "Not/AZone", tasks: [] },
      { timezone: "", tasks: [] },
      { timezone: 42, tasks: [] },
      { tick_sec: 4, tasks: [] },
      { tick_sec: 3601, tasks: [] },
      { tick_sec: 30.5, tasks: [] },
      { tick_sec: "30", tasks: [] },
    ]
    for (const system of cases) {
      const res = await put("/api/admin/schedule", { system })
      expect(res.statusCode, JSON.stringify(system)).toBe(400)
      expect(res.json().fields?.length).toBeGreaterThan(0)
    }
    expect(readFileSync(file, "utf8")).toBe(before)
    await app.close()
  })

  it("PUT /schedule 共享模式：并发写串行化，未知顶层字段不互相覆盖", async () => {
    const { app, base, put } = await appAt({ mode: "shared", system: DEFAULT_SYSTEM })
    const [r1, r2] = await Promise.all([
      put("/api/admin/schedule", { system: { tasks: [{ id: "sys-a", cron: "0 9 * * *", action: "ping" }], extra_a: 1 } }),
      put("/api/admin/schedule", { system: { tasks: [{ id: "sys-b", cron: "0 10 * * *", action: "ping" }], extra_b: 2 } }),
    ])
    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    const raw = JSON.parse(readFileSync(path.join(base, "data", "tasks.json"), "utf8"))
    // 第二次 PUT 必须读到第一次的结果，才能把两个未知字段都保留下来（无锁时会丢一个）。
    expect(raw.extra_a).toBe(1)
    expect(raw.extra_b).toBe(2)
    expect(raw.note).toBe("keep-me")
    expect(raw.timezone).toBe("Asia/Shanghai")
    const ids = raw.tasks.map((t: { id: string }) => t.id)
    expect([["sys-a"], ["sys-b"]]).toContainEqual(ids)
    await app.close()
  })

  it("PUT /schedule：缺 system 400", async () => {
    const { app, put } = await appAt({ mode: "shared" })
    const res = await put("/api/admin/schedule", {})
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe("需要 system")
    await app.close()
  })

  it("POST /preview：返回 3 次本地时间、收件人、清理后正文与提示", async () => {
    const { app, post } = await appAt({ system: null })
    const res = await post("/api/admin/schedule/preview", {
      cron: "0 9 * * *", instruction: "汇总待办\n收件人：h00914276，z00100001、h00914276",
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.nextRuns).toHaveLength(3)
    for (const t of body.nextRuns) expect(t).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(body.recipients).toEqual(["h00914276", "z00100001"])
    expect(body.cleanedInstruction).toBe("汇总待办")
    expect(body.warnings).toContain("收件人「h00914276」重复，已去重")
    expect(body.errors).toEqual([])
    await app.close()
  })

  it("POST /preview：cron 非法 400；收件人问题 200 且 errors 非空", async () => {
    const { app, post } = await appAt({ system: null })
    expect((await post("/api/admin/schedule/preview", { cron: "bad" })).statusCode).toBe(400)
    expect((await post("/api/admin/schedule/preview", { cron: "" })).statusCode).toBe(400)
    const res = await post("/api/admin/schedule/preview", { cron: "0 9 * * *", instruction: "正文\n收件人：" })
    expect(res.statusCode).toBe(200)
    expect(res.json().errors).toContain("收件人行未填写工号（如需只执行不通知，请删除整行）")
    const empty = await post("/api/admin/schedule/preview", { cron: "0 9 * * *", instruction: "收件人：h00914276" })
    expect(empty.json().errors).toContain("任务内容为空：去掉收件人行后没有可执行的正文")
    await app.close()
  })

  it("GET /runs：无文件返回空；有记录时最新在前、按 taskId 过滤、limit 校验", async () => {
    const { app, get } = await appAt({ system: null })
    const empty = await get("/api/admin/schedule/runs")
    expect(empty.statusCode).toBe(200)
    expect(empty.json().runs).toEqual([])
    await app.close()

    const fixture = await appAt({
      system: null,
      runs: [
        { run_id: "r1", task_id: "t1", status: "ok", result: "一" },
        { run_id: "r2", task_id: "t2", status: "ok", result: "二" },
        { run_id: "r3", task_id: "t1", status: "failed", result: "三" },
      ],
    })
    const all = await fixture.get("/api/admin/schedule/runs")
    expect(all.json().runs.map((r: { run_id: string }) => r.run_id)).toEqual(["r3", "r2", "r1"])
    const only = await fixture.get("/api/admin/schedule/runs?taskId=t1&limit=1")
    expect(only.json().runs.map((r: { run_id: string }) => r.run_id)).toEqual(["r3"])
    expect((await fixture.get("/api/admin/schedule/runs?limit=0")).statusCode).toBe(400)
    expect((await fixture.get("/api/admin/schedule/runs?limit=501")).statusCode).toBe(400)
    await fixture.app.close()
  })

  it("用户任务表内容保留：PATCH 不改其它任务的未知字段", async () => {
    const { app, dataDir, post, patch } = await appAt({
      system: null,
      user: { timezone: "Asia/Shanghai", custom: "keep", tasks: [{ id: "old", cron: "0 7 * * *", action: "x", label: "旧", extra: 1 }] },
    })
    const created = String((await post("/api/admin/schedule/tasks", GOOD_TASK)).json().task.id)
    expect((await patch(`/api/admin/schedule/tasks/${created}`, { label: "新标题" })).statusCode).toBe(200)
    const raw = JSON.parse(readFileSync(path.join(dataDir, "tasks_user.json"), "utf8"))
    expect(raw.custom).toBe("keep")
    expect(raw.timezone).toBe("Asia/Shanghai")
    expect(raw.tasks.find((t: { id: string }) => t.id === "old")).toMatchObject({ label: "旧", extra: 1 })
    expect(raw.tasks.some((t: { id: string }) => t.id === created)).toBe(true)
    expect(existsSync(path.join(dataDir, "tasks_user.json"))).toBe(true)
    await app.close()
  })

  it("需要登录：无 token 401", async () => {
    const { app } = await appAt()
    const res = await app.inject({ method: "GET", url: "/api/admin/schedule" })
    expect(res.statusCode).toBe(401)
    await app.close()
  })
})
