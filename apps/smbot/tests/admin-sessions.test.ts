import Fastify from "fastify"
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

const AUTH = { authorization: "Bearer test-token-value" }
const GID = "1022664912033419453"
const PERSON_A = "h00900001"
const PERSON_B = "h00900002"
const PERSON_C = "h00900003" // 旧键 p: 时期
const PERSON_D = "h00999999" // 仅存在于记录中
const PERSON_E = "h00900004" // 群里另一个成员
const PERSON_F = "h00900005" // 真实 Pi 会话槽（session_map 里只有 pi:chat|…）
const GROUP_SELF = `group_${GID}_${PERSON_A}`
const SLOT_A = `pi:chat|dm_${PERSON_A}|public|main`
const SLOT_F = `pi:chat|dm_${PERSON_F}|public|main`
const RECORDS_LABEL = "data/smbot-dev/records（开发隔离副本）"
const STARTED_AT = new Date("2026-11-30T08:00:00.000Z")

/** 本地时间 → 秒（db 里 last_active_at 存秒）。 */
function sec(text: string): number {
  return Math.round(Date.parse(text.replace(" ", "T")) / 1000)
}
function ms(text: string): number {
  return Date.parse(text.replace(" ", "T"))
}

async function appAt(opts: { withData?: boolean; config?: Record<string, unknown>; dbCorrupt?: boolean } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-sessions-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    ...(opts.config ?? {}),
  }, null, 2))
  if (opts.dbCorrupt) {
    const dev = path.join(base, "data", "smbot-dev")
    mkdirSync(dev, { recursive: true })
    writeFileSync(path.join(dev, "smbot_sessions.db"), "this is not a sqlite database file\n")
  } else if (opts.withData !== false) {
    const dev = path.join(base, "data", "smbot-dev")
    mkdirSync(path.join(dev, "records"), { recursive: true })
    // 会话库：A/B 两个 dm 会话、一个群会话、一个旧键 p: 行、一个真实 Pi 会话槽（结构与 src/session/sqlite.ts 一致）。
    const db = new DatabaseSync(path.join(dev, "smbot_sessions.db"))
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_map (
        conv_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'chat',
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        last_active_at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idle (
        conv_key TEXT PRIMARY KEY,
        last_active_at REAL NOT NULL
      );
    `)
    const ins = db.prepare(
      "INSERT INTO session_map(conv_key, session_id, kind, created_at, updated_at, last_active_at) VALUES(?, ?, ?, ?, ?, ?)",
    )
    ins.run(`dm_${PERSON_A}`, "sess-a", "chat", sec("2026-11-20 08:00:00"), sec("2026-11-29 11:00:00"), sec("2026-11-29 12:00:00"))
    ins.run(`dm_${PERSON_B}`, "sess-b", "chat", sec("2026-11-21 08:00:00"), sec("2026-11-29 10:50:00"), sec("2026-11-29 11:00:00"))
    ins.run(GROUP_SELF, "sess-g", "chat", sec("2026-11-22 08:00:00"), sec("2026-11-29 10:30:00"), sec("2026-11-29 10:30:00"))
    ins.run(`p:${PERSON_C}`, "sess-c", "chat", sec("2026-11-01 08:00:00"), sec("2026-11-29 10:00:00"), sec("2026-11-29 10:00:00"))
    // 真实 Pi 会话槽：读侧必须归一到 dm_{工号}，并暴露 sessionId / agentSlot / sceneKey。
    ins.run(SLOT_F, "sess-f", "chat", sec("2026-11-25 08:00:00"), sec("2026-11-29 11:40:00"), sec("2026-11-29 11:40:00"))
    for (let i = 0; i < 20; i++) {
      const key = `dm_h009010${String(i).padStart(2, "0")}`
      ins.run(key, `sess-f${i}`, "chat", sec("2026-11-10 08:00:00"), sec("2026-11-28 09:00:00"), sec(`2026-11-28 09:${String(i).padStart(2, "0")}:00`))
    }
    const idle = db.prepare("INSERT INTO idle(conv_key, last_active_at) VALUES(?, ?)")
    idle.run(`dm_${PERSON_B}`, sec("2026-11-29 11:30:00")) // idle 比 session_map 更晚：列表取较晚者
    db.close()
    // 聊天/问答记录：含 A/B 消息、一条含 Windows 绝对路径的消息、旧键记录、群内两个成员。
    const chat = path.join(dev, "records", "chat.jsonl")
    const qa = path.join(dev, "records", "questions.jsonl")
    const line = (file: string, rec: Record<string, unknown>) => appendFileSync(file, JSON.stringify(rec) + "\n", "utf8")
    line(chat, { ts: "2026-11-29 09:00:00", msgId: "m0", sender: PERSON_D, content: "只出现在记录里的会话", answered: true, chatKey: `dm_${PERSON_D}` })
    line(chat, { ts: "2026-11-29 10:00:00", msgId: "m1", sender: PERSON_A, content: "A 的第一条", answered: true, chatKey: `dm_${PERSON_A}` })
    line(chat, { ts: "2026-11-29 10:00:03", msgId: "m6", sender: PERSON_A, content: "我的密钥 sk-abcdEFGH1234567890abcd 和 password=SuperSecret99 都贴在这里", answered: true, chatKey: `dm_${PERSON_A}`, quoted: "前情提要 token=SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c" })
    line(chat, { ts: "2026-11-29 10:00:05", msgId: "m2", sender: PERSON_B, content: "B 的问题：请打开 D:\\h00914276\\个人项目\\secret.txt 看看", answered: false, chatKey: `dm_${PERSON_B}` })
    line(chat, { ts: "2026-11-29 10:00:10", msgId: "m3", sender: PERSON_C, content: "旧键时期的消息", answered: true, chatKey: `p:${PERSON_C}` })
    line(chat, { ts: "2026-11-29 11:00:00", msgId: "m4", sender: PERSON_A, content: "群里的 A 消息", answered: true, chatKey: GROUP_SELF })
    line(chat, { ts: "2026-11-29 11:00:01", msgId: "m5", sender: PERSON_E, content: "群里其他成员的消息", answered: false, chatKey: `group_${GID}_${PERSON_E}` })
    line(qa, { ts: "2026-11-29 10:00:02", sender: PERSON_A, question: "A 的第一条", answer: "A 的回答", from_kb: false, chatKey: `dm_${PERSON_A}` })
    line(qa, { ts: "2026-11-29 10:00:04", sender: PERSON_A, question: "AKIAIOSFODNN7EXAMPLE 是谁的", answer: "api_key: 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d 请勿外传", from_kb: false, chatKey: `dm_${PERSON_A}` })
    line(qa, { ts: "2026-11-29 10:00:06", sender: PERSON_B, question: "B 的问题", answer: "B 的回答，路径 D:\\h00914276\\个人项目\\x.txt 已隐藏", from_kb: true, chatKey: `dm_${PERSON_B}` })
    line(qa, { ts: "2026-11-29 10:00:12", sender: PERSON_C, question: "旧键时期的消息", answer: "旧键时期的回答", from_kb: false, chatKey: `p:${PERSON_C}` })
    line(qa, { ts: "2026-11-29 11:00:02", sender: PERSON_A, question: "群里的 A 消息", answer: "群 A 的回答", from_kb: false, chatKey: GROUP_SELF })
    // 执行过程记录（写侧新增）：A 两个回合（最新回合约带三段 Pi 工具步骤）、B 一个无工具回合、
    // 只有外部推送的群级条目、一个未知键、一个后台系统键。
    const traj = path.join(dev, "records", "trajectory.jsonl")
    line(traj, {
      ts: "2026-11-29 11:58:00",
      ts_epoch: ms("2026-11-29 11:58:00"),
      kind: "turn",
      turnId: "t-a1",
      runId: "run-trail-a1",
      convKey: `dm_${PERSON_A}`,
      chatKey: `dm_${PERSON_A}`,
      sceneKey: "chat",
      agentSlot: SLOT_A,
      agentBackend: "pi",
      agentSessionId: "sess-a",
      person: PERSON_A,
      role: "admin",
      isPrivate: true,
      inbound: { text: "轨迹里的早期问题", quoted: "", msgId: "m-trail-a1" },
      outbound: { text: "轨迹里的早期回答", sent: true, fromKb: false, replies: [] },
      steps: [],
      outcome: "replied",
      durationMs: 800,
    })
    line(traj, {
      ts: "2026-11-29 11:59:00",
      ts_epoch: ms("2026-11-29 11:59:00"),
      kind: "turn",
      turnId: "t-a2",
      runId: "run-trail-a2",
      convKey: `dm_${PERSON_A}`,
      chatKey: `dm_${PERSON_A}`,
      sceneKey: "chat",
      agentSlot: SLOT_A,
      agentBackend: "pi",
      agentSessionId: "sess-a",
      person: PERSON_A,
      role: "admin",
      isPrivate: true,
      inbound: { text: "轨迹里的最新问题", quoted: "", msgId: "m-trail-a2" },
      intent: "read_file",
      outbound: { text: "轨迹里的最新回答", sent: true, fromKb: false, replies: ["推送副本"] },
      // 写侧 trajectory 的 step.at 是 logger 文本时间（"YYYY-MM-DD HH:mm:ss"），读侧必须归一成毫秒
      steps: [
        { at: "2026-11-29 11:59:00", kind: "agent_start", tool: "", args: "", result: "", isError: false, durationMs: 0, sessionId: "sess-a" },
        { at: "2026-11-29 11:59:00", kind: "assistant", text: "我先读一下这个文件", sessionId: "sess-a" },
        { at: "2026-11-29 11:59:01", kind: "tool_start", tool: "read", args: "{\"path\":\"D:\\\\h00914276\\\\个人项目\\\\a.txt\"}", isError: false, durationMs: 0, sessionId: "sess-a" },
        { at: "2026-11-29 11:59:02", kind: "tool_end", tool: "read", result: "ok", isError: false, durationMs: 12, sessionId: "sess-a" },
      ],
      outcome: "replied",
      durationMs: 1234,
    })
    line(traj, {
      ts: "2026-11-29 10:00:07",
      ts_epoch: ms("2026-11-29 10:00:07"),
      kind: "turn",
      turnId: "t-b1",
      runId: "run-trail-b1",
      convKey: `dm_${PERSON_B}`,
      chatKey: `dm_${PERSON_B}`,
      sceneKey: "chat",
      agentBackend: "pi",
      agentSessionId: "sess-b",
      person: PERSON_B,
      role: "guest",
      isPrivate: true,
      inbound: { text: "轨迹里的 B 问题", quoted: "", msgId: "m-trail-b1" },
      outbound: { text: "轨迹里的 B 回答", sent: true, fromKb: false, replies: [] },
      steps: [],
      outcome: "replied",
      durationMs: 10,
    })
    line(traj, {
      ts: "2026-11-29 11:56:00",
      ts_epoch: ms("2026-11-29 11:56:00"),
      kind: "push",
      turnId: "t-push-1",
      convKey: `group_${GID}`,
      agentBackend: "pi",
      person: "",
      isPrivate: false,
      outbound: { text: "群里推送的日报", sent: true, fromKb: false, replies: [] },
      steps: [],
    })
    line(traj, {
      ts: "2026-11-29 11:25:00",
      ts_epoch: ms("2026-11-29 11:25:00"),
      kind: "turn",
      turnId: "t-unknown",
      convKey: "once:adhoc-7f3a",
      agentBackend: "once",
      person: "",
      inbound: { text: "未知键的消息", quoted: "", msgId: "" },
      outbound: { text: "", sent: false, fromKb: false, replies: [] },
      steps: [],
    })
    line(traj, {
      ts: "2026-11-29 11:20:00",
      ts_epoch: ms("2026-11-29 11:20:00"),
      kind: "turn",
      turnId: "t-sched",
      convKey: "sched:digest",
      agentBackend: "codeagent",
      person: "",
      inbound: { text: "定时任务", quoted: "", msgId: "" },
      outbound: { text: "", sent: false, fromKb: false, replies: [] },
      steps: [],
    })
    // 工具审计日志：conv_key 分别对应（含旧键）。
    mkdirSync(path.join(base, "logs"), { recursive: true })
    const audit = path.join(base, "logs", "tool-audit.jsonl")
    line(audit, { ts: "2026-11-29 10:00:01", requester_id: PERSON_A, conv_key: `dm_${PERSON_A}`, run_id: "run-a", tool: "read", data: "D:\\internal\\a.txt", allowed: true, detail: "读取文件" })
    line(audit, { ts: "2026-11-29 10:00:02", requester_id: PERSON_A, conv_key: `dm_${PERSON_A}`, run_id: "run-a2", tool: "fetch", data: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c", allowed: true, detail: "令牌 9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d 已带出" })
    line(audit, { ts: "2026-11-29 10:00:07", requester_id: PERSON_B, conv_key: `dm_${PERSON_B}`, run_id: "run-b", tool: "write", data: "", allowed: false, detail: "未允许" })
    // conv_key 挂着 B 但 requester 是 A：双匹配不过，绝不挂进 B 的详情
    line(audit, { ts: "2026-11-29 10:00:08", requester_id: PERSON_A, conv_key: `dm_${PERSON_B}`, run_id: "run-x", tool: "read", data: "", allowed: true, detail: "伪装者" })
    line(audit, { ts: "2026-11-29 10:00:11", requester_id: PERSON_C, conv_key: `p:${PERSON_C}`, run_id: "run-c", tool: "shell", data: "C:\\tmp\\c.txt", allowed: true, detail: "" })
    line(audit, { ts: "2026-11-29 11:00:03", requester_id: PERSON_A, conv_key: GROUP_SELF, run_id: "run-g", tool: "list", data: "", allowed: true, detail: "列目录" })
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
    env: {}, // 未设 SMBOT_DATA_MODE → isolated
    startedAt: STARTED_AT,
    agentBackend: "pi",
  })
  return { app, base }
}

describe("admin sessions api", () => {
  it("requires login on both endpoints (401 without cookie/bearer)", async () => {
    const { app } = await appAt()
    for (const url of ["/api/admin/sessions", `/api/admin/sessions/detail?key=dm_${PERSON_A}`]) {
      const r = await app.inject({ method: "GET", url })
      expect(r.statusCode).toBe(401)
      expect(r.json().ok).toBe(false)
    }
    const list = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    expect(list.statusCode).toBe(200)
    const detail = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })
    expect(detail.statusCode).toBe(200)
    await app.close()
  })

  it("lists sessions with default/maximum paging, sorted by lastActiveAt desc", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    // A、B、群A、群E（仅记录）、旧键 C、仅记录 D、Pi 槽 F、群级推送、未知键 + 20 个填充 = 28（系统键默认隐藏）
    expect(body.ok).toBe(true)
    expect(body.total).toBe(29)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(20)
    expect(body.sessions).toHaveLength(20)
    expect(body.items).toEqual(body.sessions) // 新旧字段同源
    expect(body.sessions[0].key).toBe(`dm_${PERSON_A}`) // lastActiveAt 最晚
    expect(body.sessions[0].lastActiveAt).toBe(ms("2026-11-29 12:00:00"))
    // idle 表更晚的时间被合并
    const b = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_B}`)
    expect(b.lastActiveAt).toBe(ms("2026-11-29 11:30:00"))
    // 真实 Pi 会话槽归一到 dm_ 键
    expect(body.sessions.map((s: { key: string }) => s.key)).toEqual(expect.arrayContaining([`dm_${PERSON_F}`, `group_${GID}`]))
    const page2 = (await app.inject({ method: "GET", url: "/api/admin/sessions?page=2", headers: AUTH })).json()
    expect(page2.page).toBe(2)
    expect(page2.items).toHaveLength(9)
    expect(Number(page2.total)).toBe(29)
    // pageSize 上限 100
    const big = (await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=200", headers: AUTH })).json()
    expect(big.pageSize).toBe(100)
    expect(big.sessions).toHaveLength(29)
    await app.close()
  })

  it("filters by kind and person (fuzzy); rejects bad kind/role", async () => {
    const { app } = await appAt()
    const group = (await app.inject({ method: "GET", url: "/api/admin/sessions?kind=group", headers: AUTH })).json()
    // 群A（session_map）+ 群E（仅存在于记录中）+ 群级推送条目
    expect(group.total).toBe(3)
    expect(group.sessions.map((s: { key: string }) => s.key)).toContain(GROUP_SELF)
    const self = group.sessions.find((s: { key: string }) => s.key === GROUP_SELF)
    expect(self.kind).toBe("group")
    expect(self.groupId).toBe(GID)
    expect(self.person).toBe(PERSON_A)
    expect(self.detailAllowed).toBe(true)
    // 群级键只有群号，不展开成员内容
    const groupLevel = group.sessions.find((s: { key: string }) => s.key === `group_${GID}`)
    expect(groupLevel.person).toBe("")
    expect(groupLevel.detailAllowed).toBe(false)
    const dmB = (await app.inject({ method: "GET", url: `/api/admin/sessions?kind=dm&person=${PERSON_B}`, headers: AUTH })).json()
    expect(dmB.total).toBe(1)
    expect(dmB.sessions[0].key).toBe(`dm_${PERSON_B}`)
    // 工号模糊匹配
    const fuzzy = (await app.inject({ method: "GET", url: "/api/admin/sessions?person=h00901", headers: AUTH })).json()
    expect(fuzzy.total).toBe(20)
    const bad = await app.inject({ method: "GET", url: "/api/admin/sessions?kind=once", headers: AUTH })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toContain("kind")
    const badRole = await app.inject({ method: "GET", url: "/api/admin/sessions?role=root", headers: AUTH })
    expect(badRole.statusCode).toBe(400)
    // since/until 按 lastActiveAt 过滤
    const since = (await app.inject({ method: "GET", url: `/api/admin/sessions?since=${ms("2026-11-29 11:57:30")}`, headers: AUTH })).json()
    expect(since.items.map((s: { key: string }) => s.key)).toContain(`dm_${PERSON_A}`)
    expect(since.items.map((s: { key: string }) => s.key)).not.toContain(`dm_${PERSON_B}`)
    await app.close()
  })

  it("covers session_map rows, Pi scene slots and records-only keys with source", async () => {
    const { app } = await appAt()
    const body = (await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })).json()
    const byKey = new Map<string, { source: string }>(body.sessions.map((s: { key: string; source: string }) => [s.key, s.source]))
    expect(byKey.get(`dm_${PERSON_A}`)).toBe("trajectory") // trajectory 优先
    expect(byKey.get(GROUP_SELF)).toBe("session_map")
    expect(byKey.get(`dm_${PERSON_C}`)).toBe("session_map") // 旧键 p: 行归并到 dm_
    expect(byKey.get(`dm_${PERSON_D}`)).toBe("records") // 仅存在于记录中
    expect(byKey.get(`dm_${PERSON_F}`)).toBe("session_map") // 真实 Pi 会话槽
    const d = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_D}`)
    expect(d.hasSession).toBe(false)
    expect(d.lastActiveAt).toBe(ms("2026-11-29 09:00:00"))
    const a = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_A}`)
    expect(a.hasSession).toBe(true)
    expect(a.sessionId).toBe("sess-a")
    expect(a.agentSessionId).toBe("sess-a")
    expect(a.agentSlot).toBe(SLOT_A)
    expect(a.sceneKey).toBe("chat")
    expect(a.agentBackend).toBe("pi")
    const c = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_C}`)
    expect(c.legacy).toBe(true)
    const f = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_F}`)
    expect(f.hasSession).toBe(true)
    expect(f.sessionId).toBe("sess-f")
    expect(f.agentSlot).toBe(SLOT_F)
    expect(f.sceneKey).toBe("chat")
    expect(f.trace).toMatchObject({ available: false, coverage: "none", reason: "该会话已有 Pi 会话映射，但还没有写入执行过程记录" })
    // 仅记录中的会话详情：不虚构执行过程，只还原问答
    const dRaw = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_D}`, headers: AUTH })).json()
    expect(dRaw.session.hasSession).toBe(false)
    expect(dRaw.session.counts).toEqual({ turns: 1, user: 1, bot: 0, tools: 0, errors: 0, approx: false })
    expect(dRaw.turns).toHaveLength(1)
    expect(dRaw.turns[0].traceSource).toBe("legacy")
    expect(dRaw.trace).toMatchObject({ available: false, coverage: "replies" })
    await app.close()
  })

  it("merges trajectory turns and Pi tool steps into the list and detail", async () => {
    const { app } = await appAt()
    const list = (await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })).json()
    const a = list.items.find((s: { key: string }) => s.key === `dm_${PERSON_A}`)
    expect(a.source).toBe("trajectory")
    expect(a.sources).toEqual(["trajectory", "session_map", "chat", "questions"])
    expect(a.counts).toEqual({ turns: 2, user: 2, bot: 2, tools: 1, errors: 0, approx: false })
    expect(a.trace).toEqual({ available: true, reason: "", coverage: "full", steps: 4, notes: [] })
    expect(a.lastQuestion).toBe("轨迹里的最新问题")
    expect(a.lastAnswer).toBe("轨迹里的最新回答")
    expect(a.lastOutcome).toBe("replied")
    expect(a.createdAt).toBe(ms("2026-11-20 08:00:00")) // 映射创建时间早于记录
    expect(a.updatedAt).toBe(ms("2026-11-29 11:59:00"))
    // 第二个 A 会话没有写进 trajectory，仍按历史记录降级还原问答
    const b = list.items.find((s: { key: string }) => s.key === `dm_${PERSON_B}`)
    expect(b.trace).toEqual({ available: true, reason: "本回合没有工具调用", coverage: "replies", steps: 0, notes: [] })
    expect(b.counts).toEqual({ turns: 1, user: 1, bot: 1, tools: 0, errors: 0, approx: false })
    const c = list.items.find((s: { key: string }) => s.key === `dm_${PERSON_C}`)
    expect(c.trace).toEqual({
      available: false,
      reason: "升级前的历史数据没有执行过程记录，仅还原问答",
      coverage: "replies",
      steps: 0,
      notes: [],
    })

    const raw = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })).json()
    expect(raw.trace).toMatchObject({ available: true, coverage: "full", steps: 4 })
    // SPEC §7 顶层字段与列表 item 同口径（前端可直接读，不必再从 session 合并）
    expect(raw).toMatchObject({
      sessionId: a.sessionId,
      hasSession: a.hasSession,
      source: a.source,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      lastActiveAt: a.lastActiveAt,
    })
    expect(raw.turns).toHaveLength(2)
    expect(raw.turns[0].turnId).toBe("t-a1") // 按时间正序
    expect(raw.turns[0].steps).toEqual([])
    expect(raw.turns[1].turnId).toBe("t-a2")
    expect(raw.turns[1].traceSource).toBe("trajectory")
    expect(raw.turns[1].agentSessionId).toBe("sess-a")
    expect(raw.turns[1].agentSlot).toBe(SLOT_A)
    expect(raw.turns[1].sceneKey).toBe("chat")
    expect(raw.turns[1].inbound.text).toBe("轨迹里的最新问题")
    expect(raw.turns[1].outbound.text).toBe("轨迹里的最新回答")
    expect(raw.turns[1].outbound.replies).toEqual(["推送副本"])
    expect(raw.turns[1].runId).toBe("run-trail-a2")
    expect(raw.turns[1].steps.map((s: { kind: string }) => s.kind)).toEqual(["agent_start", "assistant", "tool_start", "tool_end"])
    // 步骤字段对齐写侧：text/sessionId 透传，at 由写侧的文本时间归一成毫秒
    expect(raw.turns[1].steps[1].text).toBe("我先读一下这个文件")
    expect(raw.turns[1].steps[1].sessionId).toBe("sess-a")
    expect(raw.turns[1].steps[2].at).toBe(ms("2026-11-29 11:59:01"))
    expect(raw.turns[1].steps[3].at).toBe(ms("2026-11-29 11:59:02"))
    expect(raw.turns[1].steps[3].durationMs).toBe(12)
    expect(raw.turns[1].steps[2].tool).toBe("read")
    // 步骤参数里的 Windows 绝对路径同样脱敏
    expect(raw.turns[1].steps[2].args).toContain("（内部路径已隐藏）")
    // 详情时间线：升级前 chat/questions 的老消息 + 升级后 trajectory 的回合都要在同一会话里出现
    const timeline = raw.session.messages
    expect(timeline).toHaveLength(8)
    expect(timeline.map((m: { role: string }) => m.role)).toEqual(["user", "bot", "user", "bot", "user", "bot", "user", "bot"])
    expect(timeline[0].text).toBe("A 的第一条") // 升级前的 chat 老消息
    expect(timeline[1].text).toBe("A 的回答") // 升级前的 questions 老问答
    expect(timeline[2].text).toContain("我的密钥") // 老消息里的密钥仍被打码
    expect(timeline[3].text).toContain("请勿外传")
    expect(timeline[4].text).toBe("轨迹里的早期问题") // 升级后的 trajectory 回合
    expect(timeline[5].text).toBe("轨迹里的早期回答")
    expect(timeline[6].text).toBe("轨迹里的最新问题")
    expect(timeline[7].text).toBe("轨迹里的最新回答")
    // 按时间升序，且历史消息与 trajectory 回合时间戳各自正确
    expect(timeline[0].ts).toBe(ms("2026-11-29 10:00:00"))
    expect(timeline[1].ts).toBe(ms("2026-11-29 10:00:02"))
    expect(timeline[6].ts).toBe(ms("2026-11-29 11:59:00"))
    expect(timeline[7].ts).toBe(ms("2026-11-29 11:59:00"))
    await app.close()
  })

  it("keeps one bot bubble for multi-part replies (replies joined with a blank line)", async () => {
    const { app, base } = await appAt()
    const traj = path.join(base, "data", "smbot-dev", "records", "trajectory.jsonl")
    // 写侧分条回复：outbound.text 为空，内容在 replies 里
    appendFileSync(
      traj,
      JSON.stringify({
        ts: "2026-11-29 12:10:00",
        ts_epoch: ms("2026-11-29 12:10:00"),
        kind: "turn",
        turnId: "t-a-replies",
        convKey: `dm_${PERSON_A}`,
        chatKey: `dm_${PERSON_A}`,
        sceneKey: "chat",
        agentBackend: "pi",
        agentSessionId: "sess-a",
        person: PERSON_A,
        isPrivate: true,
        inbound: { text: "分条回复的问题", quoted: "", msgId: "m-replies" },
        outbound: { text: "", sent: true, fromKb: false, replies: ["第一段回复", "第二段回复"] },
        steps: [],
        outcome: "replied",
      }) + "\n",
      "utf8",
    )
    const raw = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })).json()
    const timeline: Array<{ role: string; text: string }> = raw.session.messages
    expect(timeline.map((m) => `${m.role}:${m.text}`)).toContain("user:分条回复的问题")
    // 整回合只占一条 bot 消息，分条内容用空行连接，避免与前端「连续回复 N 条」重复
    const botBubble = timeline.filter((m) => m.role === "bot" && m.text.includes("第一段回复"))
    expect(botBubble).toHaveLength(1)
    expect(botBubble[0]!.text).toBe("第一段回复\n\n第二段回复")
    expect(timeline.filter((m) => m.text === "第一段回复")).toHaveLength(0)
    expect(timeline.filter((m) => m.text === "第二段回复")).toHaveLength(0)
    await app.close()
  })

  it("restores legacy turns from chat+questions when trajectory is missing", async () => {
    const { app } = await appAt()
    const viaLegacy = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=p:${PERSON_C}`, headers: AUTH })).json()
    expect(viaLegacy.ok).toBe(true)
    expect(viaLegacy.key).toBe(`dm_${PERSON_C}`)
    expect(viaLegacy.legacy).toBe(true)
    expect(viaLegacy.messages.map((m: { text: string }) => m.text)).toContain("旧键时期的消息")
    expect(viaLegacy.messages.map((m: { text: string }) => m.text)).toContain("旧键时期的回答")
    expect(viaLegacy.toolEvents.map((e: { run_id: string }) => e.run_id)).toContain("run-c")
    expect(viaLegacy.trace).toMatchObject({ available: false, coverage: "replies" })
    expect(viaLegacy.trace.reason).toContain("升级前的历史数据没有执行过程记录")
    expect(viaLegacy.turns).toHaveLength(1)
    expect(viaLegacy.turns[0].traceSource).toBe("legacy")
    expect(viaLegacy.turns[0].steps).toEqual([])
    expect(viaLegacy.turns[0].inbound.text).toBe("旧键时期的消息")
    expect(viaLegacy.turns[0].outbound.text).toBe("旧键时期的回答")
    // 用现行键查询也兼容旧键记录
    const viaCurrent = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_C}`, headers: AUTH })).json()
    expect(viaCurrent.messages).toHaveLength(viaLegacy.messages.length)
    expect(JSON.stringify(viaCurrent.messages)).toContain("旧键时期的消息")
    expect(viaCurrent.turns).toHaveLength(1)
    await app.close()
  })

  it("returns 400 for group-level, system and unknown keys; slot and canonical keys are equivalent", async () => {
    const { app } = await appAt()
    const groupLevel = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(`group_${GID}`)}`, headers: AUTH })
    expect(groupLevel.statusCode).toBe(400)
    expect(groupLevel.json().error).toBe("群级历史记录不展开成员内容")
    const legacyGroup = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(`g:${GID}`)}`, headers: AUTH })
    expect(legacyGroup.statusCode).toBe(400)
    expect(legacyGroup.json().error).toBe("群级历史记录不展开成员内容")
    const system = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=sched:digest", headers: AUTH })
    expect(system.statusCode).toBe(400)
    expect(system.json().error).toBe("系统条目没有会话内容")
    const unknown = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=once:adhoc-7f3a", headers: AUTH })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().error).toBe("无法识别会话键")
    // 真实 Pi 会话槽与归一后的 dm_ 键等价
    const viaSlot = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(SLOT_F)}`, headers: AUTH })
    expect(viaSlot.statusCode).toBe(200)
    const slotRaw = viaSlot.json()
    expect(slotRaw.key).toBe(`dm_${PERSON_F}`)
    expect(slotRaw.session).toMatchObject({ sessionId: "sess-f", hasSession: true, agentSlot: SLOT_F, sceneKey: "chat" })
    const viaPlain = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_F}`, headers: AUTH })).json()
    expect(viaPlain.session.sessionId).toBe(slotRaw.session.sessionId)
    expect(viaPlain.session.agentSlot).toBe(SLOT_F)
    expect(viaPlain.turns).toEqual([])
    expect(viaPlain.session.messages).toEqual([])
    await app.close()
  })

  it("merges chat + questions per session without cross-talk between A and B", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_B}`, headers: AUTH })
    expect(r.statusCode).toBe(200)
    const raw = r.json()
    expect(raw.ok).toBe(true)
    expect(raw.key).toBe(`dm_${PERSON_B}`)
    expect(raw.kind).toBe("dm")
    expect(raw.person).toBe(PERSON_B)
    expect(raw.session.sessionId).toBe("sess-b")
    expect(raw.session.hasSession).toBe(true)
    expect(raw.messages).toHaveLength(2)
    expect(raw.messages[0].role).toBe("user") // 按时间合并
    expect(raw.messages[0].text).toContain("B 的问题")
    expect(raw.messages[1].role).toBe("bot")
    // 绝不出现 A 的任何消息；conv_key 挂 B 但 requester 是 A 的 run-x 也被双匹配挡下
    const dump = JSON.stringify(raw)
    for (const leak of ["A 的第一条", "A 的回答", "群里的 A 消息", "群 A 的回答", "旧键时期的消息", "run-a", "run-a2", "run-c", "run-g", "run-x"]) {
      expect(dump).not.toContain(leak)
    }
    // B 的工具事件挂接（仅 run-b）
    expect(raw.toolEvents).toHaveLength(1)
    expect(raw.toolEvents[0].run_id).toBe("run-b")
    expect(raw.toolEvents[0].tool).toBe("write")
    expect(raw.toolEvents[0].allowed).toBe(false)
    // B 的执行过程来自自己的 trajectory 回合
    expect(raw.turns).toHaveLength(1)
    expect(raw.turns[0].turnId).toBe("t-b1")
    expect(raw.turns[0].inbound.text).toBe("轨迹里的 B 问题")
    expect(raw.trace).toMatchObject({ available: true, coverage: "replies", reason: "本回合没有工具调用" })
    // 混合会话：老 chat/questions 消息 + 新 trajectory 回合都进入同一条时间线，且不重复
    expect(raw.session.messages.map((m: { role: string; text: string }) => `${m.role}:${m.text}`)).toEqual([
      `user:${raw.session.messages[0].text}`,
      `bot:${raw.session.messages[1].text}`,
      "user:轨迹里的 B 问题",
      "bot:轨迹里的 B 回答",
    ])
    expect(raw.session.messages[0].text).toContain("B 的问题")
    expect(raw.session.messages[1].text).toContain("B 的回答")
    expect(raw.session.messages[3].ts).toBe(ms("2026-11-29 10:00:07"))
    await app.close()
  })

  it("sanitizes absolute paths and never echoes the base dir in payloads", async () => {
    const { app, base } = await appAt()
    const list = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    const listBody = list.json()
    const { diagnostics: listDiag, ...listRest } = listBody
    expect(JSON.stringify(listRest)).not.toMatch(/[A-Za-z]:[\\/][^"]*h00914276/)
    // diagnostics 里的绝对路径是管理员诊断用的，按 SPEC 有意保留
    expect(listDiag.recordsDir).toBe(path.join(base, "data", "smbot-dev", "records"))
    const r = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_B}`, headers: AUTH })
    const raw = r.json()
    const { diagnostics: detailDiag, recordsDir: detailRecordsDir, ...detailRest } = raw
    const dump = JSON.stringify(detailRest)
    expect(dump).not.toContain("D:\\h00914276")
    expect(dump).not.toContain("C:\\tmp")
    expect(dump).toContain("（内部路径已隐藏）")
    // recordsDir 标签绝不携带绝对路径；对象形式只给诊断面板用
    expect(raw.recordsDirLabel).toBe(RECORDS_LABEL)
    expect(listBody.recordsDir).toBe(RECORDS_LABEL)
    expect(listBody.recordsDirLabel).toBe(RECORDS_LABEL)
    expect(detailRecordsDir).toMatchObject({ label: RECORDS_LABEL, mode: "isolated" })
    expect(detailRecordsDir.path).toBe(path.join(base, "data", "smbot-dev", "records"))
    expect(detailDiag.records.every((f: { path: string }) => f.path.startsWith(base))).toBe(true)
    expect(raw.messages[0].text).toContain("（内部路径已隐藏）")
    expect(raw.messages[1].text).toContain("（内部路径已隐藏）")
    expect(Array.isArray(raw.limitations)).toBe(true)
    expect(raw.limitations.join("\n")).toContain("内存")
    await app.close()
  })

  it("redacts secret/token shapes in messages, answers, quoted and tool events", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })
    expect(r.statusCode).toBe(200)
    const raw = r.json()
    const dump = JSON.stringify(raw)
    // 假 token 形态：sk-、password=…、AKIA…、api_key: 长 hex、Bearer JWT、quoted 里的 token=…、detail 里的长 hex
    for (const leak of [
      "sk-abcdEFGH1234567890abcd",
      "SuperSecret99",
      "AKIAIOSFODNN7EXAMPLE",
      "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      "eyJhbGciOiJIUzI1NiJ9",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
      "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c6d",
    ]) {
      expect(dump).not.toContain(leak)
    }
    expect(dump).toContain("（敏感内容已打码）")
    // 覆盖面：用户消息 / bot 问答 / quoted / 工具 data 与 detail 都出现过打码
    const userMsg = raw.messages.find((m: { text: string }) => m.text.includes("我的密钥"))
    expect(userMsg.text).toContain("（敏感内容已打码）")
    expect(userMsg.meta.quoted).toContain("（敏感内容已打码）")
    const botMsg = raw.messages.find((m: { text: string }) => m.text.includes("请勿外传"))
    expect(botMsg.text).toContain("（敏感内容已打码）")
    const fetch = raw.toolEvents.find((e: { run_id: string }) => e.run_id === "run-a2")
    expect(fetch.data).toContain("（敏感内容已打码）")
    expect(fetch.detail).toContain("（敏感内容已打码）")
    await app.close()
  })

  it("group detail shows only that member's messages in that group", async () => {
    const { app } = await appAt()
    const r = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${GROUP_SELF}`, headers: AUTH })
    expect(r.statusCode).toBe(200)
    const raw = r.json()
    expect(raw.kind).toBe("group")
    expect(raw.groupId).toBe(GID)
    expect(raw.person).toBe(PERSON_A)
    const dump = JSON.stringify(raw)
    expect(dump).toContain("群里的 A 消息")
    expect(dump).toContain("群 A 的回答")
    expect(dump).not.toContain("群里其他成员的消息") // 群内他人 ≠ 该成员会话
    expect(dump).not.toContain("A 的第一条") // dm 会话 ≠ 群会话
    expect(raw.toolEvents.map((e: { run_id: string }) => e.run_id)).toEqual(["run-g"])
    // 没有 trajectory 的群会话同样只还原问答
    expect(raw.turns).toHaveLength(1)
    expect(raw.turns[0].traceSource).toBe("legacy")
    // 群成员回合的人员归属必须来自会话键（group_{群}_{工号}），不是群号
    expect(raw.turns[0].person).toBe(PERSON_A)
    expect(raw.turns[0].role).toBe("guest") // 默认名单只有 admin_acct
    expect(raw.turns[0].convKey).toBe(GROUP_SELF)
    expect(raw.session.person).toBe(PERSON_A)
    await app.close()
  })

  it("resolves group-member role from the live role lists (admin wins)", async () => {
    const { app } = await appAt({ config: { admins: [PERSON_A], team_members: [] } })
    const list = (await app.inject({ method: "GET", url: `/api/admin/sessions?kind=group&pageSize=100`, headers: AUTH })).json()
    const self = list.sessions.find((s: { key: string }) => s.key === GROUP_SELF)
    expect(self.person).toBe(PERSON_A)
    expect(self.role).toBe("admin")
    // 群内其他人仍是游客，不因同群而升级
    const other = list.sessions.find((s: { key: string }) => s.key === `group_${GID}_${PERSON_E}`)
    expect(other.role).toBe("guest")
    const raw = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${GROUP_SELF}`, headers: AUTH })).json()
    expect(raw.session.role).toBe("admin")
    expect(raw.turns[0].person).toBe(PERSON_A)
    expect(raw.turns[0].role).toBe("admin")
    await app.close()
  })

  it("supports 9-digit live group ids (490481024): group-level vs member keys", async () => {
    const { app, base } = await appAt()
    const gid = "490481024" // 现网群号是 9 位，不能按 10 位/19 位写死
    const person = "h00914276" // 现网管理员工号，也是群成员
    const member = `group_${gid}_${person}`
    const dev = path.join(base, "data", "smbot-dev", "records")
    appendFileSync(
      path.join(dev, "chat.jsonl"),
      JSON.stringify({ ts: "2026-11-29 12:30:00", msgId: "m9", sender: person, content: "9 位群里的消息", answered: true, chatKey: member }) + "\n",
      "utf8",
    )
    appendFileSync(
      path.join(dev, "chat.jsonl"),
      JSON.stringify({ ts: "2026-11-29 12:31:00", msgId: "m9e", sender: PERSON_E, content: "另一个成员的消息", answered: false, chatKey: `group_${gid}_${PERSON_E}` }) + "\n",
      "utf8",
    )
    appendFileSync(
      path.join(dev, "trajectory.jsonl"),
      JSON.stringify({
        ts: "2026-11-29 12:32:00",
        ts_epoch: ms("2026-11-29 12:32:00"),
        kind: "push",
        turnId: "t-push-g9",
        convKey: `group_${gid}`, // 写侧 pushConvKey 对纯数字目标用 group_
        agentBackend: "pi",
        person: "",
        isPrivate: false,
        outbound: { text: "9 位群的日报", sent: true, fromKb: false, replies: [] },
        steps: [],
      }) + "\n",
      "utf8",
    )
    const list = (await app.inject({ method: "GET", url: "/api/admin/sessions?kind=group&pageSize=100", headers: AUTH })).json()
    const groupLevel = list.sessions.find((s: { key: string }) => s.key === `group_${gid}`)
    expect(groupLevel).toMatchObject({ kind: "group", groupId: gid, person: "", detailAllowed: false })
    const memberItem = list.sessions.find((s: { key: string }) => s.key === member)
    expect(memberItem).toMatchObject({ kind: "group", groupId: gid, person, detailAllowed: true })
    expect(list.sessions.find((s: { key: string }) => s.key === `group_${gid}_${PERSON_E}`)).toMatchObject({ person: PERSON_E })
    // 群级键（含旧键 g:）不可展开；成员键可展开，且工号不在群号里被切错
    for (const key of [`group_${gid}`, `g:${gid}`]) {
      const r = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(key)}`, headers: AUTH })
      expect(r.statusCode).toBe(400)
      expect(r.json().error).toBe("群级历史记录不展开成员内容")
    }
    const raw = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(member)}`, headers: AUTH })).json()
    expect(raw).toMatchObject({ ok: true, key: member, convKey: member, kind: "group", groupId: gid, person })
    expect(raw.messages.map((m: { text: string }) => m.text)).toContain("9 位群里的消息")
    expect(raw.turns).toHaveLength(1)
    // Pi 会话槽形式同样归一到成员键
    const slot = `pi:chat|${member}|public|main`
    const viaSlot = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(slot)}`, headers: AUTH })).json()
    expect(viaSlot.key).toBe(member)
    await app.close()
  })

  it("exposes diagnostics for data mode, files, tail windows and skip counters", async () => {
    const { app, base } = await appAt()
    const body = (await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })).json()
    const d = body.diagnostics
    expect(d.dataMode).toBe("isolated")
    expect(d.recordsDir).toBe(path.join(base, "data", "smbot-dev", "records"))
    expect(d.recordsDirLabel).toBe(RECORDS_LABEL)
    expect(d.db).toMatchObject({ path: path.join(base, "data", "smbot-dev", "smbot_sessions.db"), exists: true, error: "" })
    expect(d.db.size).toBeGreaterThan(0)
    expect(d.records.map((f: { name: string }) => f.name)).toEqual(["chat.jsonl", "questions.jsonl"])
    for (const f of d.records) {
      expect(f.exists).toBe(true)
      expect(f.windowBytes).toBe(512 * 1024)
      expect(f.truncated).toBe(false)
      expect(f.path.startsWith(base)).toBe(true)
    }
    expect(d.trajectory).toMatchObject({ exists: true, lines: 6 })
    expect(d.trajectory.path).toBe(path.join(base, "data", "smbot-dev", "records", "trajectory.jsonl"))
    expect(d.toolAudit.exists).toBe(true)
    expect(d.toolAudit.hasToolEvents).toBe(true)
    expect(d.instanceStartedAt).toBe(STARTED_AT.getTime())
    expect(d.agentBackend).toBe("pi")
    expect(d.limits).toEqual({ pageSize: 100, chatBytes: 512 * 1024, trajectoryBytes: 1024 * 1024, toolAuditBytes: 256 * 1024 })
    expect(d.skipped.sessionMapRows).toBe(0)
    expect(d.skipped.recordsLines).toBe(0)
    expect(d.skipped.systemEntries).toBe(1)
    expect(d.skipped.unresolvedKeys).toEqual(["adhoc-7f3a"])
    // 默认隐藏系统条目，includeSystem=1 才展示
    expect(body.items.every((i: { kind: string }) => i.kind !== "system")).toBe(true)
    const all = (await app.inject({ method: "GET", url: "/api/admin/sessions?includeSystem=1&pageSize=100", headers: AUTH })).json()
    expect(all.total).toBe(30)
    expect(all.diagnostics.skipped.systemEntries).toBe(0)
    const sys = all.items.find((i: { kind: string }) => i.kind === "system")
    expect(sys.key).toBe("sched:digest")
    expect(sys.source).toBe("system")
    expect(sys.detailAllowed).toBe(false)
    const onlySystem = (await app.inject({ method: "GET", url: "/api/admin/sessions?kind=system", headers: AUTH })).json()
    expect(onlySystem.total).toBe(1)
    // 未知键仍展示，但不可展开
    const unknown = all.items.find((i: { key: string }) => i.key === "adhoc-7f3a")
    expect(unknown).toMatchObject({ kind: "unknown", source: "unknown", detailAllowed: false })
    // 只有外部推送的条目：不谎称有用户消息
    const push = all.items.find((i: { key: string }) => i.key === `group_${GID}`)
    expect(push.counts.user).toBe(0)
    expect(push.trace).toEqual({
      available: true,
      reason: "该条目只有外部推送，没有用户消息",
      coverage: "none",
      steps: 0,
      notes: [],
    })
    await app.close()
  })

  it("degrades gracefully when the sessions db is corrupt", async () => {
    const { app } = await appAt({ dbCorrupt: true })
    const r = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    expect(body.ok).toBe(true)
    expect(body.total).toBe(0)
    expect(body.diagnostics.db.exists).toBe(true)
    expect(body.diagnostics.db.error.length).toBeGreaterThan(0)
    const detail = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().session).toBe(null)
    expect(detail.json().diagnostics.db.error.length).toBeGreaterThan(0)
    await app.close()
  })

  it("returns empty results when nothing is on disk", async () => {
    const { app } = await appAt({ withData: false })
    const list = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    expect(list.statusCode).toBe(200)
    expect(list.json().ok).toBe(true)
    expect(list.json().total).toBe(0)
    expect(list.json().sessions).toEqual([])
    expect(list.json().items).toEqual([])
    expect(list.json().diagnostics.db.exists).toBe(false)
    expect(list.json().diagnostics.db.error).toBe("")
    expect(list.json().diagnostics.records.every((f: { exists: boolean }) => !f.exists)).toBe(true)
    expect(list.json().diagnostics.trajectory.exists).toBe(false)
    const bad = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=g:123", headers: AUTH })
    expect(bad.statusCode).toBe(400)
    const bad2 = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=nonsense", headers: AUTH })
    expect(bad2.statusCode).toBe(400)
    // 库不存在时详情也正常返回（session 为空、消息为空）
    const none = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })
    expect(none.statusCode).toBe(200)
    expect(none.json().session).toBe(null)
    expect(none.json().messages).toEqual([])
    expect(none.json().turns).toEqual([])
    await app.close()
  })
})
