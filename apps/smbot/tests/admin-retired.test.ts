/**
 * 后台退役接口回归（2026-12 ACP 收口）：
 * - 旧「FAQ 知识治理 / 定时任务 / 模型配置」后台接口不再注册（404）；旧三角色接口固定 410；
 * - /api/admin/status 不再返回 runtime scheduler 字段（调度概况归总览 API）；
 * - 通用配置接口键名归一：module_scan_interval_sec 单数（读取兼容旧复数，保存时清理旧键）；
 * - 现存接口仍正常：鉴权、L2 模板/提示词、日志、PM2 拒绝清单、旧派发回退与审计、不回显令牌。
 */
import Fastify from "fastify"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

const TOKEN = "test-token-value"
const AUTH = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }

async function appAt(opts: {
  dispatchSend?: (account: string, text: string) => Promise<void>
  callbackPort?: number
  /** 严格轨：接线 accessPolicy（治理模式）后的行为用。 */
  governed?: boolean
} = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-retired-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  mkdirSync(path.join(base, "prompts"), { recursive: true })
  mkdirSync(path.join(base, "templates"), { recursive: true })
  writeFileSync(path.join(base, "prompts", "acp-qa.md"), "# ACP 现行提示词\n", "utf8")
  writeFileSync(path.join(base, "prompts", "qa.md"), "# Python 共享回退\n", "utf8")
  writeFileSync(path.join(base, "templates", "acp-help-text.md"), "ACP 能力清单\n", "utf8")
  writeFileSync(path.join(base, "templates", "help-text.md"), "Python 共享帮助\n", "utf8")
  // 旧复数键与退役键写在磁盘配置里（历史现场）；本地 schema 刻意只登记旧复数，模拟共享 schema 落后一个版本
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
    modules_scan_interval_sec: 120,
    faq_path: "data/FAQ.md",
    pi_cwd: "D:/hist/pi",
    ...(opts.governed ? { mr_progress_allowed: ["h00914276"], mr_review_trigger_accounts: ["h00914276"] } : {}),
  }, null, 2))
  writeFileSync(path.join(base, "eabot_config", "config.schema.json"), JSON.stringify({
    properties: {
      group_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      modules_scan_interval_sec: { type: "number", "x-layer": "L1", "x-hot-reload": true },
      role_policies: { type: "object", "x-layer": "L1", "x-hot-reload": false },
      team_workspace_root: { type: "string", "x-layer": "L1", "x-hot-reload": false },
    },
  }, null, 2))
  const loader = new ConfigLoader(base)
  loader.load()
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: TOKEN,
    hostDiagnostics: false,
    ports: {
      host: "127.0.0.1",
      callback: opts.callbackPort ?? DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
    ...(opts.governed ? { accessPolicy: () => null } : {}),
    dispatchSend: opts.dispatchSend,
  })
  const put = (url: string, payload: object) => app.inject({ method: "PUT", url, headers: AUTH, payload })
  const get = (url: string) => app.inject({ method: "GET", url, headers: AUTH })
  return { app, base, loader, put, get }
}

function cfgFile(base: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(base, "eabot_config", "config.json"), "utf8")) as Record<string, unknown>
}

