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
const GROUP_SELF = `group_${GID}_${PERSON_A}`

/** 本地时间 → 秒（db 里 last_active_at 存秒）。 */
function sec(text: string): number {
  return Math.round(Date.parse(text.replace(" ", "T")) / 1000)
}
function ms(text: string): number {
  return Date.parse(text.replace(" ", "T"))
}

async function appAt(opts: { withData?: boolean; config?: Record<string, unknown> } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-sessions-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    ...(opts.config ?? {}),
  }, null, 2))
  if (opts.withData !== false) {
    const dev = path.join(base, "data", "smbot-dev")
    mkdirSync(path.join(dev, "records"), { recursive: true })
    // 会话库：A/B 两个 dm 会话、一个群会话、一个旧键 p: 行（结构与 src/session/sqlite.ts 一致）。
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
    // A、B、群A、群E（仅记录）、旧键 C、仅记录 D + 20 个填充 = 26
    expect(body.ok).toBe(true)
    expect(body.total).toBe(26)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(20)
    expect(body.sessions).toHaveLength(20)
    expect(body.sessions[0].key).toBe(`dm_${PERSON_A}`) // lastActiveAt 最晚
    expect(body.sessions[0].lastActiveAt).toBe(ms("2026-11-29 12:00:00"))
    // idle 表更晚的时间被合并
    const b = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_B}`)
    expect(b.lastActiveAt).toBe(ms("2026-11-29 11:30:00"))
    const page2 = (await app.inject({ method: "GET", url: "/api/admin/sessions?page=2", headers: AUTH })).json()
    expect(page2.page).toBe(2)
    expect(page2.sessions).toHaveLength(6)
    expect(Number(page2.total)).toBe(26)
    // pageSize 上限 100
    const big = (await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=200", headers: AUTH })).json()
    expect(big.pageSize).toBe(100)
    expect(big.sessions).toHaveLength(26)
    await app.close()
  })

  it("filters by kind and person (fuzzy); rejects bad kind", async () => {
    const { app } = await appAt()
    const group = (await app.inject({ method: "GET", url: "/api/admin/sessions?kind=group", headers: AUTH })).json()
    // 群A（session_map）+ 群E（仅存在于记录中）
    expect(group.total).toBe(2)
    expect(group.sessions.map((s: { key: string }) => s.key)).toContain(GROUP_SELF)
    const self = group.sessions.find((s: { key: string }) => s.key === GROUP_SELF)
    expect(self.kind).toBe("group")
    expect(self.groupId).toBe(GID)
    expect(self.person).toBe(PERSON_A)
    const dmB = (await app.inject({ method: "GET", url: `/api/admin/sessions?kind=dm&person=${PERSON_B}`, headers: AUTH })).json()
    expect(dmB.total).toBe(1)
    expect(dmB.sessions[0].key).toBe(`dm_${PERSON_B}`)
    // 工号模糊匹配
    const fuzzy = (await app.inject({ method: "GET", url: "/api/admin/sessions?person=h00901", headers: AUTH })).json()
    expect(fuzzy.total).toBe(20)
    const bad = await app.inject({ method: "GET", url: "/api/admin/sessions?kind=once", headers: AUTH })
    expect(bad.statusCode).toBe(400)
    await app.close()
  })

  it("covers session_map rows and supplements records-only keys with source", async () => {
    const { app } = await appAt()
    const body = (await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })).json()
    const byKey = new Map<string, { source: string }>(body.sessions.map((s: { key: string; source: string }) => [s.key, s.source]))
    expect(byKey.get(`dm_${PERSON_A}`)).toBe("session_map")
    expect(byKey.get(GROUP_SELF)).toBe("session_map")
    expect(byKey.get(`dm_${PERSON_C}`)).toBe("session_map") // 旧键 p: 行归并到 dm_
    expect(byKey.get(`dm_${PERSON_D}`)).toBe("records") // 仅存在于记录中
    const d = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_D}`)
    expect(d.hasSession).toBe(false)
    expect(d.lastActiveAt).toBe(ms("2026-11-29 09:00:00"))
    const a = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_A}`)
    expect(a.hasSession).toBe(true)
    const c = body.sessions.find((s: { key: string }) => s.key === `dm_${PERSON_C}`)
    expect(c.legacy).toBe(true)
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
    for (const leak of ["A 的第一条", "A 的回答", "群里的 A 消息", "旧键时期的消息", "run-a", "run-a2", "run-c", "run-g", "run-x"]) {
      expect(dump).not.toContain(leak)
    }
    // B 的工具事件挂接（仅 run-b）
    expect(raw.toolEvents).toHaveLength(1)
    expect(raw.toolEvents[0].run_id).toBe("run-b")
    expect(raw.toolEvents[0].tool).toBe("write")
    expect(raw.toolEvents[0].allowed).toBe(false)
    await app.close()
  })

  it("sanitizes absolute paths and never echoes the base dir", async () => {
    const { app } = await appAt()
    const list = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    expect(JSON.stringify(list.json())).not.toMatch(/[A-Za-z]:[\\/][^"]*h00914276/)
    const r = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_B}`, headers: AUTH })
    const raw = r.json()
    const dump = JSON.stringify(raw)
    expect(dump).not.toContain("D:\\h00914276")
    expect(dump).not.toContain("C:\\tmp")
    expect(dump).toContain("（内部路径已隐藏）")
    // recordsDir 标签绝不携带绝对路径
    expect(raw.recordsDir).toBe("data/smbot-dev/records（开发隔离副本）")
    expect(list.json().recordsDir).toBe("data/smbot-dev/records（开发隔离副本）")
    expect(raw.recordsDir).not.toMatch(/[A-Za-z]:[\\/]/)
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

  it("supports legacy p: keys both as lookup and inside records", async () => {
    const { app } = await appAt()
    // 用旧键查询：归并为 dm_{工号}，读得到 p: 时期的消息与工具事件
    const viaLegacy = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=p:${PERSON_C}`, headers: AUTH })).json()
    expect(viaLegacy.ok).toBe(true)
    expect(viaLegacy.key).toBe(`dm_${PERSON_C}`)
    expect(viaLegacy.legacy).toBe(true)
    expect(viaLegacy.messages.map((m: { text: string }) => m.text)).toContain("旧键时期的消息")
    expect(viaLegacy.messages.map((m: { text: string }) => m.text)).toContain("旧键时期的回答")
    expect(viaLegacy.toolEvents.map((e: { run_id: string }) => e.run_id)).toContain("run-c")
    // 用现行键查询也兼容旧键记录
    const viaCurrent = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_C}`, headers: AUTH })).json()
    expect(viaCurrent.messages).toHaveLength(viaLegacy.messages.length)
    expect(JSON.stringify(viaCurrent.messages)).toContain("旧键时期的消息")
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
    await app.close()
  })

  it("returns empty list when nothing is on disk and rejects invalid keys", async () => {
    const { app } = await appAt({ withData: false })
    const list = await app.inject({ method: "GET", url: "/api/admin/sessions", headers: AUTH })
    expect(list.statusCode).toBe(200)
    expect(list.json().ok).toBe(true)
    expect(list.json().total).toBe(0)
    expect(list.json().sessions).toEqual([])
    const bad = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=g:123", headers: AUTH })
    expect(bad.statusCode).toBe(400)
    const bad2 = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=nonsense", headers: AUTH })
    expect(bad2.statusCode).toBe(400)
    // 库不存在时详情也正常返回（session 为空、消息为空）
    const none = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${PERSON_A}`, headers: AUTH })
    expect(none.statusCode).toBe(200)
    expect(none.json().session).toBe(null)
    expect(none.json().messages).toEqual([])
    await app.close()
  })
})
