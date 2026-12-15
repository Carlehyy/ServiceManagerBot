/**
 * 后台会话读路径的 ACP 口径（本机 ACP 改造）。
 *
 * 全部使用临时目录里的合成数据：不联网、不读真实会话库 / 记录 / 名单。
 * 夹具按 session/sqlite.ts 的表结构直接建库，并故意写入远端 session_id 与授权 / 配置指纹，
 * 用来证明管理面只输出「列表元数据」（ACP 逻辑槽、人员、Agent、时间）：
 * - ACP 逻辑槽按获准来源隔离，不归并到别人的会话；
 * - ACP 不冒充 Pi 会话映射（hasSession / sessionId 只表示 Pi）；
 * - 远端会话 id 与授权指纹不出站；
 * - 历史不被改标：升级前还原的回合、更早的 Pi 执行不继承 ACP 的后端与 Agent。
 *
 * 角色口径（会话角色只做展示，不授予任何权限）：
 * - 已配置 access_policy 时以现行策略为准（自定义角色在三档里归入 team，兼容旧 role 筛选）；
 * - 无现行授权的人按获准记录（approved_sessions.role_id）还原并标注已撤权 / 已删除 / 黑名单；
 * - 旧 admins/team_members 名单在策略配置后不再参与显示；未配置策略时才沿用旧名单口径。
 *
 * 注意：本文件聚焦会话读路径契约，直接注册独立导出的 registerSessionsRoutes（不经完整装配）；
 * 登录鉴权等装配层行为由 admin-sessions.test.ts / sessions-e2e.test.ts 的完整 registerAdminRoutes 用例覆盖。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { registerSessionsRoutes } from "../src/admin/sessions.js"
import type { AgentClient } from "../src/agent/clients.js"
import { agentResult } from "../src/agent/result.js"
import { AgentService } from "../src/agent/service.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { initTrajectory } from "../src/features/trajectory.js"

const AUTH = { authorization: "Bearer test-token-value" }
const GID = "7000000001" // 合成群号
const REMOTE_P1 = "remote-session-p1-must-not-leak"
const REMOTE_P3 = "remote-session-p3-must-not-leak"
const REMOTE_P9 = "remote-session-p9-must-not-leak"
const REMOTE_LIVE = "remote-session-live-must-not-leak"
/** 形态同 accessGrantFingerprint（sha256 十六进制），值全部合成。 */
const GRANT_FP = "a1".repeat(32)
const CONFIG_FP = "c3".repeat(32)
const RECORD_FP = "b2".repeat(32)
const AGENT = "audit_agent"

// prettier-ignore
const P = {
  piThenAcp: "h00910001", // Pi 起步、后来改绑 ACP：既有 Pi 映射，又有 ACP 槽与 ACP 回合
  purePi: "h00910002", // 纯 Pi，行为不得受 ACP 改动影响
  groupAcp: "h00910003", // 群成员，ACP 走群会话
  slotOwner: "h00910004", // 槽属于此人，但行内人员是别人 → 不得归并
  slotOther: "h00910099",
  legacyScope: "h00910005", // 槽的会话键是旧群键 → 不得归并
  badTopic: "h00910006", // 话题段不合规
  badAgent: "h00910007", // agent_id 不符合 ID 形态
  agentIdOnly: "h00910008", // trajectory 只带 agentId
  slotPrefixOnly: "h00910010", // trajectory 只带 acp: 槽位前缀
  crossSource: "h00910011", // ACP 回合的槽指向别人的会话
  crossTarget: "h00910012",
  piNewer: "h00910013", // Pi 映射比 ACP 回合新
  acpNewer: "h00910014", // ACP 回合比 Pi 映射新
  legacyAcp: "h00910015", // 只有升级前问答 + ACP 槽
  legacyPiAcp: "h00910016", // 升级前问答 + Pi 槽映射 + ACP 槽
  groupPeer: "h00910017", // 同群的另一个成员，没有 ACP
  acpOnly: "h00910018", // 只有 ACP 槽
  mapPrefix: "h00910009", // session_map 里出现带 acp: 前缀的键（防御）
  shortKey: "h00910019", // 槽的段数不足
  acpNoSlot: "h00910020", // 先 Pi（带槽位）、后 ACP（轨迹行没记槽位）
  acpThenPi: "h00910021", // 先 ACP、后 Pi
  untagged: "h00910022", // 轨迹行没有任何后端标记，却带着会话 id
}

type Row = Record<string, unknown>
const apps: FastifyInstance[] = []
const bases: string[] = []

/** 本地时间 → 秒 / 毫秒（库里存秒）。 */
function sec(text: string): number {
  return Math.round(Date.parse(text.replace(" ", "T")) / 1000)
}
function ms(text: string): number {
  return Date.parse(text.replace(" ", "T"))
}
function at(text: string): { ts: string; ts_epoch: number } {
  return { ts: text, ts_epoch: ms(text) }
}

const SESSION_MAP_DDL = `
  CREATE TABLE session_map (
    conv_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'chat',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    last_active_at REAL NOT NULL
  );
  CREATE TABLE idle (conv_key TEXT PRIMARY KEY, last_active_at REAL NOT NULL);
  CREATE TABLE approved_sessions (
    conv_key TEXT PRIMARY KEY, person TEXT NOT NULL, group_id TEXT NOT NULL DEFAULT '',
    role_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '',
    granted_at REAL NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL, last_active_at REAL NOT NULL
  );
`
const ACP_DDL = `
  CREATE TABLE acp_sessions (
    conv_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    person TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    grant_fingerprint TEXT NOT NULL,
    config_fingerprint TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    last_active_at REAL NOT NULL
  );
`

interface Fixture {
  base: string
  db: DatabaseSync
  records: string
}

/** 建一个合成环境：配置 + 会话库（已执行基础建表，acp_sessions 由调用方决定）。 */
function fixture(opts: { acpTable?: "full" | "missing" | "broken" } = { acpTable: "full" }): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-sessions-acp-"))
  bases.push(base)
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00910000",
  }, null, 2), "utf8")
  const records = path.join(base, "data", "smbot-dev", "records")
  mkdirSync(records, { recursive: true })
  const db = new DatabaseSync(path.join(base, "data", "smbot-dev", "smbot_sessions.db"))
  db.exec(SESSION_MAP_DDL)
  if (opts.acpTable === "full") db.exec(ACP_DDL)
  // 缺列的异常结构：读侧必须单独报告降级，不能拖垮 Pi 会话映射。
  if (opts.acpTable === "broken") db.exec("CREATE TABLE acp_sessions (conv_key TEXT PRIMARY KEY)")
  return { base, db, records }
}

