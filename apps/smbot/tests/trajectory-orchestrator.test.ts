/**
 * 轨迹（records/trajectory.jsonl）端到端：真实装配 + FakeAgent/自定义 AgentClient，
 * 绝不出网关（OutboxTransport + isolated dataMode）。
 *
 * 覆盖 SPEC §3.1/§8 的写侧可观测行为：
 * - 每回合一行（convKey/person/role/chatKey/runId/inbound/outbound/steps/outcome/durationMs）
 * - 游客 FAQ 直答、团队待归类、管理员 Pi 回合三条角色路径
 * - Pi tool_execution_* → 工具步骤；超时标 timedOut 且 outcome=failed
 * - 回合内出站并入 outbound.replies，回合外推送单独 kind="push" 行
 * - 早退原因（silent/buffered/denied/duplicate/cancelled/reset/loop_guard/queued）
 * - 杀开关与写失败非阻塞；既有 chat.jsonl/questions.jsonl 语义不变
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { ConfigLoader } from "../src/config/loader.js"
import { OutboxTransport } from "../src/chat/sender.js"
import { FakeAgent, agentResult, type AgentClient } from "../src/agent/index.js"
import { emitPiSessionEvent } from "../src/agent/pi/observer.js"
import { assembleBot, type Bot } from "../src/bot/assemble.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import type { TrajectoryLine } from "../src/features/trajectory.js"
import { ADMIN, BASE_CONFIG, GID, GUEST, REPO_ROOT, TEAM, USER, msg } from "./helpers.js"

interface TrajBot {
  bot: Bot
  outbox: OutboxTransport
  baseDir: string
}

/** helpers.makeBot 的变体：允许注入 env（杀开关）与自定义 AgentClient（Pi 事件桩）。 */
function mkTrajBot(opts: { env?: NodeJS.ProcessEnv; agent?: AgentClient; config?: Record<string, unknown> } = {}): TrajBot {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-traj-e2e-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  writeFileSync(path.join(baseDir, "eabot_config", "config.json"), JSON.stringify({ ...BASE_CONFIG, ...(opts.config ?? {}) }), "utf8")
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const outbox = new OutboxTransport(null)
  const bot = assembleBot({
    baseDir,
    loader,
    transport: outbox,
    callbackPort: 4181,
    env: opts.env ?? {},
    agent: opts.agent ?? new FakeAgent(() => "默认回答"),
    codehub: new FakeCodeHub(),
    dataMode: "isolated",
    templateRoot: REPO_ROOT,
    chunkGapMs: 0,
    batchDebounceMs: 20,
    legacyTestMode: true,
  })
  return { bot, outbox, baseDir }
}

function trajLines(file: string): TrajectoryLine[] {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as TrajectoryLine)
}

function lastLine(file: string): TrajectoryLine {
  const all = trajLines(file)
  const line = all[all.length - 1]
  if (!line) throw new Error(`轨迹文件没有行: ${file}`)
  return line
}

function stepKinds(line: TrajectoryLine): string[] {
  // "note" 是表情回执/降级说明等旁注，不参与主流程顺序断言。
  return (line.steps ?? []).map((s) => s.kind).filter((k) => k !== "note")
}

/** 回合出的全部文本：全文（非分片 noteReply）优先，否则拼接分片回调记录。 */
function outboundText(line: TrajectoryLine): string {
  return [line.outbound?.text ?? "", ...(line.outbound?.replies ?? [])].filter(Boolean).join("\n")
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor 超时")
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** 管理员 Pi 回合的桩：ask 内同步发 Pi 会话事件（模拟 SDK），再返回结果。 */
function piAgent(text = "最终答案：入口在 index.ts"): AgentClient {
  return {
    backend: "pi",
    ask: async () => {
      const sid = "pi-sess-1"
      emitPiSessionEvent(sid, { type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", args: { path: "apps/smbot/src/index.ts" } })
      emitPiSessionEvent(sid, { type: "tool_execution_end", toolCallId: "c1", toolName: "read_file", result: "ok", isError: false })
      emitPiSessionEvent(sid, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text }, { type: "thinking", thinking: "内部推理" }],
          usage: { input: 12, output: 7, totalTokens: 19 },
          stopReason: "end_turn",
        },
      })
      return agentResult({ text, sessionId: sid, ok: true, accepted: true, meta: { backend: "pi" } })
    },
    askOnce: async () => agentResult({ text: "qa", sessionId: "router-1", accepted: true }),
    hasSession: () => false,
    sessionAge: () => 0,
    dropSession: () => {},
    health: () => true,
    close: () => {},
  }
}

