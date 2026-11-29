import Fastify from "fastify"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

/**
 * 临时目录夹具：绝不读写仓库 data/ 下现网运行时文件。
 * 可选写入 data/tasks.json、data/tasks_user.json、data/scheduler_state.json 来模拟各文件存在情况。
 */
async function appAt(opts: { tasksUser?: boolean; schedulerState?: boolean } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-admin-schedule-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  writeFileSync(path.join(base, "data", "tasks.json"), JSON.stringify({
    tasks: [{ id: "sys-1", schedule: "0 9 * * *", enabled: true, action: "ping" }],
  }, null, 2))
  if (opts.tasksUser) {
    writeFileSync(path.join(base, "data", "tasks_user.json"), JSON.stringify({
      tasks: [{ id: "usr-1", schedule: "0 10 * * *", enabled: false, action: "note" }],
    }, null, 2))
  }
  if (opts.schedulerState) {
    writeFileSync(path.join(base, "data", "scheduler_state.json"), JSON.stringify({
      tasks: { "sys-1": { lastRun: "2026-11-29T09:00:00+08:00" } },
    }, null, 2))
  }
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
  })
  return { app, base }
}

const auth = { authorization: "Bearer test-token-value", "content-type": "application/json" }

describe("admin schedule api", () => {
  it("GET returns system/user/state/paths/userTasksPresent with all files present", async () => {
    const { app, base } = await appAt({ tasksUser: true, schedulerState: true })
    const res = await app.inject({ method: "GET", url: "/api/admin/schedule", headers: auth })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.system).toEqual({ tasks: [{ id: "sys-1", schedule: "0 9 * * *", enabled: true, action: "ping" }] })
    expect(body.user).toEqual({ tasks: [{ id: "usr-1", schedule: "0 10 * * *", enabled: false, action: "note" }] })
    expect(body.state).toEqual({ tasks: { "sys-1": { lastRun: "2026-11-29T09:00:00+08:00" } } })
    expect(body.userTasksPresent).toBe(true)
    expect(body.paths.system).toBe(path.join(base, "data", "tasks.json"))
    expect(body.paths.user).toBe(path.join(base, "data", "tasks_user.json"))
    expect(body.paths.schedulerState).toBe(path.join(base, "data", "scheduler_state.json"))
    await app.close()
  })

  it("GET defaults when tasks_user/scheduler_state missing", async () => {
    const { app } = await appAt()
    const res = await app.inject({ method: "GET", url: "/api/admin/schedule", headers: auth })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.user).toEqual({ tasks: [] })
    expect(body.state).toEqual({})
    expect(body.userTasksPresent).toBe(false)
    await app.close()
  })

  it("PUT { system } writes tasks file (2-space JSON + trailing newline) and audits", async () => {
    const { app, base } = await appAt()
    const next = { tasks: [{ id: "sys-2", schedule: "30 8 * * 1", enabled: true, action: "ping" }] }
    const res = await app.inject({
      method: "PUT", url: "/api/admin/schedule", headers: auth, payload: { system: next },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
    const file = path.join(base, "data", "tasks.json")
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(next, null, 2) + "\n")
    const audit = readAdminAudit(base)
    const rec = audit.find((r) => r.action === "schedule-write" && r.allowed)
    expect(rec).toBeTruthy()
    expect(rec!.category).toBe("定时任务")
    expect(rec!.operator).toBe("bearer-token")
    expect(rec!.scope).toContain("系统任务 1→1 条")
    expect(rec!.scope).toContain("用户任务 0→-1 条")
    await app.close()
  })

  it("PUT without system/user returns 400 and records rejection audit", async () => {
    const { app, base } = await appAt()
    const res = await app.inject({ method: "PUT", url: "/api/admin/schedule", headers: auth, payload: {} })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain("需要 system 或 user")
    const audit = readAdminAudit(base)
    const rec = audit.find((r) => r.action === "schedule-write" && !r.allowed)
    expect(rec).toBeTruthy()
    expect(rec!.category).toBe("定时任务")
    expect(rec!.scope).toContain("缺少 system/user，被拒绝")
    await app.close()
  })
})