function piMapping(f: Fixture, convKey: string, sessionId: string, lastActive: string): void {
  f.db.prepare("INSERT INTO session_map(conv_key, session_id, kind, created_at, updated_at, last_active_at) VALUES(?, ?, 'chat', ?, ?, ?)")
    .run(convKey, sessionId, sec(lastActive) - 3600, sec(lastActive), sec(lastActive))
}

function acpRow(f: Fixture, convKey: string, person: string, agentId: string, lastActive: string, remote = "remote-session-x"): void {
  f.db.prepare(`INSERT INTO acp_sessions(conv_key, session_id, person, agent_id, grant_fingerprint, config_fingerprint, created_at, updated_at, last_active_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(convKey, remote, person, agentId, GRANT_FP, CONFIG_FP, sec(lastActive) - 1800, sec(lastActive), sec(lastActive))
}

function line(file: string, row: Row): void {
  appendFileSync(file, JSON.stringify(row) + "\n", "utf8")
}

/** 写侧 trajectory 的回合行；默认是一条约有问答的回合。 */
function turn(f: Fixture, extra: Row): void {
  const { ts, ts_epoch } = at(String(extra.__at ?? "2026-12-01 10:00:00"))
  const { __at: _at, ...rest } = extra
  line(path.join(f.records, "trajectory.jsonl"), {
    ts,
    ts_epoch,
    kind: "turn",
    turnId: `turn-${String(rest.convKey)}-${ts_epoch}`,
    isPrivate: true,
    inbound: { text: `合成提问 ${String(rest.convKey)}`, quoted: "", msgId: `msg-${ts_epoch}` },
    outbound: { text: "合成回答", sent: true, fromKb: false, error: "", replies: [] },
    steps: [],
    outcome: "replied",
    durationMs: 10,
    ...rest,
  })
}

async function appAt(f: Fixture): Promise<FastifyInstance> {
  const loader = new ConfigLoader(f.base)
  loader.load()
  const app = Fastify()
  await registerSessionsRoutes(app, {
    baseDir: f.base,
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
    agentBackend: "pi",
  })
  apps.push(app)
  return app
}

async function list(app: FastifyInstance, query = "pageSize=100"): Promise<Row> {
  const res = await app.inject({ method: "GET", url: `/api/admin/sessions?${query}`, headers: AUTH })
  expect(res.statusCode).toBe(200)
  return res.json() as Row
}
async function detail(app: FastifyInstance, key: string): Promise<Row> {
  const res = await app.inject({ method: "GET", url: `/api/admin/sessions/detail?key=${encodeURIComponent(key)}`, headers: AUTH })
  expect(res.statusCode).toBe(200)
  return res.json() as Row
}
type Item = Row & { key: string; acpSlots: Row[]; sources: string[] }
function itemOf(body: Row, key: string): Item {
  const found = (body.items as Item[]).find((item) => item.key === key)
  expect(found, `列表里应有会话 ${key}`).toBeDefined()
  return found as Item
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true })
})

/** 完整的合成场景：Pi、ACP、历史、各种不合规的 ACP 槽行。 */
function fullFixture(): Fixture {
  const f = fixture()
  // —— Pi 起步、后来改绑 ACP ——
  piMapping(f, `pi:chat|dm_${P.piThenAcp}|public|main`, "pi-sess-p1", "2026-12-01 09:05:00")
  turn(f, {
    __at: "2026-12-01 09:00:00", convKey: `dm_${P.piThenAcp}`, chatKey: `dm_${P.piThenAcp}`, person: P.piThenAcp,
    sceneKey: `chat|dm_${P.piThenAcp}|public|main`, agentSlot: `pi:chat|dm_${P.piThenAcp}|public|main`,
    agentBackend: "pi", agentSessionId: "pi-sess-p1",
    steps: [
      { at: "2026-12-01 09:00:00", kind: "agent_start", sessionId: "pi-sess-p1" },
      { at: "2026-12-01 09:00:01", kind: "tool_start", tool: "read", args: "{}", sessionId: "pi-sess-p1" },
      { at: "2026-12-01 09:00:02", kind: "tool_end", tool: "read", result: "ok", sessionId: "pi-sess-p1" },
    ],
  })
  turn(f, {
    __at: "2026-12-01 11:30:00", convKey: `dm_${P.piThenAcp}`, chatKey: `dm_${P.piThenAcp}`, person: P.piThenAcp,
    // 写侧 noteAgentStart 的形态：槽位带 acp: 前缀，sceneKey 是整把会话键
    sceneKey: `chat|dm_${P.piThenAcp}|public|main`, agentSlot: `acp:chat|dm_${P.piThenAcp}|public|main`,
    agentBackend: "acp", agentId: AGENT,
    agentSessionId: REMOTE_P1,
    steps: [
      { at: "2026-12-01 11:30:00", kind: "agent_start", text: "chat", sessionId: REMOTE_P1 },
      { at: "2026-12-01 11:30:02", kind: "agent_end", sessionId: REMOTE_P1 },
    ],
  })
  acpRow(f, `chat|dm_${P.piThenAcp}|public|main`, P.piThenAcp, AGENT, "2026-12-01 11:00:00", REMOTE_P1)
  // 获准会话记录（带指纹）：读侧不需要它，指纹不得出站
  f.db.prepare(`INSERT INTO approved_sessions(conv_key, person, source, fingerprint, granted_at, created_at, updated_at, last_active_at)
    VALUES(?, ?, 'dm', ?, ?, ?, ?, ?)`)
    .run(`dm_${P.piThenAcp}`, P.piThenAcp, GRANT_FP, sec("2026-12-01 08:00:00"), sec("2026-12-01 08:00:00"), sec("2026-12-01 11:30:00"), sec("2026-12-01 11:30:00"))

  // —— 纯 Pi ——
  piMapping(f, `dm_${P.purePi}`, "pi-sess-p2", "2026-12-01 10:00:00")
  turn(f, { __at: "2026-12-01 10:00:00", convKey: `dm_${P.purePi}`, person: P.purePi, agentBackend: "pi", agentSessionId: "pi-sess-p2" })

  // —— 群成员的 ACP：只归到该成员的群会话 ——
  acpRow(f, `log|group_${GID}_${P.groupAcp}|internal|t2`, P.groupAcp, "doc_agent", "2026-12-01 10:30:00", REMOTE_P3)
  turn(f, {
    __at: "2026-12-01 10:30:00", convKey: `group_${GID}_${P.groupAcp}`, person: P.groupAcp, isPrivate: false, groupId: GID,
    agentBackend: "acp", agentId: "doc_agent", agentSessionId: REMOTE_P3,
    agentSlot: `acp:log|group_${GID}_${P.groupAcp}|internal|t2`, steps: [],
  })
  line(path.join(f.records, "chat.jsonl"), { ts: "2026-12-01 10:31:00", msgId: "m-peer", sender: P.groupPeer, content: "同群其他成员的提问", answered: true, chatKey: `group_${GID}_${P.groupPeer}` })

  // —— 不合规的 ACP 槽行：一律不归并 ——
  acpRow(f, `chat|dm_${P.slotOwner}|public|main`, P.slotOther, AGENT, "2026-12-01 10:40:00") // 人员与会话键不一致
  acpRow(f, `chat|g:${GID}|public|main`, P.legacyScope, AGENT, "2026-12-01 10:41:00") // 旧群键
  acpRow(f, `chat|dm_${P.badTopic}|public|bogus`, P.badTopic, AGENT, "2026-12-01 10:42:00") // 话题不合规
  acpRow(f, `chat|dm_${P.shortKey}`, P.shortKey, AGENT, "2026-12-01 10:43:00") // 段数不足
  // agent_id 不符合登记形态：槽位照常归属，但不展示该值
  acpRow(f, `chat|dm_${P.badAgent}|public|main`, P.badAgent, "NOT A VALID AGENT ID", "2026-12-01 10:44:00")
  // 只有 ACP 槽、没有其它记录的会话
  acpRow(f, `chat|dm_${P.acpOnly}|public|main`, P.acpOnly, AGENT, "2026-12-01 10:45:00")

  // —— trajectory 的 ACP 标记不完整时，判定从宽，远端会话 id 一律不出站 ——
  turn(f, { __at: "2026-12-01 10:10:00", convKey: `dm_${P.agentIdOnly}`, person: P.agentIdOnly, agentId: AGENT, agentSessionId: "remote-session-p8" })
  turn(f, { __at: "2026-12-01 10:11:00", convKey: `dm_${P.slotPrefixOnly}`, person: P.slotPrefixOnly, agentSlot: `acp:chat|dm_${P.slotPrefixOnly}|public|main`, agentSessionId: "remote-session-p10" })
  // 槽指向别人的会话：回合照常展示，但不把别人的槽带进来
  turn(f, { __at: "2026-12-01 10:12:00", convKey: `dm_${P.crossSource}`, person: P.crossSource, agentBackend: "acp", agentId: AGENT, agentSlot: `acp:chat|dm_${P.crossTarget}|public|main` })
  // 轨迹行没有后端标记却带会话 id：无法证明不是远端标识 → 不输出会话 id，也不标注后端
  turn(f, {
    __at: "2026-12-01 10:20:00", convKey: `dm_${P.untagged}`, person: P.untagged,
    sceneKey: `chat|dm_${P.untagged}|public|main`, agentSessionId: "remote-session-untagged",
    steps: [{ at: "2026-12-01 10:20:00", kind: "agent_start", text: "chat", sessionId: "remote-session-untagged" }],
  })

  // —— 新旧关系：谁更新谁决定「当前槽位」，旧的一方不被改标 ——
  piMapping(f, `pi:chat|dm_${P.piNewer}|public|main`, "pi-sess-p13", "2026-12-01 10:00:00")
  turn(f, { __at: "2026-12-01 09:00:00", convKey: `dm_${P.piNewer}`, person: P.piNewer, agentBackend: "acp", agentId: AGENT, agentSessionId: "remote-session-p13" })
  piMapping(f, `pi:chat|dm_${P.acpNewer}|public|main`, "pi-sess-p14", "2026-12-01 10:00:00")
  turn(f, { __at: "2026-12-01 11:00:00", convKey: `dm_${P.acpNewer}`, person: P.acpNewer, agentBackend: "acp", agentId: AGENT, agentSessionId: "remote-session-p14" })
  // 先 Pi（带槽位）、后 ACP（轨迹行没记槽位）：当前槽位不得残留 Pi 的槽位
  turn(f, { __at: "2026-12-01 09:00:00", convKey: `dm_${P.acpNoSlot}`, person: P.acpNoSlot, agentBackend: "pi", agentSessionId: "pi-sess-p20", agentSlot: `pi:chat|dm_${P.acpNoSlot}|public|main` })
  turn(f, { __at: "2026-12-01 11:00:00", convKey: `dm_${P.acpNoSlot}`, person: P.acpNoSlot, agentBackend: "acp", agentId: AGENT, agentSessionId: "remote-session-p20" })
  // 先 ACP、后 Pi：当前槽位回到 Pi
  turn(f, { __at: "2026-12-01 09:00:00", convKey: `dm_${P.acpThenPi}`, person: P.acpThenPi, agentBackend: "acp", agentId: AGENT, agentSlot: `acp:chat|dm_${P.acpThenPi}|public|main`, agentSessionId: "remote-session-p21" })
  turn(f, { __at: "2026-12-01 11:00:00", convKey: `dm_${P.acpThenPi}`, person: P.acpThenPi, agentBackend: "pi", agentSessionId: "pi-sess-p21", agentSlot: `pi:chat|dm_${P.acpThenPi}|public|main` })

  // —— 升级前的问答 + ACP：还原的历史回合不得继承 ACP ——
  for (const person of [P.legacyAcp, P.legacyPiAcp]) {
    line(path.join(f.records, "chat.jsonl"), { ts: "2026-12-01 09:00:00", msgId: `m-${person}`, sender: person, content: `升级前的提问 ${person}`, answered: true, chatKey: `dm_${person}`, grant: { fingerprint: RECORD_FP, epoch: sec("2026-12-01 08:00:00") } })
    line(path.join(f.records, "questions.jsonl"), { ts: "2026-12-01 09:00:02", sender: person, question: `升级前的提问 ${person}`, answer: `升级前的回答 ${person}`, from_kb: false, chatKey: `dm_${person}`, grant: { fingerprint: RECORD_FP, epoch: sec("2026-12-01 08:00:00") } })
    acpRow(f, `chat|dm_${person}|public|main`, person, AGENT, "2026-12-01 11:00:00")
  }
  piMapping(f, `pi:chat|dm_${P.legacyPiAcp}|public|main`, "pi-sess-p16", "2026-12-01 10:00:00")

  // —— 防御：session_map 里出现带 acp: 前缀的键，不得当作 Pi 会话映射 ——
  f.db.prepare("INSERT INTO session_map(conv_key, session_id, kind, created_at, updated_at, last_active_at) VALUES(?, ?, 'acp', ?, ?, ?)")
    .run(`acp:chat|dm_${P.mapPrefix}|public|main`, REMOTE_P9, sec("2026-12-01 10:00:00"), sec("2026-12-01 10:00:00"), sec("2026-12-01 10:00:00"))

  f.db.close()
  return f
}

describe("admin sessions api：ACP 读路径（合成数据）", () => {
  it("ACP 槽与 ACP 回合可见，但不冒充 Pi 会话映射，也不输出远端会话 id", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    const p1 = itemOf(body, `dm_${P.piThenAcp}`)
    // 当前槽位是 ACP：后端 / Agent / 逻辑槽（裸槽）都来自 ACP
    expect(p1).toMatchObject({ agentBackend: "acp", agentId: AGENT, agentSlot: `chat|dm_${P.piThenAcp}|public|main`, legacy: false })
    expect(p1.acpSlots).toHaveLength(1)
    expect(p1.acpSlots[0]).toMatchObject({
      slot: `chat|dm_${P.piThenAcp}|public|main`,
      sceneKey: "chat",
      tier: "public",
      topic: "main",
      agentId: AGENT,
      lastActiveAt: ms("2026-12-01 11:00:00"),
    })
    expect(p1.acpSlots[0]).not.toHaveProperty("sessionId")
    expect(p1.sources).toEqual(["trajectory", "session_map", "acp_sessions"])
    // Pi 会话映射仍是 Pi 的：hasSession / sessionId 只表示 Pi，ACP 不提供可展示的会话标识
    expect(p1).toMatchObject({ hasSession: true, sessionId: "pi-sess-p1", agentSessionId: "" })

    const raw = await detail(app, `dm_${P.piThenAcp}`)
    expect(raw).toMatchObject({ sessionId: "pi-sess-p1", hasSession: true, agentBackend: "acp", agentId: AGENT })
    expect(raw.acpSlots).toEqual(p1.acpSlots)
    expect(raw.session).toMatchObject({ agentBackend: "acp", agentId: AGENT, acpSlots: p1.acpSlots })
    const turns = raw.turns as Row[]
    expect(turns).toHaveLength(2)
    // Pi 回合原样展示 Pi 会话 id
    expect(turns[0]).toMatchObject({ agentBackend: "pi", agentSessionId: "pi-sess-p1", agentId: "", agentSlot: `pi:chat|dm_${P.piThenAcp}|public|main` })
    expect((turns[0]!.steps as Row[]).map((step) => step.sessionId)).toEqual(["pi-sess-p1", "pi-sess-p1", "pi-sess-p1"])
    // ACP 回合：后端、Agent、裸逻辑槽可见；远端会话 id（回合级与步骤级）一律为空
    expect(turns[1]).toMatchObject({
      agentBackend: "acp", agentId: AGENT, agentSlot: `chat|dm_${P.piThenAcp}|public|main`, agentSessionId: "",
    })
    expect((turns[1]!.steps as Row[]).map((step) => step.sessionId)).toEqual(["", ""])
    expect(turns[1]!.traceSource).toBe("trajectory")
    // 顶层字段与列表同口径
    expect(raw).toMatchObject({ agentBackend: p1.agentBackend, agentId: p1.agentId, acpSlots: p1.acpSlots })
  })

  it("列表与详情的整份响应都不含远端会话 id、授权指纹与配置指纹", async () => {
    const app = await appAt(fullFixture())
    const listBody = await list(app)
    const keys = (listBody.items as Item[]).map((item) => item.key)
    const dump = JSON.stringify([
      listBody,
      ...(await Promise.all(keys.map((key) => detail(app, key)))),
      await detail(app, `chat|dm_${P.piThenAcp}|public|main`),
    ])
    for (const leak of [
      REMOTE_P1, REMOTE_P3, REMOTE_P9, "remote-session-x", "remote-session-p8", "remote-session-p10",
      "remote-session-p13", "remote-session-p14", "remote-session-p20", "remote-session-p21", "remote-session-untagged",
      GRANT_FP, CONFIG_FP, RECORD_FP, "NOT A VALID AGENT ID",
    ]) {
      expect(dump, `不得出现 ${leak}`).not.toContain(leak)
    }
    // chat/questions 行上的授权指纹没有出站，但问答本身照常可读
    const legacy = await detail(app, `dm_${P.legacyAcp}`)
    expect(JSON.stringify(legacy.messages)).toContain(`升级前的提问 ${P.legacyAcp}`)
    expect(JSON.stringify(legacy.messages)).not.toContain("fingerprint")
    expect(JSON.stringify(legacy.messages)).not.toContain("grant")
  })

  it("ACP 槽按获准来源隔离：人员不一致、旧群键、话题不合规、段数不足的行不归并到任何会话", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    const keys = (body.items as Item[]).map((item) => item.key)
    for (const person of [P.slotOwner, P.slotOther, P.legacyScope, P.badTopic, P.shortKey]) {
      expect(keys, `${person} 不应因不合规的 ACP 行产生会话`).not.toContain(`dm_${person}`)
    }
    expect(keys).not.toContain(`group_${GID}`)
    expect((body.diagnostics as Row).skipped).toMatchObject({ acpSlotRows: 4, sessionMapRows: 0 })
    expect(body).toMatchObject({ degraded: false, degradedSources: [] })
    // agent_id 不符合登记形态：槽位照常归属，但不展示该值
    const badAgent = itemOf(body, `dm_${P.badAgent}`)
    expect(badAgent).toMatchObject({ agentBackend: "acp", agentId: "" })
    expect(badAgent.acpSlots).toEqual([expect.objectContaining({ slot: `chat|dm_${P.badAgent}|public|main`, agentId: "" })])
  })

  it("群成员的 ACP 槽只出现在该成员的群会话上，不串到同群其他人或私聊", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    const member = itemOf(body, `group_${GID}_${P.groupAcp}`)
    expect(member).toMatchObject({ kind: "group", groupId: GID, person: P.groupAcp, agentBackend: "acp", agentId: "doc_agent" })
    expect(member.acpSlots).toEqual([expect.objectContaining({ slot: `log|group_${GID}_${P.groupAcp}|internal|t2`, tier: "internal", topic: "t2", agentId: "doc_agent" })])
    const peer = itemOf(body, `group_${GID}_${P.groupPeer}`)
    expect(peer.acpSlots).toEqual([])
    expect(peer.agentBackend).toBe("pi")
    const peerDetail = await detail(app, `group_${GID}_${P.groupPeer}`)
    expect(JSON.stringify(peerDetail)).not.toContain(P.groupAcp)
    expect(JSON.stringify(peerDetail)).not.toContain("doc_agent")
    // 同一个人的私聊不是这个获准来源：不带上群里的 ACP 槽
    const privateKeys = (body.items as Item[]).filter((item) => item.person === P.groupAcp && item.kind === "dm")
    expect(privateKeys).toEqual([])
    const raw = await detail(app, `group_${GID}_${P.groupAcp}`)
    const turns = raw.turns as Row[]
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ agentBackend: "acp", agentId: "doc_agent", agentSlot: `log|group_${GID}_${P.groupAcp}|internal|t2`, agentSessionId: "" })
  })

  it("trajectory 的 ACP 标记不完整时判定从宽：远端会话 id 同样不出站", async () => {
    const app = await appAt(fullFixture())
    const onlyAgent = await detail(app, `dm_${P.agentIdOnly}`)
    expect((onlyAgent.turns as Row[])[0]).toMatchObject({ agentBackend: "acp", agentId: AGENT, agentSessionId: "" })
    const onlySlot = await detail(app, `dm_${P.slotPrefixOnly}`)
    expect((onlySlot.turns as Row[])[0]).toMatchObject({ agentBackend: "acp", agentSlot: `chat|dm_${P.slotPrefixOnly}|public|main`, agentSessionId: "" })
    // 槽指向别人的会话：回合保留，别人的槽不带到本会话
    const cross = await detail(app, `dm_${P.crossSource}`)
    expect((cross.turns as Row[])[0]).toMatchObject({ agentBackend: "acp", agentId: AGENT, agentSlot: "" })
    expect(JSON.stringify(cross)).not.toContain(P.crossTarget)
  })

  it("没有后端标记的回合：不输出会话 id，也不标注后端", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    // 不拿进程默认后端（pi）冒充：会话与回合的后端都留空
    expect(itemOf(body, `dm_${P.untagged}`)).toMatchObject({ agentBackend: "", agentId: "", agentSessionId: "", acpSlots: [] })
    const raw = await detail(app, `dm_${P.untagged}`)
    expect(raw.turns).toEqual([expect.objectContaining({ agentBackend: "", agentId: "", agentSessionId: "" })])
    expect((raw.turns as Row[])[0]!.steps).toEqual([expect.objectContaining({ sessionId: "" })])
    expect(JSON.stringify([body, raw])).not.toContain("remote-session-untagged")
  })

  it("新旧关系：更新的来源决定当前槽位，更早的一方不被改标", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    // Pi 映射更新：后端仍是 Pi，不因更早的 ACP 回合被改标
    expect(itemOf(body, `dm_${P.piNewer}`)).toMatchObject({
      agentBackend: "pi", agentId: "", agentSlot: `pi:chat|dm_${P.piNewer}|public|main`, hasSession: true, agentSessionId: "pi-sess-p13",
    })
    expect(itemOf(body, `dm_${P.piNewer}`).acpSlots).toEqual([])
    // ACP 回合更新：当前后端是 ACP；旧 Pi 映射仍如实显示为 Pi 映射，不冒充 ACP 的会话标识
    expect(itemOf(body, `dm_${P.acpNewer}`)).toMatchObject({
      agentBackend: "acp", agentId: AGENT, agentSlot: "", hasSession: true, sessionId: "pi-sess-p14", agentSessionId: "",
    })
    // 该会话里更早的 ACP 回合仍在轨迹里，按回合如实标注
    const piNewer = await detail(app, `dm_${P.piNewer}`)
    expect((piNewer.turns as Row[])[0]).toMatchObject({ agentBackend: "acp", agentId: AGENT })
  })

  it("当前槽位整组一致：不出现「后端 acp + Pi 槽位」或反向的错配", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    // 后来的 ACP 回合没有记槽位：槽位留空，不残留更早的 Pi 槽位
    expect(itemOf(body, `dm_${P.acpNoSlot}`)).toMatchObject({ agentBackend: "acp", agentId: AGENT, agentSlot: "", agentSessionId: "" })
    // 后来的 Pi 回合接管：后端、槽位回到 Pi，Agent 清空
    expect(itemOf(body, `dm_${P.acpThenPi}`)).toMatchObject({ agentBackend: "pi", agentId: "", agentSlot: `pi:chat|dm_${P.acpThenPi}|public|main`, agentSessionId: "pi-sess-p21" })
    const turns = (await detail(app, `dm_${P.acpThenPi}`)).turns as Row[]
    expect(turns.map((t) => [t.agentBackend, t.agentId, t.agentSlot])).toEqual([
      ["acp", AGENT, `chat|dm_${P.acpThenPi}|public|main`],
      ["pi", "", `pi:chat|dm_${P.acpThenPi}|public|main`],
    ])
    expect(turns[0]!.agentSessionId).toBe("")
  })

  it("升级前还原的历史回合不继承 ACP 的后端、槽位与 Agent", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    // 只有 ACP 槽的会话：当前槽位是 ACP
    expect(itemOf(body, `dm_${P.legacyAcp}`)).toMatchObject({ agentBackend: "acp", agentId: AGENT, hasSession: false, sessionId: "" })
    const raw = await detail(app, `dm_${P.legacyAcp}`)
    const turns = raw.turns as Row[]
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ traceSource: "legacy", agentBackend: "pi", agentId: "", agentSlot: "", agentSessionId: "" })
    expect(raw.trace).toMatchObject({ available: false, coverage: "replies" })
    // 既有 Pi 槽映射又有 ACP 槽：历史回合只带 Pi 映射自带的槽位信息
    const mixed = await detail(app, `dm_${P.legacyPiAcp}`)
    expect((mixed.turns as Row[])[0]).toMatchObject({
      traceSource: "legacy", agentBackend: "pi", agentId: "", agentSlot: `pi:chat|dm_${P.legacyPiAcp}|public|main`,
    })
    expect(mixed).toMatchObject({ agentBackend: "acp", agentId: AGENT, hasSession: true, sessionId: "pi-sess-p16" })
    // 纯 Pi 会话的行为不受影响
    expect(itemOf(body, `dm_${P.purePi}`)).toMatchObject({ agentBackend: "pi", agentId: "", agentSessionId: "pi-sess-p2", acpSlots: [] })
    expect(itemOf(body, `dm_${P.purePi}`).sources).toEqual(["trajectory", "session_map"])
  })

  it("只有 ACP 槽的会话如实说明来源，不套用「Pi 会话映射」的说法", async () => {
    const app = await appAt(fullFixture())
    const only = itemOf(await list(app), `dm_${P.acpOnly}`)
    expect(only).toMatchObject({
      source: "acp_sessions", sources: ["acp_sessions"], agentBackend: "acp", agentId: AGENT, hasSession: false, sessionId: "", legacy: false,
    })
    expect(only.trace).toEqual({
      available: false, reason: "该会话已有 ACP 会话槽，但还没有写入执行过程记录", coverage: "none", steps: 0, notes: [],
    })
    // 裸槽与带 acp: 前缀的槽都归一到同一会话
    for (const key of [`chat|dm_${P.acpOnly}|public|main`, `acp:chat|dm_${P.acpOnly}|public|main`]) {
      expect((await detail(app, key)).key).toBe(`dm_${P.acpOnly}`)
    }
  })

  it("session_map 里带 acp: 前缀的键不当作 Pi 会话映射", async () => {
    const app = await appAt(fullFixture())
    const row = itemOf(await list(app), `dm_${P.mapPrefix}`)
    expect(row).toMatchObject({ hasSession: false, sessionId: "", agentSessionId: "", agentBackend: "acp" })
    expect(row.acpSlots).toEqual([expect.objectContaining({ slot: `chat|dm_${P.mapPrefix}|public|main`, agentId: "" })])
    expect(JSON.stringify(await detail(app, `dm_${P.mapPrefix}`))).not.toContain(REMOTE_P9)
  })

  it("纯 Pi 会话与升级前会话不受影响；接口说明写明 ACP 口径", async () => {
    const app = await appAt(fullFixture())
    const body = await list(app)
    expect(itemOf(body, `dm_${P.purePi}`).acpSlots).toEqual([])
    const raw = await detail(app, `dm_${P.purePi}`)
    expect((raw.turns as Row[])[0]).toMatchObject({ agentBackend: "pi", agentSessionId: "pi-sess-p2", agentId: "" })
    expect(String(body.note)).toContain("ACP 会话按获准来源")
    const limitations = (raw.limitations as string[]).join("\n")
    expect(limitations).toContain("ACP 会话槽只展示逻辑槽与 Agent 标识")
    expect(limitations).toContain("升级前的历史数据没有执行过程记录")
  })

  it("旧会话库没有 acp_sessions 表：列表照常，不降级", async () => {
    const f = fixture({ acpTable: "missing" })
    piMapping(f, `dm_${P.purePi}`, "pi-sess-p2", "2026-12-01 10:00:00")
    f.db.close()
    const app = await appAt(f)
    const body = await list(app)
    expect(body).toMatchObject({ degraded: false, degradedSources: [], total: 1 })
    expect(itemOf(body, `dm_${P.purePi}`)).toMatchObject({ hasSession: true, sessionId: "pi-sess-p2", agentBackend: "pi", acpSlots: [] })
    expect((body.diagnostics as Row).skipped).toMatchObject({ acpSlotRows: 0 })
    expect((body.diagnostics as Row).db).toMatchObject({ error: "" })
  })

  it("acp_sessions 表结构异常：单独报告降级，Pi 会话映射照常返回", async () => {
    const f = fixture({ acpTable: "broken" })
    piMapping(f, `dm_${P.purePi}`, "pi-sess-p2", "2026-12-01 10:00:00")
    f.db.close()
    const app = await appAt(f)
    const body = await list(app)
    expect(body).toMatchObject({ degraded: true, degradedSources: ["acp_sessions"], total: 1 })
    expect(((body.diagnostics as Row).db as Row).error).not.toBe("")
    expect(itemOf(body, `dm_${P.purePi}`)).toMatchObject({ hasSession: true, sessionId: "pi-sess-p2" })
    const raw = await detail(app, `dm_${P.purePi}`)
    expect(raw).toMatchObject({ degraded: true, degradedSources: ["acp_sessions"], sessionId: "pi-sess-p2" })
  })

  it("真实写侧落盘的 ACP 回合经管理面读取：远端会话 id 不出站（与写侧是否标注后端无关）", async () => {
    const f = fixture()
    f.db.close()
    const person = "h00910023"
    // 用真实的轨迹记录器与 AgentService 落盘；agent 替身按 ACP 路由的结果形态返回
    // （meta.backend=acp、meta.agentId、以及远端 sessionId）。
    const recorder = initTrajectory({ recordsDir: f.records, baseDir: f.base, dataMode: "isolated" })
    try {
      const answer = () => agentResult({ text: "ACP 的合成回答", ok: true, accepted: true, sessionId: REMOTE_LIVE, meta: { backend: "acp", agentId: AGENT } })
      const agent: AgentClient = {
        backend: "pi",
        ask: async () => answer(),
        askOnce: async () => answer(),
        hasSession: () => false,
        sessionAge: () => Number.POSITIVE_INFINITY,
        dropSession: () => {},
        health: () => true,
        close: () => {},
      }
      const service = new AgentService(agent)
      await recorder.withTurn(
        { convKey: `dm_${person}`, person, role: "team", isPrivate: true, inbound: { text: "合成的 ACP 提问", msgId: "m-live" } },
        async () => {
          const result = await service.askResult("合成的 ACP 提问", `chat|dm_${person}|public|main`, { kind: "chat" })
          recorder.noteReply(result.text, { sent: true })
        },
      )
    } finally {
      recorder.close()
    }
    const app = await appAt(f)
    const body = await list(app)
    const raw = await detail(app, `dm_${person}`)
    // 回合确实由真实写侧落盘并被读回
    expect(raw.turns).toHaveLength(1)
    expect((raw.turns as Row[])[0]!.outbound).toMatchObject({ text: "ACP 的合成回答", sent: true })
    // 读侧不输出该回合的会话标识：回合级与步骤级都为空，整份响应里没有远端会话 id
    expect((raw.turns as Row[])[0]).toMatchObject({ agentSessionId: "" })
    expect(((raw.turns as Row[])[0]!.steps as Row[]).every((step) => step.sessionId === "")).toBe(true)
    expect(JSON.stringify([body, raw])).not.toContain(REMOTE_LIVE)
  })
})

/* ───────────────── 角色口径：现行策略优先，记录回退（全部合成数据） ───────────────── */

const RP = {
  custom: "h00920001", // 现行自定义角色 devops
  adminP: "h00920002", // 现行策略管理员
  guestP: "h00920003", // 现行策略游客（显式 guest）
  revoked: "h00920004", // 曾是 devops（获准记录在案），已从 people 撤销
  removedRole: "h00920005", // 获准记录的角色 ghost 已从策略删除
  blocked: "h00920006", // 黑名单成员，获准记录曾是 admin
  oldAdmin: "h00920007", // 只在旧 admins 名单（不在策略 people）
  oldTeam: "h00920008", // 只在旧 team_members 名单（未配置策略时按团队成员显示）
  turnOnly: "h00920009", // 无获准记录、无现行授权，仅轨迹行落盘 role=team
  mismatch: "h00920010", // 获准记录行内人员与会话键不一致（防御：不归并）
  mismatchOther: "h00920099",
}

/** 角色名里夹带路径与密钥形态：展示名必须先脱敏再出站。 */
const DIRTY_ROLE_NAME = "运维 D:\\internal\\plan sk-abcdefgh12345678"

function roleOf(name: string, push = { scope: "reply_only", recipients: [] as string[], immediate: false }) {
  return { name, push, capabilities: { agent: false, behaviorPrompt: "" } }
}

/** 写入现行权限策略（access_policy）+ 旧名单（策略配置后旧名单不参与显示）。 */
function writePolicyConfig(f: Fixture, people: Record<string, string>, extra: Record<string, unknown> = {}): void {
  writeFileSync(path.join(f.base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00910000",
    admins: [RP.oldAdmin], // 旧名单仍在：策略已配置，不得据此显示管理员
    team_members: [RP.oldTeam],
    access_policy: {
      version: 1,
      people,
      blocked: [RP.blocked],
      roles: {
        guest: roleOf("游客"),
        admin: roleOf("管理员"),
        devops: roleOf(DIRTY_ROLE_NAME),
      },
      adminBindings: {},
    },
    ...extra,
  }, null, 2), "utf8")
}

/** 获准会话记录（approved_sessions）：只有 conv_key/person/role_id 参与角色回退，指纹不查询。 */
function approvedRow(f: Fixture, person: string, roleId: string, rowPerson = person): void {
  f.db.prepare(`INSERT INTO approved_sessions(conv_key, person, role_id, source, fingerprint, granted_at, created_at, updated_at, last_active_at)
    VALUES(?, ?, ?, 'dm', ?, 0, 0, 0, 0)`)
    .run(`dm_${person}`, rowPerson, roleId, "fingerprint-must-not-leave")
}

describe("admin sessions api：角色口径（现行策略优先，记录回退）", () => {
  it("现行策略的角色如实展示：自定义角色归入 team 档，角色名脱敏出站", async () => {
    const f = fixture()
    writePolicyConfig(f, { [RP.custom]: "devops", [RP.adminP]: "admin", [RP.guestP]: "guest" })
    for (const person of [RP.custom, RP.adminP, RP.guestP]) {
      turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${person}`, chatKey: `dm_${person}`, person })
    }
    f.db.close()
    const app = await appAt(f)
    const body = await list(app)

    const custom = itemOf(body, `dm_${RP.custom}`)
    expect(custom).toMatchObject({ role: "team", roleId: "devops", roleSource: "policy", roleNote: "" })
    // 角色名里的 Windows 路径与密钥形态都打码，不出现原文
    expect(custom.roleLabel).toContain("（内部路径已隐藏）")
    expect(custom.roleLabel).toContain("（敏感内容已打码）")
    expect(custom.roleLabel).not.toContain("D:\\internal")
    expect(custom.roleLabel).not.toContain("sk-abcdefgh12345678")

    expect(itemOf(body, `dm_${RP.adminP}`)).toMatchObject({ role: "admin", roleId: "admin", roleLabel: "管理员", roleSource: "policy" })
    expect(itemOf(body, `dm_${RP.guestP}`)).toMatchObject({ role: "guest", roleId: "guest", roleLabel: "游客", roleSource: "policy" })

    // 详情与列表同口径；回合角色按现行策略的三档归并
    const raw = await detail(app, `dm_${RP.custom}`)
    expect(raw.session).toMatchObject({ role: "team", roleId: "devops", roleSource: "policy" })
    expect((raw.turns as Row[])[0]).toMatchObject({ role: "team" })
  })

  it("无现行授权时按获准记录还原：已撤权 / 角色已删除 / 黑名单分别标注，指纹不出站", async () => {
    const f = fixture()
    writePolicyConfig(f, { [RP.adminP]: "admin" })
    approvedRow(f, RP.revoked, "devops")
    approvedRow(f, RP.removedRole, "ghost")
    approvedRow(f, RP.blocked, "admin")
    // 人员与会话键不一致的获准行：不归并到该会话
    approvedRow(f, RP.mismatch, "devops", RP.mismatchOther)
    for (const person of [RP.revoked, RP.removedRole, RP.blocked, RP.mismatch]) {
      turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${person}`, chatKey: `dm_${person}`, person })
    }
    f.db.close()
    const app = await appAt(f)
    const body = await list(app)
    const dump = JSON.stringify(body)

    const revoked = itemOf(body, `dm_${RP.revoked}`)
    expect(revoked).toMatchObject({ role: "guest", roleId: "", roleSource: "recorded" })
    expect(revoked.roleLabel).toContain("（内部路径已隐藏）") // 记录角色名同样脱敏
    expect(revoked.roleNote).toContain("已撤权")
    expect(revoked.roleNote).toContain("获准记录")

    const removed = itemOf(body, `dm_${RP.removedRole}`)
    expect(removed).toMatchObject({ role: "guest", roleSource: "recorded" })
    expect(removed.roleLabel).toBe("未知角色")
    expect(removed.roleNote).toContain("ghost")
    expect(removed.roleNote).toContain("已不在当前策略")

    const blocked = itemOf(body, `dm_${RP.blocked}`)
    expect(blocked).toMatchObject({ role: "guest", roleSource: "recorded" })
    expect(blocked.roleNote).toContain("黑名单")

    // 获准记录行不归并：会话键的人没有获准记录 → 按游客显示，不带别人的角色
    expect(itemOf(body, `dm_${RP.mismatch}`)).toMatchObject({ role: "guest", roleId: "", roleLabel: "游客", roleSource: "policy", roleNote: "" })
    // 授权指纹绝不出站
    expect(dump).not.toContain("fingerprint-must-not-leave")
  })

  it("策略已配置后旧名单不再参与显示：旧 admins 里的人按游客，不借旧名单授予权限", async () => {
    const f = fixture()
    writePolicyConfig(f, { [RP.adminP]: "admin" })
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.adminP}`, chatKey: `dm_${RP.adminP}`, person: RP.adminP })
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.oldAdmin}`, chatKey: `dm_${RP.oldAdmin}`, person: RP.oldAdmin })
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.turnOnly}`, chatKey: `dm_${RP.turnOnly}`, person: RP.turnOnly, role: "team" })
    f.db.close()
    const app = await appAt(f)
    const body = await list(app)

    // 旧 admins 名单成员：没有现行授权 → 游客；旧名单不构成任何显示依据
    expect(itemOf(body, `dm_${RP.oldAdmin}`)).toMatchObject({ role: "guest", roleId: "", roleLabel: "游客", roleSource: "policy", roleNote: "" })
    // 只有轨迹行落盘 role=team、没有获准记录：会话角色按当前事实显示游客
    expect(itemOf(body, `dm_${RP.turnOnly}`)).toMatchObject({ role: "guest", roleSource: "policy" })

    // 旧 role 筛选仍按三档工作：team 只命中现行授权的成员（本夹具里没有），admin 命中策略管理员
    const admins = await list(app, "role=admin&pageSize=100")
    expect((admins.items as Item[]).map((item) => item.key)).toEqual([`dm_${RP.adminP}`])
    const teams = await list(app, "role=team&pageSize=100")
    expect((teams.items as Item[]).map((item) => item.key)).toEqual([])
  })

  it("未配置权限策略：沿用旧名单口径显示存量会话（迁移期兼容）", async () => {
    const f = fixture()
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.oldAdmin}`, chatKey: `dm_${RP.oldAdmin}`, person: RP.oldAdmin })
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.oldTeam}`, chatKey: `dm_${RP.oldTeam}`, person: RP.oldTeam })
    f.db.close()
    // fixture() 的默认 config 没有旧名单键：补一份带旧名单、无 access_policy 的配置
    writeFileSync(path.join(f.base, "eabot_config", "config.json"), JSON.stringify({
      bot_display_name: "服务经理Bot",
      admin_acct: "h00910000",
      admins: [RP.oldAdmin],
      team_members: [RP.oldTeam],
    }, null, 2), "utf8")
    const app = await appAt(f)
    const body = await list(app)
    expect(itemOf(body, `dm_${RP.oldAdmin}`)).toMatchObject({ role: "admin", roleId: "", roleLabel: "管理员", roleSource: "legacy" })
    expect(itemOf(body, `dm_${RP.oldTeam}`)).toMatchObject({ role: "team", roleId: "", roleLabel: "团队成员", roleSource: "legacy" })
    expect(String(body.note)).toContain("角色按现行权限策略显示")
  })

  it("策略键已写入但无效：如实说明无法核实，不借旧名单显示角色", async () => {
    const f = fixture()
    writeFileSync(path.join(f.base, "eabot_config", "config.json"), JSON.stringify({
      bot_display_name: "服务经理Bot",
      admin_acct: "h00910000",
      admins: [RP.oldAdmin],
      access_policy: { version: 1 }, // 结构无效
    }, null, 2), "utf8")
    approvedRow(f, RP.revoked, "devops")
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.revoked}`, chatKey: `dm_${RP.revoked}`, person: RP.revoked })
    turn(f, { __at: "2026-12-02 10:00:00", convKey: `dm_${RP.oldAdmin}`, chatKey: `dm_${RP.oldAdmin}`, person: RP.oldAdmin })
    f.db.close()
    const app = await appAt(f)
    const body = await list(app)
    // 有获准记录：按记录显示角色 ID，并说明策略无效
    expect(itemOf(body, `dm_${RP.revoked}`)).toMatchObject({ role: "guest", roleId: "", roleLabel: "角色 devops", roleSource: "recorded" })
    expect(itemOf(body, `dm_${RP.revoked}`).roleNote).toContain("权限策略无效")
    // 无记录且在旧 admins 名单：同样不显示管理员，只如实说明无法核实
    expect(itemOf(body, `dm_${RP.oldAdmin}`)).toMatchObject({ role: "guest", roleLabel: "游客", roleSource: "none" })
    expect(itemOf(body, `dm_${RP.oldAdmin}`).roleNote).toContain("权限策略无效")
  })
})
