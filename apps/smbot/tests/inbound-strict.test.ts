/**
 * 入站治理专用测试（严格轨 e2e）：走真实装配（assembleBot 默认严格，无 legacyTestMode），
 * FakeAgent + OutboxTransport，绝不连真网关、不写仓库数据（全部隔离在临时目录）。
 * 验收限制：群消息的 @ 证据在本仓库当前协议下不可证明，verified 证据全部为测试合成
 * 的内部事件（synthetic），不代表真机协议已具备 @ 元数据。
 */
import { describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ConfigLoader } from "../src/config/loader.js"
import { OutboxTransport } from "../src/chat/sender.js"
import { FakeAgent } from "../src/agent/index.js"
import { assembleBot, type Bot } from "../src/bot/assemble.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import { emptyAccessPolicy, newAccessRole, validateAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"
import { SessionSqlite } from "../src/session/sqlite.js"
import { logMsg, recordPaths } from "../src/features/records.js"
import { recordsDir } from "../src/paths.js"
import type { ParsedInbound } from "../src/chat/messaging.js"
import { REPO_ROOT } from "./helpers.js"

const ADMIN = "h00914276"
const QA = "a00100003"
const PUSHER = "b00100005"
const TARGET = "z00100002"
const UNKNOWN = "c00100006"
const BLOCKED = "d00100007"
const GUEST = "x00000009"
const GID = "1022664912033419453"

function buildPolicy(people: Record<string, string>, opts: { blocked?: string[]; generation?: string; qaUnbound?: boolean } = {}): AccessPolicy {
  const base = emptyAccessPolicy()
  const admin = base.roles.admin!
  admin.capabilities = { agent: true, behaviorPrompt: "" }
  admin.agentId = "admin-local-agent"
  const qa = newAccessRole("问答")
  qa.capabilities = { agent: true, behaviorPrompt: "" }
  if (!opts.qaUnbound) qa.agentId = "qa-local-agent"
  const pusher = newAccessRole("推送员")
  pusher.push = { scope: "selected", recipients: Object.hasOwn(people, TARGET) ? [TARGET] : [], immediate: true }
  pusher.capabilities = { agent: false, behaviorPrompt: "" }
  const { policy, errors } = validateAccessPolicy({
    version: 1,
    people,
    blocked: opts.blocked ?? [],
    roles: { guest: base.roles.guest!, admin, qa, pusher },
    adminBindings: {},
    ...(opts.generation ? { generation: opts.generation } : {}),
  })
  if (!policy) throw new Error(`测试策略无效: ${errors.join("；")}`)
  return policy
}

const DEFAULT_PEOPLE: Record<string, string> = { [ADMIN]: "admin", [QA]: "qa", [PUSHER]: "pusher", [TARGET]: "qa" }

function makeStrictBot(o: {
  config?: Record<string, unknown>
  /** undefined=默认策略；null=不配置 access_policy（未启用） */
  policy?: AccessPolicy | null
  reply?: (p: string) => string | Promise<string>
  /** 分片间隔（ms，默认 0）；测试逐片守卫时给正值 */
  chunkGapMs?: number
  /** 复用既有运行目录（重启/上下文隔离测试） */
  baseDir?: string
  downloadFile?: (url: string, code: string, name: string) => Promise<string>
  batchDebounceMs?: number
} = {}) {
  const baseDir = o.baseDir ?? mkdtempSync(path.join(os.tmpdir(), "smbot-strict-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  const config: Record<string, unknown> = {
    bot_display_name: "服务经理Bot",
    bot_mention_names: ["服务经理Bot"],
    self_sender: "p_smbot",
    group_whitelist: [GID],
    enable_intent_router: true,
    send_chunk_chars: 1200,
    ...(o.config ?? {}),
  }
  if (o.policy !== null) config.access_policy = o.policy ?? buildPolicy(DEFAULT_PEOPLE)
  const configPath = path.join(baseDir, "eabot_config", "config.json")
  writeFileSync(configPath, JSON.stringify(config), "utf8")
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const outbox = new OutboxTransport(null)
  const agent = new FakeAgent(o.reply ?? ((p: string) => (p.includes("意图分类器") ? "qa" : "默认回答")))
  const bot = assembleBot({
    baseDir, loader, transport: outbox, callbackPort: 4181, env: {}, agent, codehub: new FakeCodeHub(),
    dataMode: "isolated", templateRoot: REPO_ROOT, chunkGapMs: o.chunkGapMs ?? 0,
    batchDebounceMs: o.batchDebounceMs ?? 20, downloadFile: o.downloadFile,
  })
  return { bot, outbox, agent, baseDir, config, configPath }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function pump(bot: Bot): Promise<void> {
  await sleep(80)
  await bot.orchestrator.idle()
}

let seq = 0
function msg(p: Partial<ParsedInbound>): ParsedInbound {
  return { sender: ADMIN, groupId: "", text: "", msgId: `m${++seq}`, quoted_content: "", senderName: "张三", ...p }
}
/** 合成的可信 @ 证据（仅测试内部事件，绝不冒充真机协议）。 */
function atBot(): ParsedInbound["mention"] {
  return { verified: true, source: "test-synthetic" }
}
const texts = (bot: { outbox: OutboxTransport }) =>
  bot.outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? ""))