describe("退役接口不再触发", () => {
  it("FAQ / 定时任务 / 模型配置接口未注册（鉴权后仍 404，不是 401 也不是旧语义）", async () => {
    const { app, get, put } = await appAt()
    const gone: Array<[string, "get" | "put"]> = [
      ["/api/admin/faq", "get"], ["/api/admin/faq", "put"],
      ["/api/admin/schedule", "get"], ["/api/admin/schedule", "put"],
      ["/api/admin/schedule/preview", "put"], ["/api/admin/schedule/runs", "get"],
      ["/api/admin/models", "get"], ["/api/admin/models", "put"],
    ]
    for (const [url, method] of gone) {
      const r = method === "get" ? await get(url) : await put(url, {})
      expect(r.statusCode, `${method} ${url}`).toBe(404)
    }
    for (const url of ["/api/admin/schedule/tasks", "/api/admin/models/test", "/api/admin/models/discover"]) {
      const r = await app.inject({ method: "POST", url, headers: AUTH, payload: {} })
      expect(r.statusCode, `POST ${url}`).toBe(404)
    }
    const patch = await app.inject({ method: "PATCH", url: "/api/admin/schedule/tasks/t1", headers: AUTH, payload: {} })
    expect(patch.statusCode).toBe(404)
    const del = await app.inject({ method: "DELETE", url: "/api/admin/schedule/tasks/t1", headers: AUTH, payload: {} })
    expect(del.statusCode).toBe(404)
    await app.close()
  })

  it("旧三角色接口固定 410 并指向新版用户配置", async () => {
    const { app, get, put } = await appAt()
    const g = await get("/api/admin/roles")
    expect(g.statusCode).toBe(410)
    expect(g.json()).toMatchObject({ ok: false })
    expect(g.json().error).toContain("新版用户配置")
    const p = await put("/api/admin/roles", { admins: ["h00914276"] })
    expect(p.statusCode).toBe(410)
    expect(p.json().ok).toBe(false)
    await app.close()
  })

  it("/api/admin/status 不再返回 scheduler 字段（概况归总览 API）", async () => {
    const { app, get } = await appAt()
    const r = await get("/api/admin/status")
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j).not.toHaveProperty("scheduler")
    expect(JSON.stringify(j)).not.toContain("scheduler")
    expect(j.bot.displayName).toBe("服务经理Bot")
    await app.close()
  })
})

