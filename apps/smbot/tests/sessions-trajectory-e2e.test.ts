/**
 * 会话记录「升级前历史数据」端到端验收（SPEC-conv-record §8 验收矩阵 6）。
 *
 * 构造一个只有旧 chat.jsonl / questions.jsonl + session_map 的真实数据目录：
 * - 没有 records/trajectory.jsonl；
 * - session_map 里同时有真实 Pi 会话槽（pi:chat|dm_…|…）和旧键 p:{工号}；
 * - 历史记录里的旧群级 g:{群} 键按 sender 归一为 group_{群}_{人员} 成员会话。
 *
 * 断言读侧：
 * - 旧会话仍然出现在列表里（不能因为缺轨迹就消失）；
 * - 追溯能力明确为「升级前的历史数据没有执行过程记录，仅还原问答」（available=false / coverage=replies）；
 * - sessionId / agentSlot 仍能从 session_map 解析；
 * - 拆分后的群成员会话可展开；直接请求旧群级 key 仍保护性返回 400。
 *
 * 只读验证：不写现网数据、不改实现；临时目录内自建数据并清理。
 */
import Fastify from "fastify"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { ADMIN, BASE_CONFIG, GID, USER } from "./helpers.js"

const TOKEN = "test-token-value"
const AUTH = { authorization: `Bearer ${TOKEN}` }
const LEGACY_REASON = "升级前的历史数据没有执行过程记录，仅还原问答"

function sec(iso: string): number {
  return Math.round(Date.parse(iso) / 1000)
}

interface LegacyFixture {
  baseDir: string
  loader: ConfigLoader
}

/** 升级前数据形态：records 里只有 chat/questions，DB 里只有 session_map / idle。 */
function mkLegacyFixture(): LegacyFixture {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-sessions-legacy-e2e-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  writeFileSync(path.join(baseDir, "eabot_config", "config.json"), JSON.stringify(BASE_CONFIG), "utf8")

  const records = path.join(baseDir, "data", "smbot-dev", "records")
  mkdirSync(records, { recursive: true })
  const line = (file: string, rec: Record<string, unknown>): void => appendFileSync(file, JSON.stringify(rec) + "\n", "utf8")
  const chat = path.join(records, "chat.jsonl")
  const qa = path.join(records, "questions.jsonl")

  // 升级前的私聊问答（真实 Pi 会话槽存在，但没有 trajectory）。
  line(chat, { ts: "2026-01-05T09:00:00.000Z", msgId: "legacy-m1", sender: ADMIN, content: "升级前的历史问题", answered: true, chatKey: `dm_${ADMIN}` })
  line(chat, { ts: "2026-01-05T09:10:03.000Z", msgId: "legacy-m2", sender: USER, content: "@服务经理Bot 升级前的群聊问题", answered: true, chatKey: `g:${GID}` })
  line(chat, { ts: "2026-01-05T09:10:04.000Z", msgId: "legacy-context", sender: USER, content: "普通群闲聊，没有 @Bot", answered: false, chatKey: `g:${GID}` })
  line(qa, { ts: "2026-01-05T09:00:02.000Z", sender: ADMIN, question: "升级前的历史问题", answer: "升级前的历史回答", from_kb: true, chatKey: `dm_${ADMIN}` })

  // 会话库：真实 Pi 会话槽 + 旧键 p:{工号}（读侧必须归一到 dm_{工号} 并取最新槽）。
  const db = new DatabaseSync(path.join(baseDir, "data", "smbot-dev", "smbot_sessions.db"))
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
  ins.run(`p:${ADMIN}`, "pi_legacy_0", "chat", sec("2025-12-20T08:00:00.000Z"), sec("2025-12-20T09:00:00.000Z"), sec("2025-12-20T09:00:00.000Z"))
  ins.run(`pi:chat|dm_${ADMIN}|public|main`, "pi_legacy_1", "chat", sec("2026-01-05T08:00:00.000Z"), sec("2026-01-05T09:00:00.000Z"), sec("2026-01-05T09:00:00.000Z"))
  db.prepare("INSERT INTO idle(conv_key, last_active_at) VALUES(?, ?)").run(`dm_${ADMIN}`, sec("2026-01-05T09:05:00.000Z"))
  db.close()

  const loader = new ConfigLoader(baseDir)
  loader.load()
  return { baseDir, loader }
}

interface Counts {
  turns: number
  user: number
  bot: number
  tools: number
  errors: number
  approx?: boolean
}

interface TraceInfo {
  available: boolean
  reason: string
  coverage: "full" | "replies" | "none"
  steps: number
  notes: string[]
}

interface SessionItem {
  key: string
  convKey: string
  kind: string
  person: string
  groupId: string
  role: string | null
  source: string
  sources: string[]
  hasSession: boolean
  sessionId: string
  agentSessionId: string
  agentSlot: string
  sceneKey: string
  agentBackend: string
  legacy: boolean
  counts: Counts
  lastQuestion: string
  lastAnswer: string
  lastOutcome: string
  trace: TraceInfo
  detailAllowed: boolean
}