function waitPoint() {
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  return { entered, release, pause: () => { enter(); return released } }
}

describe("严格轨：策略未启用与空策略", () => {
  it("accessPolicy 未配置（null）：真实运行一律静默，连固定提示也不回", async () => {
    const { bot, outbox } = makeStrictBot({ policy: null })
    bot.orchestrator.receive(msg({ text: "帮我看下工单" }))
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    bot.close()
  })

  it("空有效策略（people 为空）：合法 DM 回一次固定提示，不写业务数据", async () => {
    const { bot, outbox } = makeStrictBot({ policy: emptyAccessPolicy() })
    bot.orchestrator.receive(msg({ text: "帮我看下工单" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t).toHaveLength(1)
    expect(t[0]).toContain("尚未纳入服务白名单")
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    bot.close()
  })

  it("策略黑名单先行：拉黑工号 DM 静默（不回固定文案、不记录）", async () => {
    const { bot, outbox } = makeStrictBot({ policy: buildPolicy({ ...DEFAULT_PEOPLE, [BLOCKED]: "admin" }, { blocked: [BLOCKED] }) })
    bot.orchestrator.receive(msg({ sender: BLOCKED, text: "帮我看下工单" }))
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    bot.close()
  })
})

describe("严格轨：群消息可证 @（fail closed）与旧群名单失效", () => {
  it("群消息无可证 @（文本手打 @名字 不算证据）：静默零外发", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ groupId: GID, text: "@服务经理Bot 你好" }))
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    bot.close()
  })

  it("@全体（含混合）：静默零外发", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ groupId: GID, text: "@所有人 服务经理Bot 帮大家看下" }))
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    bot.close()
  })

  it("群消息缺 msgId（无群锚点）：静默零外发", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ groupId: GID, text: "你好", msgId: "", mention: atBot() }))
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    bot.close()
  })

  it("自身回显：不响应、零外发", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: "p_smbot", groupId: GID, text: "🤖【服务经理Bot】已回复" }))
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    bot.close()
  })

  it("旧群名单不再拦人拦群：群在旧黑名单、人不在群内白名单，已列名人员照常入会话", async () => {
    const { bot, outbox, agent } = makeStrictBot({
      config: {
        group_whitelist: [],
        group_blacklist: [GID],
        group_member_whitelist: { [GID]: [QA] },
        group_member_blacklist: { [GID]: [ADMIN] },
      },
    })
    bot.orchestrator.receive(msg({ groupId: GID, text: "@服务经理Bot 群内测试", mention: atBot() }))
    await pump(bot)
    const quotes = outbox.frames.filter((f) => f.action === "im_send_combine_forward_message_reply")
    expect(quotes.length).toBeGreaterThan(0)
    expect(quotes[0]!.params.receiverId).toBe(GID)
    expect(agent.calls.filter((c) => !c.once).some((c) => c.prompt.includes("群内测试"))).toBe(true)
    expect(bot.deps.store.listApprovedSessions().filter((r) => r.convKey.startsWith("group_")).length).toBe(1)

    bot.orchestrator.receive(msg({ text: "私聊测试" }))
    await pump(bot)
    expect(texts({ outbox })).toContainEqual(expect.stringContaining("默认回答"))
    bot.close()
  })

  it("群聊与私聊同一份策略黑名单：被拉黑的人在群里 @ 机器人同样静默、零外发、不入会话", async () => {
    const { bot, outbox, agent } = makeStrictBot({ policy: buildPolicy(DEFAULT_PEOPLE, { blocked: [ADMIN] }) })
    bot.orchestrator.receive(msg({ groupId: GID, text: "@服务经理Bot 群内测试", mention: atBot() }))
    await pump(bot)
    expect(outbox.frames).toHaveLength(0)
    expect(agent.calls).toHaveLength(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])

    bot.orchestrator.receive(msg({ text: "私聊测试" }))
    await pump(bot)
    expect(outbox.frames).toHaveLength(0)
    bot.close()
  })

  it("名单外工号在群里 @ 机器人：只回一次固定提示（引用到本群），不拉起模型、不入会话；私聊同口径", async () => {
    const { bot, outbox, agent } = makeStrictBot()
    const anchor = msg({ sender: UNKNOWN, groupId: GID, text: "@服务经理Bot 帮我看下工单", mention: atBot() })
    bot.orchestrator.receive(anchor)
    await pump(bot)
    // 固定提示走固定原路回复：恰好一帧群引用（无表情回执、无其它外发），锚定触发的那条消息
    expect(outbox.frames).toHaveLength(1)
    const [quote] = outbox.frames
    expect(quote!.action).toBe("im_send_combine_forward_message_reply")
    expect(quote!.params.receiverId).toBe(GID)
    expect(quote!.params.msgId).toBe(anchor.msgId)
    expect(String(quote!.params.replyContent)).toContain("尚未纳入服务白名单")
    expect(agent.calls).toHaveLength(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    // 同一个人改私聊：同一份工号名单 → 同样只回一次固定提示（直发本人）
    bot.orchestrator.receive(msg({ sender: UNKNOWN, text: "帮我看下工单" }))
    await pump(bot)
    expect(outbox.frames).toHaveLength(2)
    const direct = outbox.frames[1]!
    expect(direct.action).toBe("im_send_text_message_to_single")
    expect(direct.params.account).toBe(UNKNOWN)
    expect(String(direct.params.text)).toContain("尚未纳入服务白名单")
    expect(agent.calls).toHaveLength(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    bot.close()
  })

  it("合成可信 @ 证据：正常按群引用回复，且 @ 名不进问题文本", async () => {
    const { bot, outbox, agent } = makeStrictBot()
    bot.orchestrator.receive(msg({ groupId: GID, text: "@服务经理Bot 查一下工单", mention: atBot() }))
    await pump(bot)
    const quotes = bot ? outbox.frames.filter((f) => f.action === "im_send_combine_forward_message_reply") : []
    expect(quotes.length).toBeGreaterThan(0)
    expect(quotes[0]!.params.receiverId).toBe(GID)
    expect(String(quotes[0]!.params.replyContent)).toContain("默认回答")
    const chats = agent.calls.filter((c) => !c.once)
    expect(chats.some((c) => c.prompt.includes("查一下工单"))).toBe(true)
    expect(chats.some((c) => c.prompt.includes("@服务经理Bot"))).toBe(false)
    bot.close()
  })

  it("mr_review 群的 MR 自动触发在严格轨关闭：链接消息按正常问答处理", async () => {
    const { bot, outbox } = makeStrictBot({ config: { group_behaviors: { [GID]: "mr_review" } } })
    bot.orchestrator.receive(msg({ groupId: GID, text: "@服务经理Bot https://codehub.example/mr/123", mention: atBot() }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("默认回答"))).toBe(true)
    bot.close()
  })
})

