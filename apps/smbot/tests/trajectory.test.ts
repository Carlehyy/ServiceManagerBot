/**
 * 轨迹记录器单测（写侧）：一回合一行、Pi 工具过程、推送行、超时不出「成功」、
 * 脱敏/截断/单行 16KB、写失败非阻塞、关闭开关；
 * ACP 回合只落 Agent 标识（后端 + agentId），远端会话 id 绝不落盘。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AgentClient } from "../src/agent/clients.js"
import { agentResult } from "../src/agent/result.js"
import { AgentService } from "../src/agent/service.js"
import {
  TRAJECTORY_MAX_LINE_BYTES,
  TRAJECTORY_NAME,
  TrajectoryRecorder,
  initTrajectory,
  pushConvKey,
  trajectoryBackend,
  type TurnSeed,
} from "../src/features/trajectory.js"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function mkRec(env: NodeJS.ProcessEnv = {}) {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-traj-"))
  const recordsDir = path.join(baseDir, "data", "smbot-dev", "records")
  const rec = new TrajectoryRecorder({ recordsDir, baseDir, dataMode: "isolated", env })
  const file = path.join(recordsDir, TRAJECTORY_NAME)
  return { rec, baseDir, recordsDir, file }
}

function lines(file: string): Record<string, any>[] {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, any>)
}

function seed(over: Partial<TurnSeed> = {}): TurnSeed {
  return { convKey: "dm_u1", person: "u1", role: "admin", isPrivate: true, inbound: { text: "帮我看看", msgId: "m1" }, ...over }
}

describe("轨迹：回合行与 Pi 工具过程", () => {
  it("一个回合落一行：身份/入站/意图/步骤/出站/耗时，thinking 只留字符数", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn(seed(), async () => {
      rec.noteIntent("qa")
      rec.noteAgentStart({ key: "chat|dm_u1|public|main", kind: "chat" })
      rec.notePiEvent("sess-1", { type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", args: { path: "apps/smbot/src/index.ts" } })
      await sleep(5)
      rec.notePiEvent("sess-1", { type: "tool_execution_end", toolCallId: "c1", toolName: "read_file", result: "export const x = 1", isError: false })
      rec.notePiEvent("sess-1", {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "答案在这里" }, { type: "thinking", thinking: "内部推理" }],
          stopReason: "stop",
          usage: { input: 10, output: 5, totalTokens: 15 },
        },
      })
      rec.noteAgentResult({ backend: "pi", sessionId: "sess-1", accepted: true, durationMs: 12, usage: { input: 10, output: 5, totalTokens: 15 } })
      rec.noteReply("答案在这里", { fromKb: false, sent: true })
    })

    const all = lines(file)
    expect(all).toHaveLength(1)
    const line = all[0]!
    expect(line.kind).toBe("turn")
    expect(String(line.turnId)).toMatch(/^[0-9a-f]{12}$/)
    expect(line.convKey).toBe("dm_u1")
    expect(line.person).toBe("u1")
    expect(line.role).toBe("admin")
    expect(line.isPrivate).toBe(true)
    expect(line.inbound).toMatchObject({ text: "帮我看看", msgId: "m1" })
    expect(line.intent).toBe("qa")
    expect(line.agentBackend).toBe("pi")
    expect(line.agentSessionId).toBe("sess-1")
    expect(line.agentSlot).toBe("pi:chat|dm_u1|public|main")
    expect(line.outcome).toBe("replied")
    expect(line.outbound).toMatchObject({ sent: true, text: "答案在这里" })
    expect(typeof line.durationMs).toBe("number")
    expect(typeof line.ts).toBe("string")
    expect(typeof line.ts_epoch).toBe("number")

    const steps = line.steps as Record<string, any>[]
    expect(steps.map((s) => s.kind)).toEqual(["router", "agent_start", "tool_start", "tool_end", "assistant"])
    const start = steps.find((s) => s.kind === "tool_start")!
    expect(start.tool).toBe("read_file")
    expect(JSON.stringify(start.args)).toContain("index.ts")
    const end = steps.find((s) => s.kind === "tool_end")!
    expect(end.tool).toBe("read_file")
    expect(String(end.result)).toContain("export const x = 1")
    expect(end.isError).toBe(false)
    expect(typeof end.durationMs).toBe("number")
    expect(steps.find((s) => s.kind === "assistant")!.text).toContain("答案在这里")
    // thinking 只统计字符数，绝不落原文
    expect(line.agent.thinkingChars).toBe(4)
    expect(JSON.stringify(line)).not.toContain("内部推理")
    expect(line.agent.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15 })
    expect(line.agent.stopReason).toBe("stop")
    expect(line.agent.durationMs).toBe(12)
  })

  it("回合结束后迟到的 Pi 事件不再补写该回合", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: "k", kind: "chat" })
      rec.noteAgentResult({ backend: "pi", sessionId: "sess-late", accepted: true })
      rec.noteReply("好", { sent: true })
    })
    const before = lines(file)[0]!
    const stepsBefore = (before.steps as unknown[]).length
    rec.notePiEvent("sess-late", { type: "tool_execution_start", toolCallId: "c9", toolName: "bash", args: { cmd: "ls" } })
    rec.notePiEvent("sess-late", { type: "tool_execution_end", toolCallId: "c9", toolName: "bash", result: "out" })
    const after = lines(file)
    expect(after).toHaveLength(1)
    expect((after[0]!.steps as unknown[]).length).toBe(stepsBefore)
  })

  it("工具报错照实记 isError，回合异常记 failed 并保留异常信息", async () => {
    const { rec, file } = mkRec()
    await expect(
      rec.withTurn(seed(), async () => {
        rec.notePiEvent("s2", { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { cmd: "false" } })
        rec.notePiEvent("s2", { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: "exit 1", isError: true })
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    const line = lines(file)[0]!
    expect(line.outcome).toBe("failed")
    expect(String(line.error)).toContain("boom")
    expect((line.steps as Record<string, any>[]).find((s) => s.kind === "tool_end")!.isError).toBe(true)
  })

  it("Pi 超时：标 timedOut，且即便已发送回复也不写成功", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: "k" })
      rec.noteAgentResult({ backend: "pi", sessionId: "s3", accepted: true, error: "timeout", durationMs: 60000 })
      rec.noteReply("（超时，请稍后重试）", { sent: true })
    })
    const line = lines(file)[0]!
    expect(line.agent.timedOut).toBe(true)
    expect(line.outcome).toBe("failed")
    expect(line.outbound.sent).toBe(true)
  })

  it("runId/chatKey 可在回合内回填", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn(seed(), async () => {
      const st = rec.current()!
      st.runId = "abc123def456"
      st.chatKey = "chat|dm_u1|public|main"
      rec.noteReply("好", { sent: true })
    })
    const line = lines(file)[0]!
    expect(line.runId).toBe("abc123def456")
    expect(line.chatKey).toBe("chat|dm_u1|public|main")
  })
})

describe("轨迹：推送行（回合外）", () => {
  it("pushConvKey：9 位群号按群、工号按私聊、空目标兜底", () => {
    expect(pushConvKey("490481024")).toBe("group_490481024")
    expect(pushConvKey("1022664912033419453")).toBe("group_1022664912033419453")
    expect(pushConvKey("h00914276")).toBe("dm_h00914276")
    expect(pushConvKey("z00100001")).toBe("dm_z00100001")
    expect(pushConvKey("")).toBe("dm_unknown")
  })

  it("群推送/私聊推送各落一行 kind=push，字段区分群与私聊", async () => {
    const { rec, file } = mkRec()
    rec.recordPush({ convKey: pushConvKey("490481024"), groupId: "490481024", text: "巡检正常", sent: true })
    rec.recordPush({ convKey: pushConvKey("h00914276"), person: "h00914276", text: "私信推送", sent: false, error: "send_failed", source: "http_send" })
    const all = lines(file)
    expect(all).toHaveLength(2)
    const [push, dm] = all
    expect(push!.kind).toBe("push")
    expect(String(push!.turnId)).toMatch(/^p_[0-9a-f]{12}$/)
    expect(push!.convKey).toBe("group_490481024")
    expect(push!.groupId).toBe("490481024")
    expect(push!.person).toBe("")
    expect(push!.isPrivate).toBe(false)
    expect(push!.outbound).toMatchObject({ sent: true, text: "巡检正常" })
    expect(push!.source).toBe("outbound")
    expect(dm!.convKey).toBe("dm_h00914276")
    expect(dm!.person).toBe("h00914276")
    expect(dm!.groupId).toBeUndefined()
    expect(dm!.isPrivate).toBe(true)
    expect(dm!.source).toBe("http_send")
    expect(dm!.outbound).toMatchObject({ sent: false, error: "send_failed" })
  })
})

describe("轨迹：回合身份字段（私聊/群聊）", () => {
  it("私聊 seed：role/person/groupId/convKey/isPrivate 正确", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn({ convKey: "dm_h00914276", person: "h00914276", role: "admin", isPrivate: true }, async () => {
      rec.noteReply("好", { sent: true })
    })
    const line = lines(file)[0]!
    expect(line.convKey).toBe("dm_h00914276")
    expect(line.person).toBe("h00914276")
    expect(line.role).toBe("admin")
    expect(line.groupId).toBeUndefined()
    expect(line.isPrivate).toBe(true)
  })

  it("群聊 seed：带 groupId、isPrivate=false、role=team", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn(
      { convKey: "group_490481024_t00100002", person: "t00100002", groupId: "490481024", role: "team", isPrivate: false },
      async () => {
        rec.noteReply("待归类", { sent: true })
      },
    )
    const line = lines(file)[0]!
    expect(line.convKey).toBe("group_490481024_t00100002")
    expect(line.person).toBe("t00100002")
    expect(line.groupId).toBe("490481024")
    expect(line.role).toBe("team")
    expect(line.isPrivate).toBe(false)
  })
})

describe("轨迹：出站去重（正文 vs 分片）", () => {
  it("单条发送 + 全文 → 正文保留、replies 不重复保留", async () => {
    const { rec, file } = mkRec()
    const full = "🤖【服务经理Bot】\n最终答案"
    await rec.withTurn(seed(), async () => {
      rec.noteReply(full, { chunk: true, sent: true, via: "userReply" })
      rec.noteReply(full, { fromKb: false, sent: true })
    })
    const line = lines(file)[0]!
    expect(line.outbound.text).toBe(full)
    expect(line.outbound.replies ?? []).toEqual([])
    expect(line.outbound.sent).toBe(true)
  })

  it("分片两次 + 全文 → replies 保留两片，正文为全文", async () => {
    const { rec, file } = mkRec()
    await rec.withTurn(seed(), async () => {
      rec.noteReply("第一片", { chunk: true, sent: true })
      rec.noteReply("第二片", { chunk: true, sent: true })
      rec.noteReply("第一片第二片", { sent: true })
    })
    const line = lines(file)[0]!
    expect(line.outbound.text).toBe("第一片第二片")
    expect(line.outbound.replies).toEqual(["第一片", "第二片"])
  })
})

describe("轨迹：脱敏、截断与非阻塞", () => {
  it("secrets 打码、超长正文/结果裁剪，单行不超过 16KB 且可解析", async () => {
    const { rec, file } = mkRec()
    const long = "x".repeat(20000)
    await rec.withTurn(
      seed({ inbound: { text: `key sk-abcdefghijklmnop password: hunter2 ${long}`, msgId: "m2" } }),
      async () => {
        rec.notePiEvent("s9", { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { cmd: long } })
        rec.notePiEvent("s9", { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: long, isError: true })
        rec.noteReply(long, { sent: true })
      },
    )
    const raw = readFileSync(file, "utf8").trim()
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(TRAJECTORY_MAX_LINE_BYTES)
    const line = JSON.parse(raw) as Record<string, any>
    expect(String(line.inbound.text)).toContain("（敏感内容已打码）")
    expect(String(line.inbound.text)).not.toContain("sk-abcdefghijklmnop")
    expect(String(line.inbound.text)).not.toContain("hunter2")
    expect(String(line.inbound.text).length).toBeLessThanOrEqual(2000 + "…(截断)".length)
    const steps = line.steps as Record<string, any>[]
    expect(steps.length).toBeLessThanOrEqual(40)
    for (const s of steps) {
      if (s.args) expect(String(s.args).length).toBeLessThanOrEqual(300 + "…(截断)".length)
      if (s.result) expect(String(s.result).length).toBeLessThanOrEqual(300 + "…(截断)".length)
    }
  })

  it("写盘失败不影响回合结果（非阻塞），只留日志", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-traj-bad-"))
    const blocker = path.join(baseDir, "blocker")
    writeFileSync(blocker, "x", "utf8")
    const rec = new TrajectoryRecorder({ recordsDir: path.join(blocker, "records"), baseDir, dataMode: "isolated" })
    const out = await rec.withTurn(seed(), async () => {
      rec.noteReply("照常回复", { sent: true })
      return 42
    })
    expect(out).toBe(42)
    expect(existsSync(path.join(blocker, "records"))).toBe(false)
  })

  it("SMBOT_TRAJECTORY=0 关闭写盘；close() 后不再写", async () => {
    const off = mkRec({ SMBOT_TRAJECTORY: "0" })
    await off.rec.withTurn(seed(), async () => {
      off.rec.noteReply("x", { sent: true })
    })
    expect(existsSync(off.file)).toBe(false)

    const on = mkRec()
    await on.rec.withTurn(seed(), async () => {
      on.rec.noteReply("x", { sent: true })
    })
    expect(lines(on.file)).toHaveLength(1)
    on.rec.close()
    on.rec.recordPush({ convKey: "dm_u1", person: "u1", text: "关闭后", sent: true })
    await on.rec.withTurn(seed(), async () => {
      on.rec.noteReply("y", { sent: true })
    })
    expect(lines(on.file)).toHaveLength(1)
  })
})

describe("轨迹：ACP 回合的 Agent 标识（写侧）", () => {
  const SLOT = "chat|dm_u1|public|main"
  /** 远端 agent 的会话 id：合成值，任何一行落盘文本里都不得出现。 */
  const REMOTE = "remote-acp-session-7f3a9c"
  const dirs: string[] = []

  function mkAcpRec() {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-traj-acp-"))
    dirs.push(baseDir)
    const recordsDir = path.join(baseDir, "data", "smbot-dev", "records")
    const rec = new TrajectoryRecorder({ recordsDir, baseDir, dataMode: "isolated" })
    return { rec, file: path.join(recordsDir, TRAJECTORY_NAME) }
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const stepsOf = (line: Record<string, any>): Record<string, any>[] => (line.steps as Record<string, any>[] | undefined) ?? []
  const rawOf = (file: string): string => readFileSync(file, "utf8")

  it("trajectoryBackend：ACP 映射为 acp（大小写不敏感），Pi 口径不变", () => {
    expect(trajectoryBackend("acp")).toBe("acp")
    expect(trajectoryBackend("ACP")).toBe("acp")
    expect(trajectoryBackend("pi")).toBe("pi")
    expect(trajectoryBackend("")).toBeUndefined()
  })

  it("ACP 回合：后端记 acp、带 agentId 与 acp: 槽位；远端会话 id 不进行级 agentSessionId", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: SLOT, kind: "chat" })
      rec.noteAgentResult({ backend: "acp", agentId: "writer", sessionId: REMOTE, accepted: true, durationMs: 20 })
      rec.noteReply("已改好", { sent: true })
    })

    const all = lines(file)
    expect(all).toHaveLength(1)
    const line = all[0]!
    expect(line.agentBackend).toBe("acp")
    expect(line.agentId).toBe("writer")
    expect(line.agentSlot).toBe(`acp:${SLOT}`)
    expect(line.sceneKey).toBe(SLOT)
    expect(line.agent).toMatchObject({ accepted: true, durationMs: 20 })
    expect(line.outcome).toBe("replied")
    // 行级不出现远端会话 id（连键都不写），整份落盘文本里也没有
    expect(line).not.toHaveProperty("agentSessionId")
    expect(rawOf(file)).not.toContain(REMOTE)
  })

  it("ACP 回合里带远端会话 id 的事件：工具步骤照记，步骤 sessionId 不落盘", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: SLOT, kind: "chat" })
      // 结果返回前到达的事件（此时回合还没标后端）
      rec.notePiEvent(REMOTE, { type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", args: { path: "a.ts" } })
      rec.notePiEvent(REMOTE, { type: "tool_execution_end", toolCallId: "c1", toolName: "read_file", result: "ok" })
      rec.noteAgentResult({ backend: "acp", agentId: "writer", sessionId: REMOTE, accepted: true })
      // 结果返回后到达的事件
      rec.notePiEvent(REMOTE, { type: "tool_execution_start", toolCallId: "c2", toolName: "edit_file", args: { path: "b.ts" } })
      rec.notePiEvent(REMOTE, { type: "agent_end" })
    })

    const steps = stepsOf(lines(file)[0]!)
    expect(steps.map((s) => s.kind)).toEqual(["agent_start", "tool_start", "tool_end", "tool_start", "agent_end"])
    expect(steps.find((s) => s.kind === "tool_start" && s.tool === "edit_file")).toBeDefined()
    for (const step of steps) expect(step).not.toHaveProperty("sessionId")
    expect(rawOf(file)).not.toContain(REMOTE)
  })

  it("同一回合先 Pi（路由）后 ACP：整行按 ACP 落盘，不带任何会话 id", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteIntent("qa")
      rec.noteAgentStart({ key: "once", kind: "router" })
      rec.noteAgentResult({ backend: "pi", sessionId: "pi-router-1", accepted: true })
      rec.noteAgentStart({ key: SLOT, kind: "chat" })
      rec.noteAgentResult({ backend: "acp", agentId: "writer", sessionId: REMOTE, accepted: true })
      rec.noteReply("已改好", { sent: true })
    })

    const line = lines(file)[0]!
    expect(line.agentBackend).toBe("acp")
    expect(line.agentId).toBe("writer")
    expect(line.agentSlot).toBe(`acp:${SLOT}`)
    expect(line).not.toHaveProperty("agentSessionId")
    const raw = rawOf(file)
    expect(raw).not.toContain(REMOTE)
    // 这一行是 ACP 回合：更早的 Pi 路由会话 id 也不留在这一行（纯 Pi 回合不受影响，见下一条）
    expect(raw).not.toContain("pi-router-1")
    for (const step of stepsOf(line)) expect(step).not.toHaveProperty("sessionId")
    expect(stepsOf(line).map((s) => s.kind)).toEqual(["router", "agent_start", "agent_start"])
  })

  it("同一回合先 ACP 后 Pi：整行回到 Pi，保留 Pi 会话 id，不带 agentId 与远端会话 id", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: "once", kind: "router" })
      rec.noteAgentResult({ backend: "acp", agentId: "writer", sessionId: REMOTE, accepted: true })
      rec.noteAgentStart({ key: SLOT, kind: "chat" })
      rec.notePiEvent("pi-sess-9", { type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", args: {} })
      rec.noteAgentResult({ backend: "pi", sessionId: "pi-sess-9", accepted: true })
    })

    const line = lines(file)[0]!
    expect(line.agentBackend).toBe("pi")
    expect(line).not.toHaveProperty("agentId")
    expect(line.agentSlot).toBe(`pi:${SLOT}`)
    expect(line.agentSessionId).toBe("pi-sess-9")
    expect(stepsOf(line).find((s) => s.kind === "tool_start")!.sessionId).toBe("pi-sess-9")
    const raw = rawOf(file)
    expect(raw).not.toContain(REMOTE)
    expect(raw).not.toContain("writer")
  })

  it("ACP 结果没带 Agent ID：后端仍记 acp，会话 id 依旧不落盘", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: SLOT, kind: "chat" })
      rec.noteAgentResult({ backend: "acp", sessionId: REMOTE, accepted: false, error: "acp_unavailable" })
    })

    const line = lines(file)[0]!
    expect(line.agentBackend).toBe("acp")
    expect(line).not.toHaveProperty("agentId")
    expect(line.agentSlot).toBe(`acp:${SLOT}`)
    expect(line.agent).toMatchObject({ error: "acp_unavailable" })
    expect(line.outcome).toBe("failed")
    expect(rawOf(file)).not.toContain(REMOTE)
  })

  it("带 Agent ID 的结果一律按 ACP 落盘（后端缺失或标成其它后端也一样）", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentResult({ agentId: "writer", sessionId: REMOTE, accepted: true })
    })
    await rec.withTurn(seed(), async () => {
      rec.noteAgentResult({ backend: "pi", agentId: "writer", sessionId: REMOTE, accepted: true })
    })

    const all = lines(file)
    expect(all).toHaveLength(2)
    for (const line of all) {
      expect(line.agentBackend).toBe("acp")
      expect(line.agentId).toBe("writer")
      expect(line).not.toHaveProperty("agentSessionId")
    }
    expect(rawOf(file)).not.toContain(REMOTE)
  })

  it("Pi 回合照旧：行级与工具步骤都保留 Pi 会话 id，不带 agentId", async () => {
    const { rec, file } = mkAcpRec()
    await rec.withTurn(seed(), async () => {
      rec.noteAgentStart({ key: SLOT, kind: "chat" })
      rec.notePiEvent("pi-sess-1", { type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", args: { path: "a.ts" } })
      rec.notePiEvent("pi-sess-1", { type: "tool_execution_end", toolCallId: "c1", toolName: "read_file", result: "ok" })
      rec.noteAgentResult({ backend: "pi", sessionId: "pi-sess-1", accepted: true })
    })

    const line = lines(file)[0]!
    expect(line.agentBackend).toBe("pi")
    expect(line).not.toHaveProperty("agentId")
    expect(line.agentSlot).toBe(`pi:${SLOT}`)
    expect(line.agentSessionId).toBe("pi-sess-1")
    const tools = stepsOf(line).filter((s) => s.kind.startsWith("tool_"))
    expect(tools).toHaveLength(2)
    for (const step of tools) expect(step.sessionId).toBe("pi-sess-1")
  })

  it("回合外推送：agentBackend=acp 原样映射，推送行不带会话 id", () => {
    const { rec, file } = mkAcpRec()
    rec.recordPush({ convKey: "dm_u1", person: "u1", text: "巡检正常", sent: true, agentBackend: "acp" })

    const line = lines(file)[0]!
    expect(line.kind).toBe("push")
    expect(line.agentBackend).toBe("acp")
    expect(line).not.toHaveProperty("agentSessionId")
  })

  it("经 AgentService 的真实调用形态：ACP 结果的远端会话 id 不进轨迹", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-traj-acp-svc-"))
    dirs.push(baseDir)
    const recordsDir = path.join(baseDir, "data", "smbot-dev", "records")
    const file = path.join(recordsDir, TRAJECTORY_NAME)
    const rec = initTrajectory({ recordsDir, baseDir, dataMode: "isolated" })
    try {
      const agent: AgentClient = {
        backend: "pi",
        // 路由调用仍走 Pi（结果不带 meta.backend，由 AgentService 回退到 agent.backend）
        askOnce: async () => agentResult({ text: "qa", sessionId: "pi-router-1", accepted: true }),
        // 业务调用被路由到本机 ACP：结果带 backend / agentId 与远端会话 id
        ask: async () => agentResult({ text: "已改好", sessionId: REMOTE, accepted: true, meta: { backend: "acp", agentId: "writer" } }),
        hasSession: () => false,
        sessionAge: () => 0,
        dropSession: () => {},
        health: () => true,
        close: () => {},
      }
      const service = new AgentService(agent)
      await rec.withTurn(seed(), async () => {
        await service.askOnce("分类")
        await service.ask("帮我改一下", SLOT, { timeoutSec: 5 })
      })

      const all = lines(file)
      expect(all).toHaveLength(1)
      expect(all[0]).toMatchObject({ agentBackend: "acp", agentId: "writer", agentSlot: `acp:${SLOT}` })
      const raw = rawOf(file)
      expect(raw).not.toContain(REMOTE)
      expect(raw).not.toContain("pi-router-1")
    } finally {
      rec.close()
    }
  })
})
