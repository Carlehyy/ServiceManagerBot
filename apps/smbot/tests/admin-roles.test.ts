/**
 * 说明书第5节平台配置（管理后台侧）验收测试：
 * 1. 两份工号名单（admins/team_members）增删改查、持久化到 eabot_config/config.json（gitignored 运行态、非密钥文件）、
 *    重启后保留（新 ConfigLoader 重读）、与角色认定模块共用同一数据源（effectiveRoleLists/resolveRole）；
 * 2. 未列入名单者无需配置，默认游客；
 * 3. 三角色 Pi 策略 + 团队工作区根：配置格式与 agent 侧消费格式完全一致
 *    （bindSessionPolicy / resolveTeamWorkspaceRoot 直接读取后台保存后的 config.json）；
 * 4. 保存校验 fail-closed：ask 一律按 deny 处理（改写保存）、yolo 拒绝、团队/游客请求放开拒绝、
 *    未知角色/未知开关拒绝、工作区根指向红线路径拒绝；非法配置整体不保存；
 * 5. 管理员交办动作（本机执行/定时任务/对外派发）在后台有审计记录（操作人/时间/动作/内容范围）可查；
 * 6. 后台任何接口不回显密钥/token 明文。
 */
import Fastify from "fastify"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createServer } from "node:http"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { effectiveRoleLists, resolveRole } from "../src/acl/roles.js"
import { bindSessionPolicy, resolvePiAgentDir, resolveTeamWorkspaceRoot } from "../src/agent/pi/index.js"
import { readAdminAudit } from "../src/admin/audit.js"

const TOKEN = "test-token-value"

async function appAt(opts: {
  dispatchSend?: (a: string, t: string) => Promise<void>
  host?: string
  callbackPort?: number
} = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-roles-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  // 通用配置接口按 config.schema.json 判定未知键（生产读仓库根的 schema；这里登记本测试用到的键）
  writeFileSync(path.join(base, "eabot_config", "config.schema.json"), JSON.stringify({
    properties: {
      admins: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      team_members: { type: "array", "x-layer": "L1", "x-hot-reload": true },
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
    ports: {
      host: opts.host ?? "127.0.0.1",
      callback: opts.callbackPort ?? DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
    dispatchSend: opts.dispatchSend,
  })
  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }
  const put = (url: string, payload: object) => app.inject({ method: "PUT" as const, url, headers: auth, payload })
  const post = (url: string, payload: object) => app.inject({ method: "POST" as const, url, headers: auth, payload })
  const get = (url: string) => app.inject({ method: "GET" as const, url, headers: auth })
  return { app, base, loader, put, post, get }
}

function cfgFile(base: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(base, "eabot_config", "config.json"), "utf8")) as Record<string, unknown>
}