describe("严格轨：角色能力编排", () => {
  it("内置 guest（agent 关）：固定就地提示（无 FAQ、不发表情），不拉起模型", async () => {
    const { bot, outbox, agent } = makeStrictBot({ policy: buildPolicy({ ...DEFAULT_PEOPLE, [GUEST]: "guest" }) })
    bot.orchestrator.receive(msg({ sender: GUEST, text: "这个问题怎么处理" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("未开通智能问答"))).toBe(true)
    expect(outbox.frames.some((f) => f.action === "im_add_emoji_reply")).toBe(false)
    expect(agent.calls.length).toBe(0)
    bot.close()
  })

  it("无 Agent 能力的自定义角色：固定提示", async () => {
    const { bot, outbox, agent } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: PUSHER, text: "这个问题怎么处理" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("未开通智能问答"))).toBe(true)
    expect(agent.calls.length).toBe(0)
    bot.close()
  })

  it("已启用 Agent 能力但未绑定 ACP 助手（acp_agent_unbound 口径）：固定提示引导到角色配置，不拉起模型", async () => {
    const { bot, outbox, agent } = makeStrictBot({ policy: buildPolicy(DEFAULT_PEOPLE, { qaUnbound: true }) })
    bot.orchestrator.receive(msg({ sender: QA, text: "这个问题怎么处理" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("尚未绑定 ACP 助手") && x.includes("在「角色配置」的「配置」中绑定助手并保存权限策略"))).toBe(true)
    expect(t.every((x) => !x.includes("「助手配置」中分配助手"))).toBe(true)
    expect(outbox.frames.some((f) => f.action === "im_add_emoji_reply")).toBe(false)
    expect(agent.calls.length).toBe(0)
    bot.close()
  })

  it("/定时 已下线：固定下线回复，不进待确认也不拉起模型", async () => {
    const { bot, outbox, agent } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: QA, text: "/定时 每天9点提醒我喝水" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("定时任务功能已下线"))).toBe(true)
    expect(agent.calls.length).toBe(0)
    bot.close()
  })

  it("非管理员自定义角色不进 admin 分支意图（/config 拒绝）", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: QA, text: "/config" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("未开放这项能力"))).toBe(true)
    bot.close()
  })

  it("合法获准 DM 正常作答，并记录获准会话与来源（独立表）", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ text: "查一下工单" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("默认回答"))).toBe(true)
    const rows = bot.deps.store.listApprovedSessions()
    expect(rows.some((r) => r.convKey === `dm_${ADMIN}` && r.roleId === "admin" && r.source === "dm")).toBe(true)
    const src = bot.deps.store.listInboundSources()
    expect(src.some((s) => s.convKey === `dm_${ADMIN}` && s.person === ADMIN && s.kind === "dm" && s.msgs >= 1)).toBe(true)
    bot.close()
  })
})