describe("trajectory 端到端：写侧回合/步骤/出站", () => {
  it("管理员 Pi 回合：一行轨迹含回合字段、工具步骤、用量与出站（不落 thinking）", async () => {
    const { bot, outbox } = mkTrajBot({ agent: piAgent() })
    try {
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "帮我看下入口在哪" }))
      const file = bot.records.trajectory
      const lines = trajLines(file)
      expect(lines).toHaveLength(1)
      const line = lastLine(file)

      // 回合字段
      expect(line.kind).toBe("turn")
      expect(line.turnId).toMatch(/^[0-9a-f]{12}$/)
      expect(line.convKey).toBe(`dm_${ADMIN}`)
      expect(line.person).toBe(ADMIN)
      expect(line.role).toBe("admin")
      expect(line.isPrivate).toBe(true)
      expect(line.groupId).toBeUndefined()
      expect(line.chatKey).toBe(`dm_${ADMIN}`)
      // sceneKey 是 agent 会话键（answerQuestion 传入的 chat|… 槽位），chatKey 是会话逻辑键
      expect(line.sceneKey).toContain(`dm_${ADMIN}`)
      expect(line.agentSlot).toBe(`pi:${line.sceneKey}`)
      expect(line.runId).toMatch(/^[0-9a-f]{12}$/)
      expect(line.inbound?.text).toBe("帮我看下入口在哪")
      expect(line.inbound?.msgId).toBeTruthy()
      expect(typeof line.durationMs).toBe("number")
      expect(line.durationMs).toBeGreaterThanOrEqual(0)
      expect(line.outcome).toBe("replied")
      expect(line.intent).toBe("qa")

      // agent 元信息（含 Pi 会话与用量）
      expect(line.agentBackend).toBe("pi")
      expect(line.agentSessionId).toBe("pi-sess-1")
      expect(line.agent?.accepted).toBe(true)
      expect(line.agent?.timedOut).toBeUndefined()
      expect(line.agent?.usage).toEqual({ input: 12, output: 7, totalTokens: 19 })
      expect(line.agent?.stopReason).toBe("end_turn")
      expect(line.agent?.thinkingChars).toBe(4)

      // 步骤：路由调用 → 业务调用 → 工具起止 → 助手文本
      expect(stepKinds(line)).toEqual(["agent_start", "router", "agent_start", "tool_start", "tool_end", "assistant"])
      const toolStart = (line.steps ?? []).find((s) => s.kind === "tool_start")
      expect(toolStart?.tool).toBe("read_file")
      expect(toolStart?.args ?? "").toContain("index.ts")
      const toolEnd = (line.steps ?? []).find((s) => s.kind === "tool_end")
      expect(toolEnd?.tool).toBe("read_file")
      expect(toolEnd?.isError).toBe(false)
      expect(toolEnd?.durationMs).toBeGreaterThanOrEqual(0)
      const assistant = (line.steps ?? []).find((s) => s.kind === "assistant")
      expect(assistant?.text ?? "").toContain("最终答案")

      // 出站：回合内有发送回调则并入 replies，全文在 outbound.text
      expect(line.outbound?.sent).toBe(true)
      expect(line.outbound?.fromKb).toBe(false)
      expect(line.outbound?.text ?? "").toContain("最终答案")
      expect(outboundText(line)).toContain("最终答案")
      expect(outbox.texts().join("\n")).toContain("最终答案")

      // 不落 thinking 原文
      expect(JSON.stringify(line)).not.toContain("内部推理")

      // 既有记录语义不变：chat.jsonl / questions.jsonl 照旧写入
      expect(readFileSync(bot.records.chat, "utf8")).toContain("帮我看下入口在哪")
      expect(readFileSync(bot.records.questions, "utf8")).toContain("最终答案")
    } finally {
      bot.close()
    }
  })

  it("Pi 超时：timedOut 标记 + outcome=failed，但兜底文案仍然发出", async () => {
    const agent: AgentClient = {
      backend: "pi",
      ask: async () => {
        emitPiSessionEvent("pi-timeout", { type: "tool_execution_start", toolCallId: "t1", toolName: "slow_tool", args: {} })
        return agentResult({ ok: false, error: "timeout", accepted: true, sessionId: "pi-timeout", meta: { backend: "pi" } })
      },
      askOnce: async () => agentResult({ text: "qa", sessionId: "router-2", accepted: true }),
      hasSession: () => false,
      sessionAge: () => 0,
      dropSession: () => {},
      health: () => true,
      close: () => {},
    }
    const { bot, outbox } = mkTrajBot({ agent })
    try {
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "跑个会超时的工具" }))
      const line = lastLine(bot.records.trajectory)
      expect(line.agent?.timedOut).toBe(true)
      expect(line.agent?.error).toBe("timeout")
      expect(line.agent?.accepted).toBe(true)
      expect(line.outcome).toBe("failed")
      expect(line.outbound?.sent).toBe(true)
      expect(line.outbound?.text ?? "").toContain("超时")
      expect(outbox.texts().join("\n")).toContain("超时")
      // 未结束的工具调用只留 tool_start，绝不写成成功 tool_end
      const kinds = stepKinds(line)
      expect(kinds).toContain("tool_start")
      expect(kinds).not.toContain("tool_end")
    } finally {
      bot.close()
    }
  })

  it("游客 FAQ 直答 / 团队待归类：role_gated 回合标 fromKb，不拉起 agent", async () => {
    const { bot, outbox, baseDir } = mkTrajBot()
    try {
      // FAQ 在装配后才落盘：faq 路径按请求时读取，游客/团队都能命中同一条已发布 FAQ。
      mkdirSync(path.join(baseDir, "data", "smbot-dev"), { recursive: true })
      writeFileSync(path.join(baseDir, "data", "smbot-dev", "FAQ.md"), "# 权限\n怎么申请权限：找管理员开单。\n", "utf8")

      await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "怎么申请权限" }))
      const lines = trajLines(bot.records.trajectory)
      const guest = lines[0]
      expect(guest?.role).toBe("guest")
      expect(guest?.convKey).toBe(`dm_${GUEST}`)
      expect(guest?.intent).toBe("role_gated")
      expect(guest?.outbound?.fromKb).toBe(true)
      expect(guest?.outbound?.sent).toBe(true)
      expect(guest?.outbound?.text ?? "").toContain("找管理员开单")
      expect(guest?.agentBackend).toBeUndefined()
      expect(guest?.agent).toBeUndefined()
      expect(stepKinds(guest!)).toEqual(["router"])
      expect(outbox.texts().join("\n")).toContain("找管理员开单")

      await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "帮我查源码" }))
      const team = lastLine(bot.records.trajectory)
      expect(team.role).toBe("team")
      expect(team.convKey).toBe(`dm_${TEAM}`)
      expect(team.intent).toBe("role_gated")
      expect(team.outbound?.fromKb).toBe(false)
      expect(team.outbound?.sent).toBe(true)
      expect(team.outbound?.text ?? "").toMatch(/待管理员确认归类|准入单分析/)
    } finally {
      bot.close()
    }
  })
})