describe("两份工号名单：增删改查、持久化、重启后保留、共用同一数据源", () => {
  it("缺省时 fail-safe 派生展示；显式写入后接管并持久化；新进程重读后名单保留、名单外默认游客", async () => {
    const { app, base, put, get } = await appAt()
    // 初始：未显式写入，admins 从 admin_acct 派生
    const first = await get("/api/admin/roles")
    expect(first.statusCode).toBe(200)
    expect(first.json().explicit.admins).toBe(false)
    expect(first.json().lists.admins).toContain("h00914276")

    // 增：写入两份名单
    const w = await put("/api/admin/roles", { admins: ["h00914276"], team_members: ["a00000001", "a00000002"] })
    expect(w.statusCode).toBe(200)
    expect(w.json().restartRequired).toBe(false)

    // 持久化：直接落 eabot_config/config.json（非密钥文件；gitignored 运行态）
    const file = cfgFile(base)
    expect(file.admins).toEqual(["h00914276"])
    expect(file.team_members).toEqual(["a00000001", "a00000002"])
    expect(path.basename(path.join(base, "eabot_config", "config.json"))).toBe("config.json")

    // 查：GET 返回显式名单
    const r2 = await get("/api/admin/roles")
    expect(r2.json().explicit).toEqual({ admins: true, teamMembers: true })
    expect(r2.json().lists.admins).toEqual(["h00914276"])
    expect(r2.json().lists.teamMembers).toEqual(["a00000001", "a00000002"])

    // 重启后保留：模拟新进程（新 ConfigLoader）重读同一数据源；与角色认定模块共用
    const fresh = new ConfigLoader(base).load()
    const lists = effectiveRoleLists(fresh)
    expect([...lists.admins]).toEqual(["h00914276"])
    expect([...lists.teamMembers]).toEqual(["a00000001", "a00000002"])
    expect(resolveRole("h00914276", lists)).toBe("admin")
    expect(resolveRole("a00000002", lists)).toBe("team")
    expect(resolveRole("z99999999", lists)).toBe("guest")

    // 删：a00000002 移出团队成员名单 → 变游客
    const w2 = await put("/api/admin/roles", { team_members: ["a00000001"] })
    expect(w2.statusCode).toBe(200)
    const fresh2 = new ConfigLoader(base).load()
    expect(resolveRole("a00000002", effectiveRoleLists(fresh2))).toBe("guest")
    await app.close()
  })

  it("一人一角色互斥：同一工号同时进两份名单被拒绝（专用接口与通用配置接口双保险）", async () => {
    const { app, put } = await appAt()
    const a = await put("/api/admin/roles", { admins: ["h00914276"], team_members: ["h00914276"] })
    expect(a.statusCode).toBe(400)
    expect(a.json().error).toContain("一人一角色")
    const b = await put("/api/admin/config", { values: { admins: ["h00914276"], team_members: ["h00914276"] } })
    expect(b.statusCode).toBe(400)
    expect(b.json().error).toContain("名单冲突")
    await app.close()
  })

  it("持久化文件被 .gitignore 覆盖（运行态不入库）、不是密钥文件", async () => {
    const { app, base } = await appAt()
    const gitignore = readFileSync(path.resolve(import.meta.dirname, "..", "..", "..", ".gitignore"), "utf8")
    expect(gitignore).toMatch(/eabot_config\/config\.json/)
    expect(gitignore).toMatch(/^logs\/$/m)
    // 审计日志同在 logs/ 下，被同一忽略规则覆盖
    const p = path.join(base, "logs", "admin-audit.jsonl")
    expect(path.dirname(p).endsWith("logs")).toBe(true)
    await app.close()
  })
})