describe("严格轨：/推送 显式代发", () => {
  it("/推送 + /确认推送：预览展示目标与内容，确认后经 push 通道送达", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/推送 z00100002 请检视 MR123" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("请确认代发给 z00100002") && x.includes("请检视 MR123"))).toBe(true)
    expect(outbox.frames.some((f) => f.params.account === TARGET)).toBe(false)

    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/确认推送" }))
    await pump(bot)
    expect(outbox.frames.some((f) => f.params.account === TARGET && String(f.params.text).includes("请检视 MR123"))).toBe(true)
    expect(texts({ outbox }).some((x) => x.includes("已推送给 z00100002"))).toBe(true)
    bot.close()
  })

  it("无推送能力的角色（reply_only）拒绝 /推送；收件人不在生效名单同样拒绝", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: QA, text: "/推送 z00100002 hi" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("未开通即时推送"))).toBe(true)

    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/推送 c00100006 hi" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("不在生效人员名单"))).toBe(true)
    expect(outbox.frames.some((f) => f.params.account === TARGET)).toBe(false)
    bot.close()
  })

  it("待确认按 sender×来源隔离：他人 /确认推送 无效，发起人随后仍可确认", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/推送 z00100002 内容A" }))
    await pump(bot)
    bot.orchestrator.receive(msg({ sender: TARGET, text: "/确认推送" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("当前没有待确认的推送"))).toBe(true)
    // TARGET 只收到「无待确认」的固定提示，绝没收到代发内容
    expect(outbox.frames.some((f) => f.params.account === TARGET && String(f.params.text ?? "").includes("内容A"))).toBe(false)

    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/确认推送" }))
    await pump(bot)
    expect(outbox.frames.some((f) => f.params.account === TARGET && String(f.params.text).includes("内容A"))).toBe(true)
    bot.close()
  })

  it("等待期间撤权（指纹变化）：/确认推送 在发送点复核，拒绝且零外发", async () => {
    const { bot, outbox, configPath, config } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/推送 z00100002 内容B" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("请确认代发给 z00100002"))).toBe(true)
    // 政策改版：PUSHER 降为无推送能力的问答角色
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy({ ...DEFAULT_PEOPLE, [PUSHER]: "qa" }) }), "utf8")
    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/确认推送" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("未开通即时推送"))).toBe(true)
    expect(outbox.frames.some((f) => f.params.account === TARGET)).toBe(false)
    bot.close()
  })

  it("模型文本不触发代发：回答里出现 /推送 命令只作为普通回复返回", async () => {
    const { bot, outbox } = makeStrictBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "已执行 /推送 z00100002 代发测试") })
    bot.orchestrator.receive(msg({ sender: QA, text: "帮我发个通知" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("已执行 /推送"))).toBe(true)
    expect(outbox.frames.some((f) => f.params.account === TARGET)).toBe(false)
    bot.close()
  })

  it("无 Agent 能力但有推送能力的角色同样可用 /推送（先于 FAQ 门禁）", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ sender: PUSHER, text: "/推送 z00100002 仅推送角色的消息" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("请确认代发给 z00100002"))).toBe(true)
    bot.close()
  })
})

describe("严格轨：历史与授权版本隔离", () => {
  it("同版本连续会话注入私聊历史；同秒政策改版（指纹变化）旧历史立即不再注入", async () => {
    const { bot, outbox, agent, configPath, config } = makeStrictBot()
    const chats = () => agent.calls.filter((c) => !c.once && !c.prompt.includes("意图分类器"))
    bot.orchestrator.receive(msg({ text: "问题一" }))
    await pump(bot)
    bot.orchestrator.receive(msg({ text: "问题二" }))
    await pump(bot)
    // 非空断言：第二条（本身只含"问题二"）的 prompt 必须包含"问题一"＝同指纹记录注入
    expect(chats().at(-1)!.prompt).toContain("问题一")

    // 同秒政策改版（generation 变化）→ 指纹变化 → 旧版本记录（含同秒写入的）立即不再注入
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { generation: "v2" }) }), "utf8")
    bot.orchestrator.receive(msg({ text: "问题三" }))
    await pump(bot)
    const last = chats().at(-1)!
    expect(last.prompt).not.toContain("问题一")
    expect(last.prompt).not.toContain("问题二")
    const rows = bot.deps.store.listApprovedSessions()
    const row = rows.find((r) => r.convKey === `dm_${ADMIN}`)
    expect(row?.fingerprint.length).toBeGreaterThan(0)
    expect(outbox.frames.length).toBeGreaterThan(0)
    bot.close()
  })

  it("缺授权标记的旧记录（legacy/后台导入）不可注入 prompt；同指纹标记照常注入", async () => {
    const { bot, agent, baseDir } = makeStrictBot()
    bot.orchestrator.receive(msg({ text: "先问一句" }))
    await pump(bot)
    // 手工补一条无 grant 标记的旧记录（模拟 legacy 时期写入/后台导入），同 convKey 同人
    const recs = recordPaths(recordsDir(baseDir, "isolated", "records"))
    logMsg(recs, ADMIN, "无标记的旧内容", "old1", `dm_${ADMIN}`, "")
    bot.orchestrator.receive(msg({ text: "再问一句" }))
    await pump(bot)
    const last = agent.calls.filter((c) => !c.once && !c.prompt.includes("意图分类器")).at(-1)!
    expect(last.prompt).toContain("先问一句")
    expect(last.prompt).not.toContain("无标记的旧内容")
    bot.close()
  })

  it("降权成游客（仍是 allow）后：正在跑的回合不回旧回复", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let started = false
    const { bot, outbox, configPath, config } = makeStrictBot({
      reply: async (p) => {
        if (p.includes("意图分类器")) return "qa"
        if (!started) {
          started = true
          await gate
          return "慢回复"
        }
        return "默认回答"
      },
    })
    const p1 = bot.orchestrator.safeHandle(msg({ text: "慢问题" }))
    for (let i = 0; i < 100 && !started; i++) await sleep(10)
    // 处理中政策改版：ADMIN 降为 guest（agent 关，但仍 allow）
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy({ ...DEFAULT_PEOPLE, [ADMIN]: "guest" }) }), "utf8")
    release()
    await p1
    await bot.orchestrator.idle()
    expect(texts({ outbox }).some((x) => x.includes("慢回复"))).toBe(false)
    bot.close()
  })
})