describe("trajectory 端到端：写入时机与早退原因", () => {
  it("同一机器人连续早退：denied/silent/buffered/duplicate/cancelled/reset 各留一行，自身回显不产生行", async () => {
    const { bot, outbox } = mkTrajBot({ config: { dm_blacklist: ["z00999999"] } })
    try {
      const file = bot.records.trajectory
      await bot.orchestrator.safeHandle(msg({ sender: "z00999999", text: "你好" })) // 黑名单私聊 → denied
      await bot.orchestrator.safeHandle(msg({ sender: GUEST, groupId: "888888888", text: "@服务经理Bot 在吗" })) // 未登记群 → silent
      await bot.orchestrator.safeHandle(msg({ sender: USER, groupId: GID, text: "今天发布 EA.30" })) // 未 @ → buffered
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "同一个问题" })) // replied
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "同一个问题" })) // duplicate
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "取消任务" })) // cancelled
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "新任务" })) // reset

      const lines = trajLines(file)
      expect(lines.map((l) => l.outcome)).toEqual(["denied", "silent", "buffered", "replied", "duplicate", "cancelled", "reset"])
      expect(lines.map((l) => l.kind)).toEqual(Array(7).fill("turn"))

      const denied = lines[0]!
      expect(denied.convKey).toBe("dm_z00999999")
      expect(denied.outbound?.sent).toBe(true)
      expect(outboundText(denied)).toContain("没有权限")

      const silent = lines[1]!
      expect(silent.isPrivate).toBe(false)
      expect(silent.groupId).toBe("888888888")
      expect(silent.convKey).toBe(`group_888888888_${GUEST}`)

      const buffered = lines[2]!
      expect(buffered.groupId).toBe(GID)
      expect(buffered.convKey).toBe(`group_${GID}_${USER}`)
      expect(buffered.outbound).toBeUndefined()

      expect(lines[3]!.convKey).toBe(`dm_${ADMIN}`)
      expect(lines[3]!.outbound?.sent).toBe(true)

      // 自身回显（self_sender）不进轨迹，也不会额外落行
      await bot.orchestrator.safeHandle(msg({ sender: "p_smbot", text: "我自己的回复" }))
      expect(trajLines(file)).toHaveLength(7)
      expect(outbox.texts().join("\n")).toContain("没有权限")
    } finally {
      bot.close()
    }
  })

  it("公共账号防环：超过轮次上限的回合标 loop_guard", async () => {
    const { bot } = mkTrajBot()
    try {
      for (let i = 0; i < 6; i++) {
        await bot.orchestrator.safeHandle(msg({ sender: "p_agent9", groupId: GID, text: `@服务经理Bot 播报 ${i}` }))
      }
      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(6)
      expect(lines[0]?.outcome).toBe("replied")
      expect(lines[5]?.outcome).toBe("loop_guard")
      expect(lines[5]?.convKey).toBe(`group_${GID}_p_agent9`)
    } finally {
      bot.close()
    }
  })

  it("同会话忙时新消息：标 queued 并回表情，用户消息进入后续回合合并", async () => {
    let started = false
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const agent: AgentClient = {
      backend: "fake",
      ask: async () => {
        started = true
        await gate
        return agentResult({ text: "慢答案", sessionId: "s1", accepted: true })
      },
      askOnce: async () => agentResult({ text: "qa", sessionId: "r1", accepted: true }),
      hasSession: () => false,
      sessionAge: () => 0,
      dropSession: () => {},
      health: () => true,
      close: () => {},
    }
    const { bot } = mkTrajBot({ agent })
    try {
      const p1 = bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "慢问题甲" }))
      await waitFor(() => started)
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "追加问题乙" }))
      const mid = lastLine(bot.records.trajectory)
      expect(mid.outcome).toBe("queued")
      expect(mid.convKey).toBe(`dm_${ADMIN}`)
      expect(mid.inbound?.text).toBe("追加问题乙")

      release()
      await p1
      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(2)
      // 追加消息的回合先结束（queued 先落盘），原回合随后带合并问题完成
      const slow = lines.find((l) => l.inbound?.text === "慢问题甲")
      expect(slow?.outcome).toBe("replied")
      expect(slow?.outbound?.sent).toBe(true)
    } finally {
      bot.close()
    }
  })
})