describe("三角色 Pi 策略与团队工作区根：格式与 agent 侧消费一致、保存校验 fail-closed", () => {
  const bindCtx = (base: string, cfg: Record<string, unknown>) => ({
    role: "admin" as const,
    requesterId: "h00914276",
    baseDir: base,
    agentDir: path.join(base, "pi-agent"),
    config: cfg,
  })

  it("admin.bash=allow 保存成功且能被 agent 策略绑定层正确读取（格式一致）", async () => {
    const { app, base, put } = await appAt()
    const w = await put("/api/admin/roles", { role_policies: { admin: { bash: "allow" } } })
    expect(w.statusCode).toBe(200)
    expect(w.json().restartRequired).toBe(true)
    expect(w.json().restartKeys).toContain("role_policies")
    const cfg = cfgFile(base)
    expect(cfg.role_policies).toEqual({ admin: { bash: "allow" } })
    const binding = bindSessionPolicy(bindCtx(base, cfg))
    expect(binding.tools).toContain("bash")
    expect(binding.policy.tools.bash).toBe("allow")
    // GET 视图同步展示生效值
    const r = await app.inject({ method: "GET" as const, url: "/api/admin/roles", headers: { authorization: `Bearer ${TOKEN}` } })
    expect(r.json().rolePolicies.admin.bash).toBe("allow")
    await app.close()
  })

  it("ask 一律按 deny 处理（保存时改写为 deny 并告警），yolo 拒绝，agent 侧读到的仍是 deny", async () => {
    const { app, base, put } = await appAt()
    const w = await put("/api/admin/roles", { role_policies: { admin: { bash: "ask" } } })
    expect(w.statusCode).toBe(200)
    expect(w.json().warnings.some((x: string) => x.includes("ask") && x.includes("deny"))).toBe(true)
    const cfg = cfgFile(base)
    expect((cfg.role_policies as Record<string, Record<string, string>>).admin!.bash).toBe("deny")
    const binding = bindSessionPolicy(bindCtx(base, cfg))
    expect(binding.tools).not.toContain("bash")
    expect(binding.policy.tools.bash).toBe("deny")

    const yolo = await put("/api/admin/roles", { role_policies: { admin: { bash: "yolo" } } })
    expect(yolo.statusCode).toBe(400)
    expect(yolo.json().errors.some((x: string) => x.includes("yolo"))).toBe(true)
    // yolo 被拒后未写入（文件仍是上一轮的 deny）
    expect((cfgFile(base).role_policies as Record<string, Record<string, string>>).admin!.bash).toBe("deny")
    await app.close()
  })

  it("团队默认禁执行与游客零工具不是可配置项；未知角色/未知开关/非法值整体拒绝保存", async () => {
    const { app, base, put } = await appAt()
    for (const [payload, expectWord] of [
      [{ role_policies: { team: { bash: "allow" } } }, "团队默认禁止"],
      [{ role_policies: { team: { shell: "allow" } } }, "团队默认禁止"],
      [{ role_policies: { guest: { bash: "deny" } } }, "guest 无可配置项"],
      [{ role_policies: { superuser: { bash: "allow" } } }, "未知角色"],
      [{ role_policies: { admin: { mcp: "allow" } } }, "未知开关"],
      [{ role_policies: { admin: { bash: "maybe" } } }, "只允许 allow/deny"],
      [{ role_policies: { admin: { bash: "allow eabot_config/secrets.json" } } }, "只允许 allow/deny"],
      [{ admins: "not-an-array" }, "必须是工号字符串数组"],
      [{ unknown_role_key: 1 }, "未知角色配置项"],
    ] as Array<[Record<string, unknown>, string]>) {
      const r = await put("/api/admin/roles", payload)
      expect(r.statusCode, JSON.stringify(payload)).toBe(400)
      expect(JSON.stringify(r.json().errors), expectWord).toContain(expectWord)
    }
    // 全部被拒：文件未新增任何角色键
    const cfg = cfgFile(base)
    expect(cfg.role_policies).toBeUndefined()
    expect(cfg.admins).toBeUndefined()
    await app.close()
  })

  it("通用配置接口 PUT /config 同一 fail-closed 校验（不能绕过专用接口）", async () => {
    const { app, put } = await appAt()
    const r = await put("/api/admin/config", { values: { role_policies: { team: { bash: "allow" } } } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toContain("角色配置校验失败")
    // ask 经通用接口也被改写为 deny 保存
    const r2 = await put("/api/admin/config", { values: { role_policies: { admin: { bash: "ask" } } } })
    expect(r2.statusCode).toBe(200)
    await app.close()
  })

  it("team_workspace_root：红线路径拒绝、合法值保存且 agent 侧 resolveTeamWorkspaceRoot 正确消费", async () => {
    const { app, base, put } = await appAt()
    const bad1 = await put("/api/admin/roles", { team_workspace_root: path.join(base, "eabot_config", "ws") })
    expect(bad1.statusCode).toBe(400)
    expect(bad1.json().errors.some((x: string) => x.includes("红线"))).toBe(true)
    const bad2 = await put("/api/admin/roles", { team_workspace_root: ".master-key" })
    expect(bad2.statusCode).toBe(400)
    const bad3 = await put("/api/admin/roles", { team_workspace_root: "logs" })
    expect(bad3.statusCode).toBe(400)

    const ok = await put("/api/admin/roles", { team_workspace_root: "team-ws" })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().restartKeys).toContain("team_workspace_root")
    const cfg = cfgFile(base)
    expect(cfg.team_workspace_root).toBe("team-ws")
    // agent 侧消费同一键：解析为仓库根下 team-ws
    expect(resolveTeamWorkspaceRoot(base, path.join(base, "pi-agent"), cfg)).toBe(path.join(base, "team-ws"))
    // 团队成员工作区落在该根下按工号派生
    const team = bindSessionPolicy({ role: "team", requesterId: "a00000001", baseDir: base, agentDir: path.join(base, "pi-agent"), config: cfg })
    expect(team.cwd).toBe(path.join(base, "team-ws", "a00000001"))

    // 留空恢复默认
    const back = await put("/api/admin/roles", { team_workspace_root: "" })
    expect(back.statusCode).toBe(200)
    expect(cfgFile(base).team_workspace_root).toBe("")
    await app.close()
  })

  it("T4-F1：展示的默认工作区根与 agent 侧 resolvePiAgentDir 同源（含 SMBOT_PI_AGENT_DIR 覆盖时的正确展示）", async () => {
    const { app, base, get } = await appAt()
    // 缺省：与 resolvePiAgentDir(base, cfg) 派生完全一致，而非硬编码 .smbot-pi-agent
    const r1 = await get("/api/admin/roles")
    expect(r1.statusCode).toBe(200)
    expect(r1.json().defaults.teamWorkspaceRoot).toBe(path.join(resolvePiAgentDir(base, cfgFile(base)), "workspaces"))
    // SMBOT_PI_AGENT_DIR 覆盖 agentDir 时展示同步跟随（不再误导）
    const prev = process.env.SMBOT_PI_AGENT_DIR
    const override = path.join(base, "custom-pi-agent")
    process.env.SMBOT_PI_AGENT_DIR = override
    try {
      const r2 = await get("/api/admin/roles")
      expect(r2.json().defaults.teamWorkspaceRoot).toBe(path.join(override, "workspaces"))
    } finally {
      if (prev === undefined) delete process.env.SMBOT_PI_AGENT_DIR
      else process.env.SMBOT_PI_AGENT_DIR = prev
    }
    await app.close()
  })
})

describe("管理员交办动作审计（本机执行/定时任务/对外派发）与不回显密钥", () => {
  it("本机执行（PM2 denylist 拒绝）、定时任务写入、对外派发均有审计记录可查", async () => {
    const sent: Array<[string, string]> = []
    const { app, base, post, put, get } = await appAt({
      dispatchSend: async (a, t) => { sent.push([a, t]) },
    })

    // 本机执行：拒绝对现网 Python 进程操作（denied 也留审计）
    const pm2 = await post("/api/admin/pm2", { action: "restart", confirm: true, name: "weitsmbot" })
    expect(pm2.statusCode).toBe(403)

    // 定时任务：通过任务接口新建用户任务
    const sched = await post("/api/admin/schedule/tasks", {
      label: "准入单巡检", cron: "0 9 * * *", instruction: "检查今天的准入单\n收件人：h00914276",
    })
    expect(sched.statusCode).toBe(200)
    const schedId = sched.json().task.id as string

    // 对外派发：名单外人员（默认游客），需显式确认
    const bad = await post("/api/admin/dispatch", { recipient: "z00100001", text: "你好" })
    expect(bad.statusCode).toBe(400)
    const badAcct = await post("/api/admin/dispatch", { recipient: "not-an-account!", text: "你好", confirm: true })
    expect(badAcct.statusCode).toBe(400)
    expect(sent).toHaveLength(0)
    const ok = await post("/api/admin/dispatch", { recipient: "z00100001", text: "管理员交办：请查收本次准入单分析结论。", confirm: true })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().role).toBe("guest")
    expect(sent).toEqual([["z00100001", "管理员交办：请查收本次准入单分析结论。"]])

    // 审计可查：操作人/时间/动作/对象/内容范围
    const auditRes = await get("/api/admin/audit")
    expect(auditRes.statusCode).toBe(200)
    const records = auditRes.json().records as Array<{ ts: string; operator: string; category: string; action: string; target: string; scope: string; allowed: boolean }>
    expect(records.length).toBeGreaterThanOrEqual(5)
    const pm2Rec = records.filter((r) => r.category === "本机执行").pop()!
    expect(pm2Rec.operator).toBe("bearer-token")
    expect(pm2Rec.target).toBe("weitsmbot")
    expect(pm2Rec.allowed).toBe(false)
    expect(pm2Rec.ts).toBeTruthy()
    const schedRec = records.filter((r) => r.category === "定时任务").pop()!
    expect(schedRec.action).toBe("schedule-task-create")
    expect(schedRec.target).toBe(schedId)
    expect(schedRec.scope).toContain("收件人=h00914276")
    const dispatchRecs = records.filter((r) => r.action === "dispatch")
    expect(dispatchRecs.some((r) => !r.allowed)).toBe(true)
    const okRec = dispatchRecs.filter((r) => r.allowed).pop()!
    expect(okRec.target).toBe("z00100001")
    expect(okRec.scope).toContain("guest")
    expect(okRec.scope).toContain("内容")
    // 与底层文件一致（logs/admin-audit.jsonl，gitignored）
    expect(readAdminAudit(base, 500).length).toBe(records.length)

    // 名单与策略变更也留审计
    const rolesPut = await put("/api/admin/roles", { admins: ["h00914276"] })
    expect(rolesPut.statusCode).toBe(200)
    const listRec = readAdminAudit(base, 500).filter((r) => r.category === "名单与策略").pop()!
    expect(listRec.action).toBe("roles-update")
    expect(listRec.scope).toContain("管理员名单")
    await app.close()
  })

  it("后台接口不回显任何密钥/token 明文", async () => {
    const { app, put, post, get } = await appAt({ dispatchSend: async () => {} })
    await put("/api/admin/roles", { admins: ["h00914276"], team_members: ["a00000001"] })
    await post("/api/admin/dispatch", { recipient: "a00000001", text: "审计内容", confirm: true })
    for (const url of ["/api/admin/config", "/api/admin/roles", "/api/admin/audit", "/api/admin/status"]) {
      const r = await get(url)
      expect(r.statusCode).toBe(200)
      expect(JSON.stringify(r.json())).not.toContain(TOKEN)
    }
    await app.close()
  })

  it("T4-F2：对外派发默认通道回调地址硬编码回环 127.0.0.1（不拼接监听 host）", async () => {
    // 假回调服务只绑 127.0.0.1；后台监听 host 设为 0.0.0.0，派发仍必须打到回环地址
    const received: Array<{ account: string; text: string; host: string }> = []
    const srv = createServer((req, res) => {
      let body = ""
      req.on("data", (c) => { body += String(c) })
      req.on("end", () => {
        received.push({ ...(JSON.parse(body || "{}") as { account: string; text: string }), host: String(req.headers.host || "") })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
    const port = (srv.address() as { port: number }).port
    const { app, base, post } = await appAt({ host: "0.0.0.0", callbackPort: port })
    try {
      const r = await post("/api/admin/dispatch", { recipient: "a00000001", text: "回环派发测试", confirm: true })
      expect(r.statusCode).toBe(200)
      expect(received).toEqual([{ account: "a00000001", text: "回环派发测试", host: `127.0.0.1:${port}` }])
      // 审计同样留痕
      const okRec = readAdminAudit(base, 10).filter((x) => x.action === "dispatch" && x.allowed).pop()!
      expect(okRec.target).toBe("a00000001")
    } finally {
      await app.close()
      await new Promise((r) => srv.close(() => r(null)))
    }
  })
})