describe("严格轨：最终授权逐片校验（guard）", () => {
  it("多分片普通回信：分片等待期内撤权（指纹变化），后续分片不再发送", async () => {
    const longAnswer = "长".repeat(600)
    const { bot, outbox, configPath, config } = makeStrictBot({
      config: { send_chunk_chars: 40 },
      chunkGapMs: 40,
      reply: (p) => (p.includes("意图分类器") ? "qa" : longAnswer),
    })
    bot.orchestrator.receive(msg({ text: "写个长答复" }))
    // 分片发送进行中（40ms/片、全文约 17 片）撤权：ADMIN 降为 guest（仍是 allow，但指纹变化）
    setTimeout(() => {
      writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy({ ...DEFAULT_PEOPLE, [ADMIN]: "guest" }) }), "utf8")
    }, 150)
    await sleep(1500)
    await bot.orchestrator.idle()
    const sent = outbox.frames.filter((f) => f.action === "im_send_text_message_to_single" && f.params.account === ADMIN)
    // 已发若干片但绝不发完整（无守卫时 17 片 × 40ms 需 680ms，远超撤权时刻）
    expect(sent.length).toBeGreaterThanOrEqual(1)
    expect(sent.length).toBeLessThan(10)
    bot.close()
  })

  it("多分片固定提示：分片等待期内拉黑，后续分片不再发送", async () => {
    const { bot, outbox, configPath, config } = makeStrictBot({
      policy: emptyAccessPolicy(),
      config: { send_chunk_chars: 10 },
      chunkGapMs: 40,
    })
    bot.orchestrator.receive(msg({ text: "帮我看下工单" }))
    setTimeout(() => {
      writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy({}, { blocked: [ADMIN] }) }), "utf8")
    }, 150)
    await sleep(1200)
    await bot.orchestrator.idle()
    const sent = outbox.frames.filter((f) => f.action === "im_send_text_message_to_single" && f.params.account === ADMIN)
    expect(sent.length).toBeGreaterThanOrEqual(1)
    expect(sent.length).toBeLessThan(5)
    bot.close()
  })

  it("合并等待期内策略黑名单收紧：群消息出队复核静默，零外发、不入会话", async () => {
    const { bot, outbox, configPath, config } = makeStrictBot()
    bot.orchestrator.receive(msg({ groupId: GID, text: "@服务经理Bot 查一下工单", mention: atBot() }))
    // 合并批等待期内（batchDebounce 20ms）在策略黑名单里拉黑发送人：出队复核默认拒
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { blocked: [ADMIN] }) }), "utf8")
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    expect(bot.deps.store.listApprovedSessions().filter((r) => r.convKey.startsWith("group_"))).toEqual([])
    bot.close()
  })

  it("处理期间策略黑名单收紧：最终回信默认拒（不引用回复、不向群发文本）", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let started = false
    const { bot, outbox, configPath, config } = makeStrictBot({
      reply: async (p) => {
        if (p.includes("意图分类器")) return "qa"
        if (!started) {
          started = true
          await gate
          return "答复内容"
        }
        return "默认回答"
      },
    })
    const p1 = bot.orchestrator.safeHandle(msg({ groupId: GID, text: "@服务经理Bot 慢问题", mention: atBot() }))
    for (let i = 0; i < 100 && !started; i++) await sleep(10)
    // 处理中在策略黑名单里拉黑发送人：回信前复核静默
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { blocked: [ADMIN] }) }), "utf8")
    release()
    await p1
    await bot.orchestrator.idle()
    const quotes = outbox.frames.filter((f) => f.action === "im_send_combine_forward_message_reply")
    expect(quotes.length).toBe(0)
    const textsToGroup = outbox.frames.filter((f) => f.action === "im_send_text_message_to_single" && f.params.account === GID)
    expect(textsToGroup.length).toBe(0)
    bot.close()
  })
})

describe("严格轨：重启与上下文隔离", () => {
  it("同库重启延续授权版本（指纹标记持久可比对）：历史照常注入；同秒版本变化仍隔离", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-restart-"))
    const bot1 = makeStrictBot({ baseDir })
    bot1.bot.orchestrator.receive(msg({ text: "重启前问题" }))
    await pump(bot1.bot)
    expect(bot1.outbox.frames.length).toBeGreaterThan(0)
    bot1.bot.close()

    // 重启（同一运行目录/同一 SQLite 会话库）：授权指纹延续 → 同指纹标记的历史照常注入
    const bot2 = makeStrictBot({ baseDir })
    bot2.bot.orchestrator.receive(msg({ text: "重启后问题" }))
    await pump(bot2.bot)
    const chats2 = bot2.agent.calls.filter((c) => !c.once && !c.prompt.includes("意图分类器"))
    expect(chats2.at(-1)!.prompt).toContain("重启前问题")

    // 同秒版本变化（generation）：旧版本记录（含重启前后）立即隔离，无任何时间宽容阈值
    writeFileSync(bot2.configPath, JSON.stringify({ ...bot2.config, access_policy: buildPolicy(DEFAULT_PEOPLE, { generation: "v2" }) }), "utf8")
    bot2.bot.orchestrator.receive(msg({ text: "版本后问题" }))
    await pump(bot2.bot)
    const last = bot2.agent.calls.filter((c) => !c.once && !c.prompt.includes("意图分类器")).at(-1)!
    expect(last.prompt).not.toContain("重启前问题")
    expect(last.prompt).not.toContain("重启后问题")
    bot2.bot.close()
  })
})