interface Diagnostics {
  dataMode: string
  recordsDir: string
  recordsDirLabel: string
  trajectory: { path: string; exists: boolean; size: number; lines: number }
  db: { path: string; exists: boolean; size: number; mtime: number; error: string }
  limits: { pageSize: number; chatBytes: number; trajectoryBytes: number; toolAuditBytes: number }
  skipped: {
    sessionMapRows: number
    recordsLines: number
    systemEntries: number
    unresolvedKeys: string[]
    groupLevelRecords?: number
    contextOnlyRecords?: number
  }
}

interface ListResponse {
  ok: boolean
  total: number
  items: SessionItem[]
  sessions: SessionItem[]
  diagnostics: Diagnostics
}

interface DetailTurn {
  turnId: string
  kind: "turn" | "skip" | "push"
  person: string
  role: string | null
  convKey: string
  traceSource: "trajectory" | "legacy"
  intent: string
  outcome: string
  inbound: { text: string; quoted: string; msgId: string }
  outbound: { text: string; sent: boolean; fromKb: boolean; error: string; replies: string[] }
  steps: unknown[]
}

interface DetailResponse {
  ok: boolean
  key: string
  kind: string
  person: string
  legacy: boolean
  sessionId: string
  hasSession: boolean
  source: string
  session: (SessionItem & { messages: Array<{ role: "user" | "bot"; text: string; ts: number; fromKb: boolean }> }) | null
  messages: Array<{ ts: string; role: "user" | "bot"; sender: string; text: string; meta: Record<string, string | boolean> }>
  turns: DetailTurn[]
  trace: TraceInfo
  recordsDir: { label: string; path: string; mode: string }
  diagnostics: Diagnostics
  limitations: string[]
}

