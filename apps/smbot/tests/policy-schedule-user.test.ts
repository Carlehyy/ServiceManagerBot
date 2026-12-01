/**
 * 聊天侧定时任务·新策略接线（permission-governance）专用测试：
 * - 权限：/定时 需要 capabilities.schedule（不按旧名单判管理员）；
 * - 收件人筛选：预览逐人提示越权；创建只写入允许的收件人（origin:"chat" 结构化字段）；
 *   声明收件人全部越权时拒绝创建；
 * - 群通知预检提示（新策略下群结果不投递）。
 * 直接构造带 accessPolicy 的 Messenger（不经过装配），其余依赖用真实组件 + FakeAgent。
 */
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { readAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"
import { ScheduleService, UserTaskStore } from "../src/features/schedule-user.js"
import type { BotDeps, HandlerInput } from "../src/features/context.js"
import { AgentService, AgentSessionStore, FakeAgent } from "../src/agent/index.js"
import { SessionRouter } from "../src/session/router.js"
import { JsonTemplates, PromptStore } from "../src/templates/store.js"
import { REPO_ROOT } from "./helpers.js"

const ROLE = (over: { name: string; scope?: string; recipients?: string[]; immediate?: boolean; scheduled?: boolean; agent?: boolean; schedule?: boolean }) => ({
  name: over.name,
  push: { scope: over.scope ?? "reply_only", recipients: over.recipients ?? [], immediate: over.immediate ?? false, scheduled: over.scheduled ?? false },
  capabilities: { agent: over.agent ?? false, schedule: over.schedule ?? false, tools: [], workspace: "none", behaviorPrompt: "" },
})

function policyOf(over: { people?: Record<string, string>; adminRecipients?: string[] } = {}): AccessPolicy {
  const raw = {
    version: 1,
    people: over.people ?? { h00914276: "admin", z00100001: "member", t00100002: "member", v00100003: "viewer" },
    blocked: [],
    roles: {
      guest: ROLE({ name: "游客" }),
      admin: ROLE({ name: "管理员", scope: "selected", recipients: over.adminRecipients ?? ["h00914276", "z00100001"], immediate: true, scheduled: true, agent: true, schedule: true }),
      member: ROLE({ name: "成员", scope: "self", immediate: true, scheduled: true, agent: true, schedule: true }),
      viewer: ROLE({ name: "观察" }),
    },
    adminBindings: { "1": "h00914276" },
  }
  const p = readAccessPolicy({ access_policy: raw })
  if (!p) throw new Error("测试策略夹具非法")
  return p
}

interface Fixture {
  service: ScheduleService
  tasksFile: string
  setInstruction: (instruction: string) => void
}

function makeService(policy: (() => AccessPolicy | null) | null, opts: { legacyAdmin?: boolean } = {}): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-policy-chat-"))
  let instruction = "汇总昨日告警"
  const agent = new FakeAgent((p) => (p.includes("定时任务解析器") ? JSON.stringify({ ok: true, label: "早报", cron: "0 9 * * *", instruction, confidence: 0.9 }) : "结果"))
  // policy 为 null 表示完全不接线（旧独立单测）：不传 accessPolicy 选项
  const messenger = new Messenger(new OutboxTransport(null), { chunkGapMs: 0, ...(policy ? { accessPolicy: policy } : {}) })
  const deps = {
    baseDir: dir,
    live: (k: string, def: unknown) => (k === "admin_acct" && opts.legacyAdmin ? "h00914276" : def),
    prompts: new PromptStore(path.join(REPO_ROOT, "prompts")),
    templates: new JsonTemplates(path.join(REPO_ROOT, "templates")),
    agent: new AgentService(agent, 600),
    store: new AgentSessionStore(null),
    router: new SessionRouter(new AgentSessionStore(null)),
    messenger,
    sendMsgPath: "",
  } as BotDeps
  const tasksFile = path.join(dir, "tasks_user.json")
  return {
    service: new ScheduleService(deps, new UserTaskStore(tasksFile), path.join(dir, "state.json")),
    tasksFile,
    setInstruction: (v: string) => { instruction = v },
  }
}

const input = (sender: string, question: string, chatKey = `dm_${sender}`): HandlerInput => ({
  question, context: "", imagePath: "", chatKey, sender,
})