describe("严格轨：出队拒收换代旧事件（batch flush 授权快照复核）", () => {
  it("合并等待期间授权换代（指纹变化）：旧事件出队拒收，绝不重算 allow 后重新接纳", async () => {
    const { bot, outbox, agent, configPath, config } = makeStrictBot()
    bot.orchestrator.receive(msg({ text: "等待中的问题" }))
    // 批等待期内（batchDebounce 20ms）政策改版：ADMIN 换角色（仍是 allow，但指纹换代）
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy({ ...DEFAULT_PEOPLE, [ADMIN]: "qa" }) }), "utf8")
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    expect(agent.calls.length).toBe(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    bot.close()
  })

  it("名单外事件等待期间获准：不升格为会话（出队拒收，连固定提示也不发）", async () => {
    const { bot, outbox, agent, configPath, config } = makeStrictBot({ policy: emptyAccessPolicy() })
    bot.orchestrator.receive(msg({ text: "名单外提问" }))
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE) }), "utf8")
    await pump(bot)
    expect(outbox.frames.length).toBe(0)
    expect(agent.calls.length).toBe(0)
    expect(bot.deps.store.listApprovedSessions()).toEqual([])
    bot.close()
  })

  it("授权未换代：等待中的事件照常处理（防误伤）", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ text: "正常等待的问题" }))
    await pump(bot)
    expect(texts({ outbox }).some((x) => x.includes("默认回答"))).toBe(true)
    bot.close()
  })
})

describe("严格轨：safeHandle 异常回执（固定原路、不泄漏、按本轮授权基准）", () => {
  it("处理异常走固定原路回执，不泄漏底层异常细节，不走裸 userReply", async () => {
    const { bot, outbox, agent } = makeStrictBot()
    ;(bot.deps.router as unknown as { key: () => string }).key = () => {
      throw new Error("内部细节不应该泄漏")
    }
    bot.orchestrator.receive(msg({ text: "触发异常的问题" }))
    await pump(bot)
    const t = texts({ outbox })
    expect(t.some((x) => x.includes("处理这条消息时出错"))).toBe(true)
    expect(t.every((x) => !x.includes("内部细节") && !x.includes("Error"))).toBe(true)
    // 异常发生在 agent 调用前（router.key 抛错）
    expect(agent.calls.length).toBe(0)
    bot.close()
  })

  it("等待期间授权换代（班次变了）：错误回执按本轮接受授权基准 → 零帧", async () => {
    const gate = waitPoint()
    const { bot, outbox, configPath, config } = makeStrictBot({ config: { enable_intent_router: false } })
    const failed = vi.spyOn(bot.deps.agent, "askResult").mockImplementationOnce(async () => {
      await gate.pause()
      throw new Error("内部细节不应该泄漏")
    })
    const p1 = bot.orchestrator.safeHandle(msg({ text: "会出错的问题" }))
    try {
      await gate.entered
      writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { generation: "v2" }) }), "utf8")
      gate.release()
      await p1
      expect(failed).toHaveBeenCalledTimes(1)
      expect(texts({ outbox }).filter(Boolean)).toEqual([])
    } finally {
      gate.release()
      await p1
      bot.close()
    }
  })
})

describe("严格轨：会话锁/首次表情返回后的同授权复核", () => {
  it("表情回执等待期间撤权（指纹变化）：不再进审阅/意图路径，零外发零 agent 调用", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let started = false
    const { bot, outbox, agent, configPath, config } = makeStrictBot()
    const m = bot.deps.messenger as unknown as { emoji: (r: string, i: string) => Promise<boolean> }
    m.emoji = async () => { started = true; await gate; return true }
    bot.orchestrator.receive(msg({ text: "等待期撤权的问题" }))
    for (let i = 0; i < 100 && !started; i++) await sleep(10)
    writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { generation: "v2" }) }), "utf8")
    release()
    await pump(bot)
    expect(agent.calls.length).toBe(0)
    expect(outbox.frames.length).toBe(0)
    bot.close()
  })
})

describe("严格轨：去重按完整 convKey（同人同文本跨群/私聊不互相去重）", () => {
  it("群与私聊同文本同人均正常回复", async () => {
    const { bot, outbox } = makeStrictBot()
    bot.orchestrator.receive(msg({ groupId: GID, text: "同一句话", msgId: "g1", mention: atBot() }))
    await pump(bot)
    bot.orchestrator.receive(msg({ text: "同一句话" }))
    await pump(bot)
    const replies = texts({ outbox }).filter((x) => x.includes("默认回答"))
    expect(replies).toHaveLength(2)
    bot.close()
  })
})