describe("会话记录端到端：升级前历史数据仍可见、明确无执行过程", () => {
  it("只有 chat/questions + session_map 时：列表可见、trace 说明升级前无过程、sessionId 可解析、群级不展开", { timeout: 120_000 }, async () => {
    const f = mkLegacyFixture()
    const app = Fastify({ logger: false })
    try {
      await registerAdminRoutes(app, {
        baseDir: f.baseDir,
        loader: f.loader,
        token: TOKEN,
        ports: {
          host: "127.0.0.1",
          callback: DEV_DEFAULT_PORTS.callback,
          admin: DEV_DEFAULT_PORTS.admin,
          ui: DEV_DEFAULT_PORTS.ui,
          connectGateway: false,
          wsUrl: "ws://127.0.0.1:4180",
        },
        env: {},
        startedAt: new Date(),
        agentBackend: "pi",
        dataMode: "isolated",
      })
      await app.ready()

      const listRes = await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })
      expect(listRes.statusCode).toBe(200)
      const list = listRes.json() as ListResponse
      expect(list.ok).toBe(true)
      expect(list.sessions).toEqual(list.items)
      expect(list.total).toBe(2)

      // 诊断自证：确实没有 trajectory，DB 可读，目录口径为 isolated
      expect(list.diagnostics.dataMode).toBe("isolated")
      expect(list.diagnostics.recordsDir).toContain(path.join("data", "smbot-dev", "records"))
      expect(list.diagnostics.recordsDirLabel).toContain("开发隔离副本")
      expect(list.diagnostics.trajectory.exists).toBe(false)
      expect(list.diagnostics.trajectory.lines).toBe(0)
      expect(list.diagnostics.trajectory.path).toContain(path.join("records", "trajectory.jsonl"))
      expect(list.diagnostics.db.exists).toBe(true)
      expect(list.diagnostics.db.error).toBe("")

      // 历史私聊：仍在列表里，来源合并 session_map + idle + chat + questions（无 trajectory）
      const dm = list.items.find((i) => i.key === `dm_${ADMIN}`)
      if (!dm) throw new Error(`列表缺少历史私聊 dm_${ADMIN}: ${list.items.map((i) => i.key).join(",")}`)
      expect(dm.kind).toBe("dm")
      expect(dm.person).toBe(ADMIN)
      expect(dm.role).toBe("admin")
      expect(dm.legacy).toBe(true)
      expect(dm.sources).toEqual(["session_map", "idle", "chat", "questions"])
      expect(dm.source).toBe("session_map")
      expect(dm.counts).toMatchObject({ turns: 1, user: 1, bot: 1, tools: 0, errors: 0 })
      expect(dm.lastQuestion).toBe("升级前的历史问题")
      expect(dm.lastAnswer).toBe("升级前的历史回答")
      expect(dm.detailAllowed).toBe(true)

      // 追溯能力：明确「升级前无执行过程记录」，不虚构步骤
      expect(dm.trace.available).toBe(false)
      expect(dm.trace.reason).toBe(LEGACY_REASON)
      expect(dm.trace.coverage).toBe("replies")
      expect(dm.trace.steps).toBe(0)

      // session_map 解析：真实 Pi 会话槽（比旧键 p: 新）胜出，且暴露 agentSlot/sceneKey
      expect(dm.hasSession).toBe(true)
      expect(dm.sessionId).toBe("pi_legacy_1")
      expect(dm.agentSessionId).toBe("pi_legacy_1")
      expect(dm.agentSlot).toBe(`pi:chat|dm_${ADMIN}|public|main`)
      expect(dm.sceneKey).toBe("chat")
      expect(dm.agentBackend).toBe("pi")

      // 旧群级 g: 键按 sender 归一为成员会话；正常列表不再出现无人员群级条目
      const groupKey = `group_${GID}_${USER}`
      const group = list.items.find((i) => i.key === groupKey)
      if (!group) throw new Error(`列表缺少归一化群成员会话 ${groupKey}: ${list.items.map((i) => i.key).join(",")}`)
      expect(group.kind).toBe("group")
      expect(group.person).toBe(USER)
      expect(group.groupId).toBe(GID)
      expect(group.legacy).toBe(true)
      expect(group.detailAllowed).toBe(true)
      expect(group.counts).toMatchObject({ turns: 1, user: 1, bot: 0, tools: 0, errors: 0 })
      expect(group.trace.available).toBe(false)
      expect(group.trace.coverage).toBe("replies")
      expect(group.trace.reason).toBe(LEGACY_REASON)
      expect(list.items.some((i) => i.key === `group_${GID}`)).toBe(false)
      expect(list.diagnostics.skipped.contextOnlyRecords).toBe(1)

      // 详情：私聊按 chat/questions 还原问答，明示历史来源与局限
      const detailRes = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${ADMIN}`, headers: AUTH })
      expect(detailRes.statusCode).toBe(200)
      const detail = detailRes.json() as DetailResponse
      expect(detail.ok).toBe(true)
      expect(detail.key).toBe(`dm_${ADMIN}`)
      expect(detail.kind).toBe("dm")
      expect(detail.legacy).toBe(true)
      expect(detail.hasSession).toBe(true)
      expect(detail.sessionId).toBe("pi_legacy_1")
      expect(detail.source).toBe("session_map")
      expect(detail.recordsDir.mode).toBe("isolated")
      expect(detail.recordsDir.label).toContain("开发隔离副本")
      expect(detail.diagnostics.trajectory.exists).toBe(false)
      expect(detail.trace.available).toBe(false)
      expect(detail.trace.reason).toBe(LEGACY_REASON)
      expect(detail.trace.coverage).toBe("replies")
      expect(detail.trace.notes.some((n) => n.includes("不含 Pi 执行过程") || n.includes("没有执行过程"))).toBe(true)
      expect(detail.limitations.some((n) => n.includes("升级前的历史数据没有执行过程记录"))).toBe(true)

      expect(detail.turns).toHaveLength(1)
      const turn = detail.turns[0]
      if (!turn) throw new Error("详情缺少还原回合")
      expect(turn.traceSource).toBe("legacy")
      expect(turn.kind).toBe("turn")
      expect(turn.intent).toBe("")
      expect(turn.outcome).toBe("replied")
      expect(turn.inbound.text).toBe("升级前的历史问题")
      expect(turn.inbound.msgId).toBe("legacy-m1")
      expect(turn.outbound.text).toBe("升级前的历史回答")
      expect(turn.outbound.sent).toBe(true)
      expect(turn.outbound.fromKb).toBe(true)
      expect(turn.steps).toEqual([])

      // 旧详情结构 messages：chat 用户消息 + questions 回复；时间线合并同一份内容
      expect(detail.messages).toHaveLength(2)
      expect(detail.messages[0]).toMatchObject({ role: "user", sender: ADMIN, text: "升级前的历史问题" })
      expect(detail.messages[1]).toMatchObject({ role: "bot", text: "升级前的历史回答" })
      const timeline = detail.session?.messages ?? []
      expect(timeline.some((m) => m.role === "user" && m.text === "升级前的历史问题")).toBe(true)
      expect(timeline.some((m) => m.role === "bot" && m.text === "升级前的历史回答")).toBe(true)

      // 群级历史详情：按契约 400，绝不展开成员内容
      for (const key of [`group_${GID}`, `g:${GID}`]) {
        const res = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(key)}`, headers: AUTH })
        expect(res.statusCode).toBe(400)
        expect(res.json()).toMatchObject({ ok: false, error: "群级历史记录不展开成员内容" })
      }

      // 未知键仍是 400（不因历史数据缺失而 500）
      const unknown = await app.inject({ method: "GET", url: "/api/admin/sessions/detail?key=not-a-key", headers: AUTH })
      expect(unknown.statusCode).toBe(400)
      expect(unknown.json()).toMatchObject({ ok: false })
    } finally {
      await app.close()
      rmSync(f.baseDir, { recursive: true, force: true })
    }
  })
})