describe("trajectory 端到端：回合外推送与降级", () => {
  it("Messenger 回合外推送：群/私聊各生成 kind=push 行（group_/dm_ 前缀，9 位群号）", async () => {
    const { bot } = mkTrajBot()
    try {
      await bot.messenger.sendText("巡检正常", "490481024")
      await bot.messenger.sendText("私信推送", ADMIN)
      const lines = trajLines(bot.records.trajectory)
      expect(lines).toHaveLength(2)
      expect(lines.map((l) => l.kind)).toEqual(["push", "push"])

      const grp = lines[0]!
      expect(grp.turnId).toMatch(/^p_[0-9a-f]{12}$/)
      expect(grp.convKey).toBe("group_490481024")
      expect(grp.groupId).toBe("490481024")
      expect(grp.person).toBe("")
      expect(grp.isPrivate).toBe(false)
      expect(grp.source).toBe("outbound")
      expect(grp.outbound?.text).toBe("巡检正常")
      expect(grp.outbound?.sent).toBe(true)

      const dm = lines[1]!
      expect(dm.convKey).toBe(`dm_${ADMIN}`)
      expect(dm.groupId).toBeUndefined()
      expect(dm.person).toBe(ADMIN)
      expect(dm.isPrivate).toBe(true)
      expect(dm.outbound?.text).toBe("私信推送")
    } finally {
      bot.close()
    }
  })

  it("SMBOT_TRAJECTORY=0 杀开关：不写轨迹，但回复照常送达", async () => {
    const { bot, outbox } = mkTrajBot({ env: { SMBOT_TRAJECTORY: "0" } })
    try {
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "关闭轨迹后提问" }))
      expect(existsSync(bot.records.trajectory)).toBe(false)
      expect(outbox.texts().join("\n")).toContain("默认回答")
    } finally {
      bot.close()
    }
  })

  it("轨迹落盘失败：回复照常送达（写失败非阻塞）", async () => {
    const { bot, outbox } = mkTrajBot()
    try {
      // 用目录占位 trajectory.jsonl，让 appendFileSync 必然失败；chat.jsonl 不受影响。
      mkdirSync(bot.records.trajectory)
      await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "写失败也要回答" }))
      expect(statSync(bot.records.trajectory).isDirectory()).toBe(true)
      expect(outbox.texts().join("\n")).toContain("默认回答")
      expect(readFileSync(bot.records.chat, "utf8")).toContain("写失败也要回答")
    } finally {
      bot.close()
    }
  })
})
