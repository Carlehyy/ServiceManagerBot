/**
 * 会话记录「读侧」端到端验收（SPEC-conv-record §7 / §8 验收矩阵 2-8）。
 *
 * 全部在临时目录 + isolated 模式下真实装配 Bot，绝不出网关：
 * 写侧由真实 orchestrator 产生 records/trajectory.jsonl，读侧走真实 admin HTTP 路由
 * （GET /api/admin/sessions、GET /api/admin/sessions/detail），断言列表/详情/诊断的可见性契约。
 *
 * 覆盖：
 * - 游客/团队固定提示私信、管理员私信、管理员群 @：列表可见、角色/计数/最后问答正确
 * - 管理员回合（会话事件桩）：会话 id 可解析、tools 计数、trace.available / coverage、详情步骤明细
 * - 外部推送（POST /send）：kind=push 行在列表/详情可见
 * - 会话库损坏：诊断报错但列表不空（绝不返回空列表掩盖故障）
 * - 早退回合（取消/重置只走分条回复）：详情与列表聚合都按 replies 回退可见（列表计入 bot 计数与最后回答）
 *
 * 注意：本文件是独立验证用例，不修改任何既有用例与实现。Pi 后端已退役：写侧用会话型桩
 * （backend=pi 标签仅为轨迹口径兼容）直灌记录器，读侧断言不变。
 */
import Fastify from "fastify"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { registerCallbackRoutes } from "../src/http/callback.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { ConfigLoader } from "../src/config/loader.js"
import { OutboxTransport } from "../src/chat/sender.js"
import type { ActionFrame } from "../src/gateway/protocol.js"
import { agentResult, type AgentClient, type AgentSessionStore } from "../src/agent/index.js"
import type { AskOptions } from "../src/agent/clients.js"
import { assembleBot, type Bot } from "../src/bot/assemble.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import type { TrajectoryLine, TrajectoryRecorder } from "../src/features/trajectory.js"
import { ADMIN, BASE_CONFIG, GID, GUEST, REPO_ROOT, TEAM, msg } from "./helpers.js"

const TOKEN = "test-token-value"
const AUTH = { authorization: `Bearer ${TOKEN}` }

/** 可切换失败的 OutboxTransport：用于制造 sent=false 的发送失败回合。 */
class SwitchableOutbox extends OutboxTransport {
  failNext = false
  override async send(frame: ActionFrame): Promise<boolean> {
    const ok = await super.send(frame)
    if (this.failNext) {
      this.failNext = false
      return false
    }
    return ok
  }
}

/** 会话型桩（backend=pi 仅为轨迹落盘口径）：会话入库 + 工具/消息事件直灌轨迹记录器。 */
class EventedSessionAgent implements AgentClient {
  readonly backend = "pi"
  constructor(
    private readonly store: () => AgentSessionStore,
    private readonly recorder: () => TrajectoryRecorder | null,
    private readonly reply: (p: string) => string,
  ) {}
  private slot(key: string): string { return `pi:${key}` }
  async ask(_prompt: string, o: AskOptions): Promise<ReturnType<typeof agentResult>> {
    const slot = this.slot(o.chatKey)
    let sess = this.store().get(slot) ?? ""
    if (sess) this.store().touch(slot)
    else {
      sess = randomUUID()
      this.store().set(slot, sess, o.kind ?? "chat")
    }
    const text = await this.reply(_prompt)
    const emit = (ev: unknown) => this.recorder()?.notePiEvent(sess, ev)
    emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read_file", args: { path: "apps/smbot/src/bot/assemble.ts" } })
    emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read_file", result: "ok: assembleBot", isError: false })
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text },
          { type: "thinking", thinking: "内部推理" },
        ],
        usage: { input: 12, output: 7, totalTokens: 19 },
        stopReason: "end_turn",
      },
    })
    return agentResult({ text, sessionId: sess, ok: true, accepted: true, meta: { backend: "pi" } })
  }
  async askOnce(): Promise<ReturnType<typeof agentResult>> {
    return agentResult({ text: "qa", ok: true })
  }
  hasSession(key: string): boolean { return Boolean(this.store().get(this.slot(key))) }
  sessionAge(): number { return 0 }
  dropSession(key: string): void { this.store().drop(this.slot(key)) }
  health(): boolean { return true }
  close(): void {}
}