describe("通用配置接口：module_scan_interval_sec 单数与旧复数平滑迁移", () => {
  it("GET 只显示单数键：旧复数值折叠为单数值，旧键不再单独出现", async () => {
    const { app, get } = await appAt()
    const r = await get("/api/admin/config")
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.values.module_scan_interval_sec).toBe(120)
    expect(Object.keys(j.values)).not.toContain("modules_scan_interval_sec")
    expect(Object.keys(j.fields)).not.toContain("modules_scan_interval_sec")
    expect(Object.keys(j.fields)).toContain("module_scan_interval_sec")
    await app.close()
  })

  it("PUT 单数键：schema 落后也能保存（以装配为依据），落盘清掉旧复数键", async () => {
    const { app, base, put } = await appAt()
    const r = await put("/api/admin/config", { values: { module_scan_interval_sec: 90 } })
    expect(r.statusCode).toBe(200)
    const saved = cfgFile(base)
    expect(saved.module_scan_interval_sec).toBe(90)
    expect(saved).not.toHaveProperty("modules_scan_interval_sec")
    // 保存后的 GET 仍只显示单数键与新值
    const g = await app.inject({ method: "GET", url: "/api/admin/config", headers: AUTH })
    expect(g.json().values.module_scan_interval_sec).toBe(90)
    await app.close()
  })

  it("PUT 旧复数键（老客户端拼写）按单数落盘，同样清旧键", async () => {
    const { app, base, put } = await appAt()
    const r = await put("/api/admin/config", { values: { modules_scan_interval_sec: 60 } })
    expect(r.statusCode).toBe(200)
    const saved = cfgFile(base)
    expect(saved.module_scan_interval_sec).toBe(60)
    expect(saved).not.toHaveProperty("modules_scan_interval_sec")
    await app.close()
  })

  it("仍生效字段可用：pending_ttl_sec / agent_log_session_ttl_sec / public_sender_max_rounds 可保存", async () => {
    const { app, base, put } = await appAt()
    const r = await put("/api/admin/config", { values: { pending_ttl_sec: 600, agent_log_session_ttl_sec: 900, public_sender_max_rounds: 3 } })
    expect(r.statusCode).toBe(200)
    const saved = cfgFile(base)
    expect(saved.pending_ttl_sec).toBe(600)
    expect(saved.agent_log_session_ttl_sec).toBe(900)
    expect(saved.public_sender_max_rounds).toBe(3)
    await app.close()
  })

  it("退役角色键拒绝（即便 schema 仍认识它们）；未知键仍拒绝", async () => {
    const { app, put } = await appAt()
    const rolePolicies = await put("/api/admin/config", { values: { role_policies: { admin: { bash: "allow" } } } })
    expect(rolePolicies.statusCode).toBe(400)
    expect(rolePolicies.json().retired).toEqual(["role_policies"])
    const root = await put("/api/admin/config", { values: { team_workspace_root: "D:/tmp" } })
    expect(root.statusCode).toBe(400)
    expect(root.json().retired).toEqual(["team_workspace_root"])
    const unknown = await put("/api/admin/config", { values: { not_a_schema_key: 1 } })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().error).toBe("未知配置项")
    expect(unknown.json().unknown).toEqual(["not_a_schema_key"])
    await app.close()
  })

  it("faq_path / pi_cwd 已退役：磁盘旧值兼容读取展示，但不再接受编辑", async () => {
    const { app, base, get, put } = await appAt()
    const g = await get("/api/admin/config")
    expect(g.statusCode).toBe(200)
    expect(g.json().values.faq_path).toBe("data/FAQ.md") // 旧值仍在（只读展示，供迁移排查）
    const faq = await put("/api/admin/config", { values: { faq_path: "data/FAQ2.md" } })
    expect(faq.statusCode).toBe(400)
    expect(faq.json().retired).toEqual(["faq_path"])
    const cwd = await put("/api/admin/config", { values: { pi_cwd: "D:/other" } })
    expect(cwd.statusCode).toBe(400)
    expect(cwd.json().retired).toEqual(["pi_cwd"])
    const after = cfgFile(base)
    expect(after.faq_path).toBe("data/FAQ.md")
    expect(after.pi_cwd).toBe("D:/hist/pi")
    await app.close()
  })

  it("严格轨（治理模式）：MR 专属账号名单键不展示、不可改", async () => {
    const { app, get, put } = await appAt({ governed: true })
    const g = await get("/api/admin/config")
    expect(g.statusCode).toBe(200)
    expect(Object.keys(g.json().values)).not.toContain("mr_progress_allowed")
    expect(Object.keys(g.json().values)).not.toContain("mr_review_trigger_accounts")
    const trigger = await put("/api/admin/config", { values: { mr_review_trigger_accounts: ["z00100001"] } })
    expect(trigger.statusCode).toBe(400)
    expect(trigger.json().rejected).toEqual(["mr_review_trigger_accounts"])
    const progress = await put("/api/admin/config", { values: { mr_progress_allowed: ["z00100001"] } })
    expect(progress.statusCode).toBe(400)
    expect(progress.json().rejected).toEqual(["mr_progress_allowed"])
    await app.close()
  })
})