const readTasks = (file: string): Array<Record<string, unknown>> => {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { tasks?: Array<Record<string, unknown>> }).tasks ?? []
  } catch {
    return []
  }
}

describe("聊天 /定时·新策略接线", () => {
  it("权限：无 schedule 能力/不在生效名单 → 拒绝；admin（schedule）可列出", async () => {
    const f = makeService(() => policyOf())
    const denied = await f.service.handle(input("v00100003", "/定时 列表"))
    expect(denied.answer).toContain("schedule 能力")
    const stranger = await f.service.handle(input("x00999999", "/定时 列表"))
    expect(stranger.answer).toContain("未在生效名单")
    const ok = await f.service.handle(input("h00914276", "/定时 列表"))
    expect(ok.answer).toContain("还没有定时任务")
  })

  it("预览逐人筛选：允许的照常展示，越权收件人逐人 ⚠️（带原因）；群接收提示新策略下不投递", async () => {
    const f = makeService(() => policyOf())
    f.setInstruction("汇总昨日告警\n收件人：h00914276,t00100002")
    const res = await f.service.handle(input("h00914276", "/定时 每天9点汇总昨日告警"))
    expect(res.answer).toContain("执行成功后私聊 h00914276（共 1 人）")
    expect(res.answer).toContain("⚠️ 收件人 t00100002 不在当前授权投递范围（recipient_out_of_scope），不会收到结果")

    f.setInstruction("汇总昨日告警")
    const group = await f.service.handle(input("h00914276", "/定时 每天9点汇总昨日告警", "group_1022664912033419453_h00914276"))
    expect(group.answer).toContain("⚠️ 新策略下定时结果不再投递到群")
  })

  it("创建只写入允许的收件人（origin=chat、结构化 recipients），并提示被筛掉的收件人", async () => {
    const f = makeService(() => policyOf())
    f.setInstruction("汇总昨日告警\n收件人：h00914276,t00100002")
    await f.service.handle(input("h00914276", "/定时 每天9点汇总昨日告警"))
    const out = await f.service.handleVerdict("dm_h00914276", "h00914276", "yes", "")
    expect(out).toContain("✅ 已创建")
    expect(out).toContain("未写入任务：t00100002")
    const task = readTasks(f.tasksFile)[0]!
    expect(task).toMatchObject({ origin: "chat", created_by: "h00914276", creator_role: "admin", notify_on: "never", recipients: ["h00914276"] })
  })

  it("声明收件人全部越权：拒绝创建（不落库）", async () => {
    const f = makeService(() => policyOf())
    f.setInstruction("汇总昨日告警\n收件人：t00100002")
    await f.service.handle(input("h00914276", "/定时 每天9点汇总昨日告警"))
    const out = await f.service.handleVerdict("dm_h00914276", "h00914276", "yes", "")
    expect(out).toContain("未创建任务")
    expect(out).toContain("t00100002（recipient_out_of_scope）")
    expect(readTasks(f.tasksFile)).toHaveLength(0)
  })

  it("成员（self）：可发给自己；发他人被筛掉", async () => {
    const f = makeService(() => policyOf())
    f.setInstruction("汇总\n收件人：z00100001,t00100002")
    const res = await f.service.handle(input("z00100001", "/定时 每天9点汇总"))
    expect(res.answer).toContain("执行成功后私聊 z00100001（共 1 人）")
    expect(res.answer).toContain("t00100002 不在当前授权投递范围")
  })

  it("未接线（旧独立单测）：不筛收件人；管理员按旧名单（admin_acct）判定", async () => {
    const f = makeService(null, { legacyAdmin: true })
    f.setInstruction("汇总\n收件人：h00914276,t00100002")
    const res = await f.service.handle(input("h00914276", "/定时 每天9点汇总"))
    expect(res.answer).toContain("执行成功后私聊 h00914276、t00100002（共 2 人）")
    expect(res.answer).not.toContain("不在当前授权投递范围")
    const denied = await f.service.handle(input("z00100001", "/定时 列表"))
    expect(denied.answer).toContain("仅管理员可创建/管理")
    const ok = await f.service.handle(input("h00914276", "/定时 列表"))
    expect(ok.answer).toContain("还没有定时任务")
  })
})