interface Fixture {
  baseDir: string
  bot: Bot
  outbox: SwitchableOutbox
  loader: ConfigLoader
  agent: EventedSessionAgent
}

/** 真实装配 + 会话事件桩：轨迹/会话映射都走真实写侧。 */
function mkFixture(piReply = "管理员最终答案：入口在 assemble.ts。"): Fixture {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-sessions-e2e-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  writeFileSync(
    path.join(baseDir, "eabot_config", "config.json"),
    JSON.stringify({ ...BASE_CONFIG, enable_intent_router: false }),
    "utf8",
  )

  let botRef: Bot | null = null
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const outbox = new SwitchableOutbox(null)
  const agent = new EventedSessionAgent(
    // store 在装配时创建：桩懒取，首次 ask 前一定已完成装配。
    () => botRef!.deps.store,
    () => botRef?.recorder ?? null,
    () => piReply,
  )
  const bot = assembleBot({
    baseDir,
    loader,
    transport: outbox,
    callbackPort: 4181,
    env: {},
    agent,
    codehub: new FakeCodeHub(),
    dataMode: "isolated",
    templateRoot: REPO_ROOT,
    chunkGapMs: 0,
    batchDebounceMs: 20,
    legacyTestMode: true,
  })
  botRef = bot
  return { baseDir, bot, outbox, loader, agent }
}

function closeFixture(f: Fixture): void {
  try { f.agent.close() } catch { /* 已关闭 */ }
  try { f.bot.close() } catch { /* 已关闭 */ }
  rmSync(f.baseDir, { recursive: true, force: true })
}

type TrajLine = TrajectoryLine

function trajLines(file: string): TrajLine[] {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as TrajLine)
}

async function adminApp(f: Fixture) {
  const app = Fastify({ logger: false })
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
  return app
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
  db: { path: string; exists: boolean; size: number; mtime: number; error: string }
  records: Array<{ name: string; path: string; exists: boolean; size: number }>
  trajectory: { path: string; exists: boolean; size: number; lines: number }
  toolAudit: { path: string; exists: boolean; size: number; hasToolEvents: boolean }
  instanceStartedAt: number
  agentBackend: string
  limits: { pageSize: number; chatBytes: number; trajectoryBytes: number; toolAuditBytes: number }
  skipped: { sessionMapRows: number; recordsLines: number; systemEntries: number; unresolvedKeys: string[] }
}

interface ListResponse {
  ok: boolean
  total: number
  page: number
  pageSize: number
  recordsDir: string
  items: SessionItem[]
  sessions: SessionItem[]
  diagnostics: Diagnostics
}

interface DetailTurn {
  turnId: string
  kind: "turn" | "skip" | "push"
  at: number
  person: string
  role: string | null
  convKey: string
  sceneKey: string
  agentSlot: string
  agentBackend: string
  agentSessionId: string
  intent: string
  outcome: string
  error: string
  traceSource: "trajectory" | "legacy"
  inbound: { text: string; quoted: string; msgId: string }
  outbound: { text: string; sent: boolean; fromKb: boolean; error: string; replies: string[] }
  steps: Array<{ kind: string; tool: string; args: string; result: string; text: string; isError: boolean; durationMs: number }>
}

interface DetailResponse {
  ok: boolean
  key: string
  convKey: string
  kind: string
  person: string
  sessionId: string
  hasSession: boolean
  session: (SessionItem & { messages: Array<{ role: "user" | "bot"; text: string; ts: number; fromKb: boolean }> }) | null
  messages: Array<{ ts: string; role: "user" | "bot"; sender: string; text: string; meta: Record<string, string | boolean> }>
  turns: DetailTurn[]
  trace: TraceInfo
  recordsDir: { label: string; path: string; mode: string }
  diagnostics: Diagnostics
}