describe("现存接口仍正常", () => {
  it("L2 模板/提示词浏览与编辑：acp-* 现行项为活跃项，共享回退项可编辑但不计活跃", async () => {
    const { app, get, put } = await appAt()
    const l2 = await get("/api/admin/l2")
    expect(l2.statusCode).toBe(200)
    expect(l2.json().files).toEqual([
      "prompts/acp-qa.md", "prompts/qa.md",
      "templates/acp-help-text.md", "templates/help-text.md",
    ])
    // 活跃清单：现行项在列；共享回退项（Python 侧继续用）不计活跃
    expect(l2.json().active).toContain("prompts/acp-qa.md")
    expect(l2.json().active).toContain("templates/acp-help-text.md")
    expect(l2.json().active).not.toContain("prompts/qa.md")
    expect(l2.json().active).not.toContain("templates/help-text.md")
    const read = await app.inject({ method: "GET", url: "/api/admin/l2-file?path=prompts/acp-qa.md", headers: AUTH })
    expect(read.statusCode).toBe(200)
    expect(read.json().content).toBe("# ACP 现行提示词\n")
    const write = await put("/api/admin/l2-file", { path: "prompts/acp-qa.md", content: "# 新提示词\n" })
    expect(write.statusCode).toBe(200)
    const after = await app.inject({ method: "GET", url: "/api/admin/l2-file?path=prompts/acp-qa.md", headers: AUTH })
    expect(after.json().content).toBe("# 新提示词\n")
    // 共享回退项仍可编辑（留给 Python 侧维护），只是不计活跃
    const shared = await put("/api/admin/l2-file", { path: "templates/help-text.md", content: "Python 共享帮助 v2\n" })
    expect(shared.statusCode).toBe(200)
    const outside = await app.inject({ method: "GET", url: "/api/admin/l2-file?path=eabot_config/config.json", headers: AUTH })
    expect(outside.statusCode).toBe(400)

    const logs = await get("/api/admin/logs?source=nope")
    expect(logs.statusCode).toBe(200)
    expect(logs.json().ok).toBe(false)
    expect(logs.json().sources.length).toBe(6)

    const pm2 = await app.inject({ method: "POST", url: "/api/admin/pm2", headers: AUTH, payload: { action: "restart", confirm: true, name: "weitsmbot" } })
    expect(pm2.statusCode).toBe(403)
    expect(pm2.json().error).toContain("weitsmbot")

    const policy = await get("/api/admin/access-policy")
    expect(policy.statusCode).toBe(200)
    expect(policy.json().ok).toBe(true)
    expect(policy.json()).toHaveProperty("migration")
    await app.close()
  })

  it("旧派发回退（无策略接线）仍工作并全程留审计", async () => {
    const sent: Array<[string, string]> = []
    const { app, base, get } = await appAt({ dispatchSend: async (account, text) => { sent.push([account, text]) } })
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/admin/dispatch", headers: AUTH, payload })
    const noConfirm = await post({ recipient: "z00100001", text: "你好" })
    expect(noConfirm.statusCode).toBe(400)
    const badAcct = await post({ recipient: "not-an-account!", text: "你好", confirm: true })
    expect(badAcct.statusCode).toBe(400)
    expect(sent).toHaveLength(0)
    const ok = await post({ recipient: "z00100001", text: "管理员交办：请查收结论。", confirm: true })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().role).toBe("guest")
    expect(sent).toEqual([["z00100001", "管理员交办：请查收结论。"]])

    const audit = await get("/api/admin/audit")
    expect(audit.statusCode).toBe(200)
    const records = audit.json().records as Array<{ action: string; allowed: boolean; target: string }>
    const dispatchRecs = records.filter((r) => r.action === "dispatch")
    expect(dispatchRecs.some((r) => !r.allowed)).toBe(true)
    expect(dispatchRecs.at(-1)).toMatchObject({ allowed: true, target: "z00100001" })
    expect(readAdminAudit(base, 500).length).toBe(records.length)
    await app.close()
  })

  it("没有注入派发通道时拒绝（500 + 拒绝审计），不转发到旧回调端口", async () => {
    const received: Array<{ host: string }> = []
    const srv = createServer((req, res) => {
      let body = ""
      req.on("data", (c) => { body += String(c) })
      req.on("end", () => {
        received.push({ host: String(req.headers.host || "") })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
    const port = (srv.address() as { port: number }).port
    const { app, base } = await appAt({ callbackPort: port })
    try {
      const r = await app.inject({
        method: "POST", url: "/api/admin/dispatch", headers: AUTH,
        payload: { recipient: "a00000001", text: "回环派发测试", confirm: true },
      })
      expect(r.statusCode).toBe(500)
      expect(received).toEqual([])
      expect(readAdminAudit(base, 10).at(-1)).toMatchObject({ action: "dispatch", allowed: false, target: "a00000001" })
    } finally {
      await app.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  })

  it("后台接口不回显令牌明文", async () => {
    const { app, get } = await appAt({ dispatchSend: async () => {} })
    await app.inject({ method: "POST", url: "/api/admin/dispatch", headers: AUTH, payload: { recipient: "a00000001", text: "审计内容", confirm: true } })
    for (const url of ["/api/admin/config", "/api/admin/audit", "/api/admin/status"]) {
      const r = await get(url)
      expect(r.statusCode, url).toBe(200)
      expect(r.body, url).not.toContain(TOKEN)
    }
    await app.close()
  })
})