describe("严格轨：在跑回合追加消息的回复锚点", () => {
  it("真正回复锚定追加批最后一个原消息 ID（而非旧回合锚点）", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let answering = 0
    const { bot, outbox } = makeStrictBot({
      reply: async (p) => {
        if (p.includes("意图分类器")) return "qa"
        answering += 1
        if (answering === 1) { await gate; return "第一份答案" }
        return "合并后的答案"
      },
    })
    const p1 = bot.orchestrator.safeHandle(msg({ groupId: GID, text: "@服务经理Bot 问题甲", msgId: "anchor-old", mention: atBot() }))
    for (let i = 0; i < 100 && answering === 0; i++) await sleep(10)
    const p2 = bot.orchestrator.safeHandle(msg({ groupId: GID, text: "@服务经理Bot 追加乙", msgId: "anchor-new", mention: atBot() }))
    await p2
    release()
    await p1
    await bot.orchestrator.idle()
    const quotes = outbox.frames.filter((f) => f.action === "im_send_combine_forward_message_reply")
    expect(quotes).toHaveLength(1)
    expect(quotes[0]!.params.msgId).toBe("anchor-new")
    expect(String(quotes[0]!.params.replyContent)).toContain("合并后的答案")
    bot.close()
  })

  it("无 Agent 固定提示回合的追加消息：回复同样锚定追加批最后一个原消息 ID", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let started = false
    const { bot, outbox } = makeStrictBot({ policy: buildPolicy({ ...DEFAULT_PEOPLE, [GUEST]: "guest" }) })
    const m = bot.deps.messenger as unknown as {
      reply?: (isPrivate: boolean, receiverId: string, msgId: string, text: string, guard?: () => boolean) => Promise<boolean>
    }
    const origReply = m.reply!.bind(bot.deps.messenger)
    m.reply = async (isPrivate, receiverId, msgId, text, guard) => {
      if (!started) { started = true; await gate; return true } // 首条 FAQ 回复挂起（不外发）
      return origReply(isPrivate, receiverId, msgId, text, guard)
    }
    const p1 = bot.orchestrator.safeHandle(msg({ sender: GUEST, groupId: GID, text: "@服务经理Bot 问题A", msgId: "faq-old", mention: atBot() }))
    for (let i = 0; i < 100 && !started; i++) await sleep(10)
    const p2 = bot.orchestrator.safeHandle(msg({ sender: GUEST, groupId: GID, text: "@服务经理Bot 追加B", msgId: "faq-new", mention: atBot() }))
    await p2
    release()
    await p1
    await bot.orchestrator.idle()
    const quotes = outbox.frames.filter((f) => f.action === "im_send_combine_forward_message_reply")
    expect(quotes).toHaveLength(1)
    expect(quotes[0]!.params.msgId).toBe("faq-new")
    bot.close()
  })
})