function itemOfKey(list: ListResponse, key: string): SessionItem {
  const found = list.items.find((i) => i.key === key)
  if (!found) throw new Error(`列表缺少 ${key}: ${list.items.map((i) => i.key).join(",")}`)
  return found
}

function kinds(line: TrajLine): string[] {
  return (line.steps ?? []).map((s) => s.kind).filter((k) => k !== "note")
}

function outText(line: TrajLine): string {
  return [line.outbound?.text ?? "", ...(line.outbound?.replies ?? [])].filter(Boolean).join("\n")
}

describe("会话记录端到端：写侧落盘 → 管理面列表/详情", () => {
  it("游客/团队/管理员私信 + 管理员群 @：列表计数、角色、Pi 会话与工具明细全部可读", { timeout: 120_000 }, async () => {
    const f = mkFixture()
    let app: Awaited<ReturnType<typeof adminApp>> | null = null
    try {
      const { bot, outbox } = f
      await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "怎么申请权限" }))
      await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "帮我查一下准入手册" }))
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "帮我看下入口在哪" }))
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: GID, text: "@服务经理Bot 群里的入口在哪里" }))

      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(4)
      const guestLine = lines.find((l) => l.convKey === `dm_${GUEST}`)
      const teamLine = lines.find((l) => l.convKey === `dm_${TEAM}`)
      const adminLine = lines.find((l) => l.convKey === `dm_${ADMIN}`)
      const groupLine = lines.find((l) => l.convKey === `group_${GID}_${ADMIN}`)
      if (!guestLine || !teamLine || !adminLine || !groupLine) throw new Error("轨迹缺少角色会话行")

      // 写侧：角色路径与会话/步骤
      expect(guestLine.role).toBe("guest")
      expect(guestLine.intent).toBe("role_gated")
      expect(guestLine.outbound?.fromKb).toBe(false)
      expect(outText(guestLine)).toContain("未开通智能问答")
      expect(kinds(guestLine)).toEqual(["router"])
      expect(guestLine.agentSessionId ?? "").toBe("")

      expect(teamLine.role).toBe("team")
      expect(teamLine.intent).toBe("role_gated")
      expect(teamLine.outbound?.fromKb).toBe(false)

      expect(adminLine.role).toBe("admin")
      expect(adminLine.agentBackend).toBe("pi")
      expect(adminLine.sceneKey ?? "").toContain(`dm_${ADMIN}`)
      expect(adminLine.agentSlot).toBe(`pi:${adminLine.sceneKey}`)
      const mapped = bot.deps.store.get(adminLine.agentSlot as string)
      expect(mapped).toBeTruthy()
      expect(adminLine.agentSessionId).toBe(mapped)
      expect(kinds(adminLine)).toEqual(["router", "agent_start", "tool_start", "tool_end", "assistant"])
      const toolStart = adminLine.steps?.find((s) => s.kind === "tool_start")
      expect(toolStart?.tool).toBe("read_file")
      expect(toolStart?.args ?? "").toContain("assemble.ts")
      expect(adminLine.agent?.usage).toEqual({ input: 12, output: 7, totalTokens: 19 })
      expect(JSON.stringify(adminLine)).not.toContain("内部推理")
      expect(outText(adminLine)).toContain("管理员最终答案")

      expect(groupLine.role).toBe("admin")
      expect(groupLine.convKey).toBe(`group_${GID}_${ADMIN}`)
      expect(kinds(groupLine)).toContain("tool_start")

      // 读侧：列表
      app = await adminApp(f)
      const listRes = await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })
      expect(listRes.statusCode).toBe(200)
      const list = listRes.json() as ListResponse
      expect(list.ok).toBe(true)
      expect(list.sessions).toEqual(list.items)
      expect(list.total).toBe(4)

      const guest = itemOfKey(list, `dm_${GUEST}`)
      expect(guest.kind).toBe("dm")
      expect(guest.person).toBe(GUEST)
      expect(guest.role).toBe("guest")
      expect(guest.counts).toMatchObject({ turns: 1, user: 1, bot: 1, tools: 0, errors: 0 })
      expect(guest.hasSession).toBe(false)
      expect(guest.sessionId).toBe("")
      expect(guest.lastAnswer).toContain("未开通智能问答")
      expect(guest.sources).toContain("trajectory")

      const team = itemOfKey(list, `dm_${TEAM}`)
      expect(team.role).toBe("team")
      expect(team.counts).toMatchObject({ turns: 1, user: 1, bot: 1, tools: 0, errors: 0 })

      const admin = itemOfKey(list, `dm_${ADMIN}`)
      expect(admin.role).toBe("admin")
      expect(admin.counts).toMatchObject({ turns: 1, user: 1, bot: 1, tools: 1, errors: 0 })
      expect(admin.hasSession).toBe(true)
      expect(admin.sessionId).toBe(mapped)
      expect(admin.agentSessionId).toBe(mapped)
      expect(admin.agentSlot).toBe(adminLine.agentSlot)
      expect(admin.trace.available).toBe(true)
      expect(admin.trace.steps).toBeGreaterThanOrEqual(5)
      expect(admin.trace.coverage).toBe("full")
      expect(admin.lastQuestion).toBe("帮我看下入口在哪")
      expect(admin.lastAnswer).toContain("管理员最终答案")

      const group = itemOfKey(list, `group_${GID}_${ADMIN}`)
      expect(group.kind).toBe("group")
      expect(group.groupId).toBe(GID)
      expect(group.person).toBe(ADMIN)
      expect(group.counts.tools).toBe(1)
      expect(group.trace.available).toBe(true)
      expect(group.trace.coverage).toBe("full")

      // SPEC §8-8：诊断可自证数据目录/文件/口径
      expect(list.diagnostics.dataMode).toBe("isolated")
      expect(list.diagnostics.recordsDir).toContain(path.join("data", "smbot-dev", "records"))
      expect(list.diagnostics.recordsDirLabel).toContain("开发隔离副本")
      expect(list.diagnostics.db.exists).toBe(true)
      expect(list.diagnostics.db.error).toBe("")
      expect(list.diagnostics.trajectory.exists).toBe(true)
      expect(list.diagnostics.trajectory.lines).toBe(4)
      expect(list.diagnostics.limits.pageSize).toBe(100)
      expect(list.diagnostics.skipped.unresolvedKeys).toEqual([])

      // 详情：管理员私信（步骤明细 + Pi 会话 + 消息时间线）
      const detailRes = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${ADMIN}`, headers: AUTH })
      expect(detailRes.statusCode).toBe(200)
      const detail = detailRes.json() as DetailResponse
      expect(detail.ok).toBe(true)
      expect(detail.kind).toBe("dm")
      expect(detail.hasSession).toBe(true)
      expect(detail.sessionId).toBe(mapped)
      expect(detail.recordsDir.mode).toBe("isolated")
      expect(detail.diagnostics.trajectory.lines).toBe(4)
      expect(detail.turns).toHaveLength(1)
      const dt = detail.turns[0]
      if (!dt) throw new Error("详情缺少回合")
      expect(dt.traceSource).toBe("trajectory")
      expect(dt.agentSessionId).toBe(mapped)
      expect(dt.outbound.text).toContain("管理员最终答案")
      expect(dt.steps.map((s) => s.kind)).toContain("tool_start")
      const dtTool = dt.steps.find((s) => s.kind === "tool_start")
      expect(dtTool?.tool).toBe("read_file")
      expect(dtTool?.args ?? "").toContain("assemble.ts")
      const dtToolEnd = dt.steps.find((s) => s.kind === "tool_end")
      expect(dtToolEnd?.tool).toBe("read_file")
      expect(dtToolEnd?.result ?? "").toContain("ok")
      expect(dtToolEnd?.durationMs).toBeGreaterThanOrEqual(0)
      expect(detail.trace.available).toBe(true)
      expect(detail.trace.coverage).toBe("full")
      const msgs = detail.session?.messages ?? []
      expect(msgs.some((m) => m.role === "user" && m.text === "帮我看下入口在哪")).toBe(true)
      expect(msgs.some((m) => m.role === "bot" && m.text.includes("管理员最终答案"))).toBe(true)

      // 详情：游客（无会话映射、固定提示回复可见）
      const guestDetail = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${GUEST}`, headers: AUTH })).json() as DetailResponse
      expect(guestDetail.hasSession).toBe(false)
      expect(guestDetail.sessionId).toBe("")
      expect(guestDetail.turns).toHaveLength(1)
      expect(guestDetail.turns[0]?.outbound.fromKb).toBe(false)
      expect(guestDetail.session?.messages.some((m) => m.role === "bot" && m.text.includes("未开通智能问答"))).toBe(true)

      // 未登录必须 401（沿用既有鉴权，不因新增路由放宽）
      const anon = await app.inject({ method: "GET", url: "/api/admin/sessions" })
      expect(anon.statusCode).toBe(401)
    } finally {
      if (app) await app.close()
      closeFixture(f)
    }
  })

  it("外部推送：POST /send 单列 kind=push 行，列表/详情可见（SPEC §8-7）", { timeout: 60_000 }, async () => {
    const f = mkFixture()
    let adminAppInst: Awaited<ReturnType<typeof adminApp>> | null = null
    let cbApp: ReturnType<typeof Fastify> | null = null
    try {
      const { bot } = f
      cbApp = Fastify({ logger: false })
      await registerCallbackRoutes(cbApp, {
        sendText: async (account, text) => { await bot.messenger.sendText(text, account) },
        adminAcct: () => ADMIN,
      })
      await cbApp.ready()
      const pushText = "这是一条外部推送"
      const res = await cbApp.inject({ method: "POST", url: "/send", payload: { account: GUEST, text: pushText } })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ ok: true })

      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(1)
      const push = lines[0]
      if (!push) throw new Error("缺少推送轨迹行")
      expect(push.kind).toBe("push")
      expect(push.convKey).toBe(`dm_${GUEST}`)
      expect(push.outbound?.text).toBe(pushText)
      expect(push.outbound?.sent).toBe(true)

      adminAppInst = await adminApp(f)
      const list = (await adminAppInst.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })).json() as ListResponse
      expect(list.total).toBe(1)
      const item = itemOfKey(list, `dm_${GUEST}`)
      expect(item.counts).toMatchObject({ turns: 1, user: 0, bot: 1, tools: 0, errors: 0 })
      expect(item.lastAnswer).toBe(pushText)
      expect(item.trace.available).toBe(true)
      expect(item.trace.coverage).toBe("none")
      expect(item.trace.reason).toBe("该条目只有外部推送，没有用户消息")

      const detail = (await adminAppInst.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${GUEST}`, headers: AUTH })).json() as DetailResponse
      expect(detail.turns).toHaveLength(1)
      expect(detail.turns[0]?.kind).toBe("push")
      expect(detail.turns[0]?.outbound.text).toBe(pushText)
    } finally {
      if (cbApp) await cbApp.close()
      if (adminAppInst) await adminAppInst.close()
      closeFixture(f)
    }
  })

  it("会话库损坏：诊断明确报错，列表仍返回已落盘会话而不是空列表（SPEC §8-8）", { timeout: 60_000 }, async () => {
    const f = mkFixture()
    let app: Awaited<ReturnType<typeof adminApp>> | null = null
    try {
      const { bot, baseDir } = f
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "帮我看下入口在哪" }))
      expect(trajLines(bot.records.trajectory)).toHaveLength(1)
      const dbPath = path.join(baseDir, "data", "smbot-dev", "smbot_sessions.db")
      expect(existsSync(dbPath)).toBe(true)
      f.agent.close()
      bot.close()
      writeFileSync(dbPath, "this is not a sqlite database")

      app = await adminApp(f)
      const listRes = await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })
      expect(listRes.statusCode).toBe(200)
      const list = listRes.json() as ListResponse
      expect(list.ok).toBe(true)
      expect(list.items.length).toBeGreaterThan(0)
      expect(list.total).toBeGreaterThanOrEqual(1)
      const item = itemOfKey(list, `dm_${ADMIN}`)
      expect(item.counts.turns).toBe(1)
      expect(item.hasSession).toBe(false)
      expect(list.diagnostics.db.exists).toBe(true)
      expect(list.diagnostics.db.error).not.toBe("")
      expect(list.diagnostics.recordsDirLabel).toContain("开发隔离副本")
    } finally {
      if (app) await app.close()
      // bot/pi 可能已提前关闭：closeFixture 内部 try 兼容
      closeFixture(f)
    }
  })
})

/**
 * 早退回合的 outbound 内容只存在于分条回复（outbound.replies），outbound.text 为空。
 * 详情/时间线与列表聚合都按 replies 回退是契约（均已实现）。
 */
describe("分条回复回合（outbound.text 为空、内容只在 outbound.replies）", () => {
  it("详情/时间线按 replies 回退：重置提示可见，发送失败标记可读", { timeout: 60_000 }, async () => {
    const f = mkFixture()
    let app: Awaited<ReturnType<typeof adminApp>> | null = null
    try {
      const { bot, outbox } = f
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "新任务" }))
      outbox.failNext = true
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "/会话重置" }))

      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(2)
      const okLine = lines[0]
      const failLine = lines[1]
      if (!okLine || !failLine) throw new Error("缺少重置回合轨迹")
      // 写侧现状：重置/取消类早退只经 Messenger 分条回调，全文不落 outbound.text
      expect(okLine.outcome).toBe("reset")
      expect(okLine.outbound?.text ?? "").toBe("")
      expect(okLine.outbound?.replies?.length ?? 0).toBeGreaterThan(0)
      expect(okLine.outbound?.sent).toBe(true)
      expect(okLine.outbound?.replies?.join("\n") ?? "").toContain("已开启新任务")
      expect(failLine.outbound?.text ?? "").toBe("")
      expect(failLine.outbound?.sent).toBe(false)
      expect(failLine.outbound?.error).toBe("send_failed")
      expect(failLine.outbound?.replies?.length ?? 0).toBeGreaterThan(0)

      app = await adminApp(f)
      const detail = (await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=dm_${ADMIN}`, headers: AUTH })).json() as DetailResponse
      expect(detail.turns).toHaveLength(2)
      expect(detail.turns[0]?.outbound.text).toBe("")
      expect(detail.turns[0]?.outbound.replies.join("\n")).toContain("已开启新任务")
      expect(detail.turns[1]?.outbound.sent).toBe(false)
      expect(detail.turns[1]?.outbound.error).toBe("send_failed")
      const botMsgs = (detail.session?.messages ?? []).filter((m) => m.role === "bot")
      // 两个回合的分条回复正文相同（重置提示固定文案），时间线按文本去重后只保留一条：
      // 这里断言 replies 回退能取到正文本身，而不是断言条数。
      expect(botMsgs.length).toBeGreaterThanOrEqual(1)
      expect(botMsgs.every((m) => m.text.includes("已开启新任务"))).toBe(true)
    } finally {
      if (app) await app.close()
      closeFixture(f)
    }
  })

  it("列表聚合计入 replies 文本：counts.bot=2、counts.errors=1、lastAnswer 取 replies", { timeout: 60_000 }, async () => {
    const f = mkFixture()
    let app: Awaited<ReturnType<typeof adminApp>> | null = null
    try {
      const { bot, outbox } = f
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "新任务" }))
      outbox.failNext = true
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "/会话重置" }))
      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(2)
      const failLine = lines[1]
      if (!failLine) throw new Error("缺少失败重置回合")
      const failedText = (failLine.outbound?.replies ?? []).join("\n\n")

      app = await adminApp(f)
      const list = (await app.inject({ method: "GET", url: "/api/admin/sessions?pageSize=100", headers: AUTH })).json() as ListResponse
      const item = itemOfKey(list, `dm_${ADMIN}`)
      // 契约：两个回合都有分条回复正文 → bot 计数为 2；第二个回合 sent=false → errors=1。
      expect(item.counts.turns).toBe(2)
      expect(item.counts.user).toBe(2)
      expect(item.counts.bot).toBe(2)
      expect(item.counts.errors).toBe(1)
      expect(item.lastAnswer).toBe(failedText)
    } finally {
      if (app) await app.close()
      closeFixture(f)
    }
  })
})