describe("严格轨：重置、取消与异步等待", () => {
  it("重置立即丢弃合并缓冲中的旧消息，不影响同一来源的新问题", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { bot, outbox, agent } = makeStrictBot({ config: { enable_intent_router: false } })
    try {
      bot.orchestrator.receive(msg({ text: "合并缓冲里的旧问题" }))
      bot.orchestrator.receive(msg({ text: "新任务" }))
      await bot.orchestrator.idle()
      expect(texts({ outbox }).filter(Boolean)).toEqual([expect.stringContaining("本会话上下文已重置")])
      bot.orchestrator.receive(msg({ text: "重置后的新问题" }))
      await vi.advanceTimersByTimeAsync(100)
      await bot.orchestrator.idle()
      expect(agent.calls).toHaveLength(1)
      expect(agent.calls[0]!.prompt).toContain("重置后的新问题")
      expect(agent.calls[0]!.prompt).not.toContain("合并缓冲里的旧问题")
    } finally {
      bot.close()
      vi.useRealTimers()
    }
  })

  it("/会话 重置不等待会话锁：锁内异常不回执，锁前旧消息不入 Agent 或私聊历史", async () => {
    const gate = waitPoint()
    const { bot, outbox, agent } = makeStrictBot({ config: { enable_intent_router: false } })
    const emoji = bot.deps.messenger.emoji.bind(bot.deps.messenger)
    vi.spyOn(bot.deps.messenger, "emoji").mockImplementationOnce(async () => {
      await gate.pause()
      throw new Error("重置前等待的旧回合")
    })
    const active = bot.orchestrator.safeHandle(msg({ text: "正在等待表情的旧问题" }))
    let queued: Promise<void> | undefined
    try {
      await gate.entered
      queued = bot.orchestrator.safeHandle(msg({ text: "会话锁里的旧问题" }))
      await bot.orchestrator.safeHandle(msg({ text: "/会话 重置" }))
      expect(texts({ outbox }).filter(Boolean)).toEqual([expect.stringContaining("本会话上下文已重置")])
      gate.release()
      await Promise.all([active, queued])
      expect(agent.calls).toHaveLength(0)
      expect(texts({ outbox }).filter(Boolean)).toHaveLength(1)
      await bot.orchestrator.safeHandle(msg({ text: "重置后的正常问题" }))
      expect(agent.calls).toHaveLength(1)
      expect(agent.calls[0]!.prompt).not.toContain("会话锁里的旧问题")
    } finally {
      gate.release()
      await Promise.all([active, queued])
      bot.deps.messenger.emoji = emoji
      bot.close()
    }
  })

  it("显式取消不让已并入的追加消息恢复旧回合，也不吞掉取消后的新问题", async () => {
    const gate = waitPoint()
    let first = true
    const { bot, outbox, agent } = makeStrictBot({
      config: { enable_intent_router: false },
      reply: async () => {
        if (first) {
          first = false
          await gate.pause()
          return "不应发送的旧答案"
        }
        return "新回合答案"
      },
    })
    const active = bot.orchestrator.safeHandle(msg({ text: "取消前的首个问题" }))
    let next: Promise<void> | undefined
    try {
      await gate.entered
      await bot.orchestrator.safeHandle(msg({ text: "已并入的追加问题" }))
      await bot.orchestrator.safeHandle(msg({ text: "/cancel" }))
      next = bot.orchestrator.safeHandle(msg({ text: "取消后的独立问题" }))
      gate.release()
      await Promise.all([active, next])
      expect(agent.calls).toHaveLength(2)
      expect(agent.calls[1]!.prompt).toContain("取消后的独立问题")
      expect(agent.calls[1]!.prompt).not.toContain("已并入的追加问题")
      expect(texts({ outbox }).filter(Boolean)).toEqual([
        expect.stringContaining("已取消任务"), expect.stringContaining("新回合答案"),
      ])
    } finally {
      gate.release()
      await Promise.all([active, next])
      bot.close()
    }
  })

  it("附件等待期间撤权：不启动 Agent，也不切换协作模式", async () => {
    const gate = waitPoint()
    const downloadFile = vi.fn(async () => { await gate.pause(); return "synthetic-attachment.png" })
    const { bot, outbox, agent, configPath, config } = makeStrictBot({ downloadFile })
    const active = bot.orchestrator.safeHandle(msg({
      text: "/teamwork 分析附件 /:um_begin{synthetic|Img|1|test.png|0|1;1;test}/:um_end",
    }))
    try {
      await gate.entered
      writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { blocked: [ADMIN] }) }), "utf8")
      gate.release()
      await active
      expect(downloadFile).toHaveBeenCalledWith("synthetic", "test", "test.png")
      expect(agent.calls).toHaveLength(0)
      expect(bot.deps.store.section("teamwork", {})).toEqual({})
      expect(texts({ outbox }).filter(Boolean)).toEqual([])
    } finally {
      gate.release()
      await active
      bot.close()
    }
  })

  it("协作进入提示等待期间撤权：提交首任务前停止；正常路径携带来源和取消信号", async () => {
    const gate = waitPoint()
    const { bot, outbox, configPath, config } = makeStrictBot()
    const reply = bot.deps.messenger.reply.bind(bot.deps.messenger)
    vi.spyOn(bot.deps.messenger, "reply").mockImplementationOnce(async (...args) => {
      await gate.pause()
      return reply(...args)
    })
    const ask = vi.spyOn(bot.deps.agent, "askResult")
    const active = bot.orchestrator.safeHandle(msg({ text: "/teamwork 被撤权的首任务" }))
    try {
      await gate.entered
      writeFileSync(configPath, JSON.stringify({ ...config, access_policy: buildPolicy(DEFAULT_PEOPLE, { generation: "teamwork-v2" }) }), "utf8")
      gate.release()
      await active
      expect(ask).not.toHaveBeenCalled()
      expect(texts({ outbox }).filter(Boolean)).toEqual([])
      await bot.orchestrator.safeHandle(msg({ text: "/teamwork 新版本的任务" }))
      expect(ask).toHaveBeenCalledTimes(1)
      expect(ask.mock.calls[0]![2]?.source).toMatchObject({ convKey: `dm_${ADMIN}`, tier: "public", signal: expect.any(AbortSignal) })
    } finally {
      gate.release()
      await active
      bot.close()
    }
  })
})

describe("入站治理持久化（SQLite 独立表）", () => {
  it("approved_sessions：指纹变更=新认证会话（granted_at 重置），重启保留，不占 session_map", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-sql-"))
    const file = path.join(dir, "test.db")
    const key = `group_${GID}_${ADMIN}`
    const db = new SessionSqlite(file, () => 1000)
    const info = { person: ADMIN, groupId: GID, roleId: "admin", source: "group" }
    const first = db.upsertApprovedSession(key, { ...info, fingerprint: "f1" }, 1000)
    expect(first.fingerprintChanged).toBe(true)
    expect(first.row.grantedAt).toBe(1000)
    const same = db.upsertApprovedSession(key, { ...info, fingerprint: "f1" }, 2000)
    expect(same.fingerprintChanged).toBe(false)
    expect(same.row.grantedAt).toBe(1000)
    const changed = db.upsertApprovedSession(key, { ...info, fingerprint: "f2" }, 3000)
    expect(changed.fingerprintChanged).toBe(true)
    expect(changed.row.grantedAt).toBe(3000)
    db.recordInboundSource(key, ADMIN, GID, "group", 1000)
    db.recordInboundSource(key, ADMIN, GID, "group", 2000)
    db.close()

    const reopened = new SessionSqlite(file, () => 5000)
    const row = reopened.getApprovedSession(key)
    expect(row?.fingerprint).toBe("f2")
    expect(row?.grantedAt).toBe(3000)
    expect(row?.roleId).toBe("admin")
    const src = reopened.listInboundSources()
    expect(src.some((s) => s.convKey === key && s.person === ADMIN && s.kind === "group" && s.msgs === 2)).toBe(true)
    // 治理表不占用 Agent session_map
    expect(reopened.get(key)).toBeNull()
    reopened.close()
  })
})
