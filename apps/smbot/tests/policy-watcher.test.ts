/**
 * 监听·新策略接线（permission-governance）收尾回归（只覆盖 features/watcher.ts）：
 * - 身份/闸门：旧规则仅 created_by 合格式不视为已核实（无 origin 标记默认停用，不跑模型不投递）；
 *   创建与待确认批复都须 schedule+agent 双能力；撤权后批复不能落库；
 * - 触发：治理态只经已获准的定向群事件触发（触发人须为策略内生效人员，规则闸门须通过）；
 * - 投递：显式 group notify 零帧；逐片 recheck 每次读最新策略（不闭包捕获旧快照，撤权中止后续分片）；
 * - 范围：治理态按人强隔离（只管本人规则）；未接线保持旧语义（旧测试轨兼容）。
 */
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { Messenger, OutboxTransport, type Transport } from "../src/chat/sender.js"
import type { ActionFrame } from "../src/gateway/protocol.js"
import { readAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"
import { WatcherService, WatcherStore, watcherGate, watcherIdentityOf, type Watcher } from "../src/features/watcher.js"
import type { BotDeps, HandlerInput } from "../src/features/context.js"
import { AgentService, AgentSessionStore, FakeAgent } from "../src/agent/index.js"
import { SessionRouter } from "../src/session/router.js"
import { JsonTemplates, PromptStore } from "../src/templates/store.js"
import { REPO_ROOT } from "./helpers.js"

const GID = "1022664912033419453"
const PLAN = { ok: true, label: "提醒", from: [], keywords: ["EA.30"], keywords_any: [], regex: "", instruction: "汇总", confidence: 0.9 }

const ROLE = (over: { name: string; scope?: string; recipients?: string[]; immediate?: boolean; scheduled?: boolean; agent?: boolean; schedule?: boolean }) => ({
  name: over.name,
  push: { scope: over.scope ?? "reply_only", recipients: over.recipients ?? [], immediate: over.immediate ?? false, scheduled: over.scheduled ?? false },
  capabilities: { agent: over.agent ?? false, schedule: over.schedule ?? false, tools: [], workspace: "none", behaviorPrompt: "" },
})

function rawPolicy(over: { people?: Record<string, string> } = {}): Record<string, unknown> {
  return {
    version: 1,
    people: over.people ?? { h00914276: "admin", z00100001: "member", t00100002: "member", v00100003: "viewer", o00100004: "ops", s00100005: "sched" },
    blocked: [],
    roles: {
      guest: ROLE({ name: "游客" }),
      admin: ROLE({ name: "管理员", scope: "selected", recipients: ["h00914276", "z00100001"], immediate: true, scheduled: true, agent: true, schedule: true }),
      member: ROLE({ name: "成员", scope: "self", immediate: true, scheduled: true, agent: true, schedule: true }),
      viewer: ROLE({ name: "观察" }),
      // ops=有 agent 无 schedule；sched=有 schedule 无 agent（两种撤权形态都要拒）
      ops: ROLE({ name: "运维", scope: "self", immediate: true, scheduled: true, agent: true, schedule: false }),
      sched: ROLE({ name: "排程", scope: "self", immediate: true, scheduled: true, agent: false, schedule: true }),
    },
    adminBindings: { "1": "h00914276" },
  }
}

function policyOf(over: { people?: Record<string, string> } = {}): AccessPolicy {
  const p = readAccessPolicy({ access_policy: rawPolicy(over) })
  if (!p) throw new Error("测试策略夹具非法")
  return p
}

const tmp = () => mkdtempSync(path.join(tmpdir(), "smbot-policy-watcher-"))

function makeService(policy: (() => AccessPolicy | null) | null, opts: { legacyAdmin?: boolean; transport?: Transport; chunkChars?: number } = {}) {
  const dir = tmp()
  const agent = new FakeAgent((p) => (p.includes("你是消息监听规则解析器") ? JSON.stringify(PLAN) : "监听结果"))
  const messenger = new Messenger(opts.transport ?? new OutboxTransport(null), {
    chunkGapMs: 0,
    ...(opts.chunkChars ? { chunkChars: opts.chunkChars } : {}),
    ...(policy ? { accessPolicy: policy } : {}),
  })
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
  const store = new WatcherStore(path.join(dir, "watchers.json"))
  return { service: new WatcherService(deps, store), store, dir, agent, messenger }
}

const chatWatcher = (over: Partial<Watcher>): Watcher => ({
  id: "watch_test_1", enabled: true, group_id: GID, from: [], keywords: ["EA.30"], keywords_any: [],
  regex: "", cooldown_sec: 0, action: "agent", instruction: "汇总", label: "提醒", timeout_sec: 60,
  notify: { type: "private", id: "h00914276" }, created_by: "h00914276", origin: "chat",
  ...over,
} as Watcher)

const input = (sender: string, question: string, chatKey = `dm_${sender}`): HandlerInput => ({
  question, context: "", imagePath: "", chatKey, sender,
})

const readWatchers = (file: string): Watcher[] => {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { watchers?: Watcher[] }).watchers ?? []
  } catch {
    return []
  }
}

describe("watcherIdentityOf / watcherGate（纯函数）", () => {
  const policy = policyOf()

  it("旧规则仅 created_by 合格式不视为已核实（no_trusted_marker）", () => {
    expect(watcherIdentityOf({ created_by: "h00914276" }, policy)).toEqual({ owner: null, reason: "no_trusted_marker" })
    expect(watcherIdentityOf({ created_by: "h00914276", origin: "chat" }, policy)).toEqual({ owner: "h00914276", reason: "" })
    expect(watcherIdentityOf({ created_by: "h00914276", origin: "chat" }, null).reason).toBe("owner_not_active")
  })

  it("闸门须 schedule+agent 双能力（缺一即 capability_revoked）", () => {
    expect(watcherGate(policy, chatWatcher({}))).toMatchObject({ allowed: true, owner: "h00914276" })
    expect(watcherGate(policy, chatWatcher({ created_by: "o00100004", notify: { type: "private", id: "o00100004" } }))).toMatchObject({ allowed: false, reason: "capability_revoked" })
    expect(watcherGate(policy, chatWatcher({ created_by: "s00100005", notify: { type: "private", id: "s00100005" } }))).toMatchObject({ allowed: false, reason: "capability_revoked" })
    expect(watcherGate(policy, { created_by: "h00914276" })).toMatchObject({ allowed: false, reason: "no_trusted_marker" })
    expect(watcherGate(null, chatWatcher({})).reason).toBe("owner_not_active")
  })
})

describe("WatcherService.run·新策略接线", () => {
  it("旧规则（无 origin 标记）默认停用：不跑模型、零帧", async () => {
    const f = makeService(() => policyOf())
    const w = chatWatcher({ origin: undefined })
    const r = await f.service.run(w, "z00100001", "EA.30 已发布")
    expect(r.status).toBe("denied")
    expect(f.agent.calls.some((c) => c.kind === "watch")).toBe(false)
    expect((f.messenger.transport as OutboxTransport).frames).toHaveLength(0)
  })

  it("撤权（缺 schedule 或缺 agent）同样停用；能力齐备正常执行并把身份传到 agent 边界", async () => {
    const f = makeService(() => policyOf())
    const noSchedule = await f.service.run(chatWatcher({ created_by: "o00100004", notify: { type: "private", id: "o00100004" } }), "z00100001", "EA.30")
    expect(noSchedule.status).toBe("denied")
    const noAgent = await f.service.run(chatWatcher({ created_by: "s00100005", notify: { type: "private", id: "s00100005" } }), "z00100001", "EA.30")
    expect(noAgent.status).toBe("denied")
    expect(f.agent.calls.some((c) => c.kind === "watch")).toBe(false)

    const ok = await f.service.run(chatWatcher({ created_by: "z00100001", notify: { type: "private", id: "z00100001" } }), "z00100001", "EA.30")
    expect(ok.status).toBe("ok")
    const call = f.agent.calls.find((c) => c.kind === "watch")!
    expect(call.requesterId).toBe("z00100001")
    expect(call.role).toBe("member")
    expect((f.messenger.transport as OutboxTransport).frames.map((x) => x.params.account)).toEqual(["z00100001"])
  })

  it("显式 group notify 零帧（群目标不在可投递范围，模型照跑）", async () => {
    const f = makeService(() => policyOf())
    const r = await f.service.run(chatWatcher({ notify: { type: "group", id: GID } }), "z00100001", "EA.30")
    expect(r.status).toBe("ok")
    expect(f.agent.calls.some((c) => c.kind === "watch")).toBe(true)
    expect((f.messenger.transport as OutboxTransport).frames).toHaveLength(0)
  })

  it("逐片 recheck 读最新策略（不闭包捕获旧快照）：分片等待期撤权即中止后续分片", async () => {
    const frames: ActionFrame[] = []
    let current: AccessPolicy | null = policyOf()
    // 第 1 片发出后把 owner 改挂到「有 agent 无 schedule」的 ops 角色：authorizePush 仍过（immediate self），
    // 但 watcherGate 因缺 schedule 失败——只有读最新策略的 recheck 才能拦住后续分片。
    const transport: Transport = {
      name: "flip",
      send: async (frame) => {
        frames.push(frame)
        if (frames.length === 1) current = policyOf({ people: { h00914276: "ops", z00100001: "member", t00100002: "member", v00100003: "viewer", o00100004: "ops", s00100005: "sched" } })
        return true
      },
    }
    const f = makeService(() => current, { transport, chunkChars: 8 })
    const r = await f.service.run(chatWatcher({}), "z00100001", "EA.30")
    expect(r.status).toBe("ok")
    expect(frames).toHaveLength(1)
    expect(String(frames[0]!.params.text)).toContain("(1/")
  })
})

describe("WatcherService.check·新策略接线", () => {
  it("触发人未在策略生效名单（未获准事件）不触发；合规则触发", async () => {
    const f = makeService(() => policyOf())
    f.store.add(chatWatcher({}))
    expect(f.service.check(GID, "x00999999", "EA.30 已发布")).toHaveLength(0)
    const fired = f.service.check(GID, "z00100001", "EA.30 已发布")
    expect(fired.map((w) => w.id)).toEqual(["watch_test_1"])
    await f.service.idle()
  })

  it("旧规则（无 origin 标记）即使由生效人员触发也不触发（默认停用）", async () => {
    const f = makeService(() => policyOf())
    f.store.add(chatWatcher({ id: "watch_old_1", origin: undefined }))
    expect(f.service.check(GID, "z00100001", "EA.30 已发布")).toHaveLength(0)
  })

  it("未接线（旧测试轨）：旧规则无标记照常触发运行", async () => {
    const f = makeService(null)
    f.store.add(chatWatcher({ id: "watch_old_2", origin: undefined }))
    const fired = f.service.check(GID, "z00100001", "EA.30 已发布")
    expect(fired).toHaveLength(1)
    await f.service.idle()
    expect(f.agent.calls.some((c) => c.kind === "watch")).toBe(true)
  })
})

describe("WatcherService.handle / handleVerdict·新策略接线", () => {
  it("创建须 schedule+agent 双能力；未在生效名单同样拒绝", async () => {
    const f = makeService(() => policyOf())
    const noCap = await f.service.handle(input("o00100004", "/监听 有人说到 EA.30 时提醒我"))
    expect(noCap.answer).toContain("schedule 与 agent 能力")
    const stranger = await f.service.handle(input("x00999999", "/监听 列表"))
    expect(stranger.answer).toContain("未在生效名单")
    const ok = await f.service.handle(input("h00914276", "/监听 列表"))
    expect(ok.answer).toContain("还没有配置监听规则")
  })

  it("创建流程落库带 origin:chat 标记；待确认批复按最新策略复检（撤权后不能落库）", async () => {
    const f = makeService(() => policyOf())
    const preview = await f.service.handle(input("h00914276", "/监听 有人说到 EA.30 时提醒我"))
    expect(preview.answer).toContain("请确认下面的规则")
    const ok = await f.service.handleVerdict("dm_h00914276", "h00914276", "yes", "")
    expect(ok).toContain("✅ 已创建")
    const w = readWatchers(f.store.file)[0]!
    expect(w).toMatchObject({ origin: "chat", created_by: "h00914276", creator_role: "admin" })

    // 创建时能力齐备（成功 stash），批复前撤权（改挂 viewer）→ 待确认复检拒绝落库
    let current: AccessPolicy | null = policyOf()
    const g = makeService(() => current)
    await g.service.handle(input("h00914276", "/监听 有人说到 EA.30 时提醒我"))
    current = policyOf({ people: { h00914276: "viewer", z00100001: "member", t00100002: "member", v00100003: "viewer", o00100004: "ops", s00100005: "sched" } })
    const denied = await g.service.handleVerdict("dm_h00914276", "h00914276", "yes", "")
    expect(denied).toContain("schedule 与 agent 能力")
    expect(readWatchers(g.store.file)).toHaveLength(0)
  })

  it("治理态按人强隔离（只管本人规则）；未接线管理员仍跨人（旧测试轨）", async () => {
    const governed = makeService(() => policyOf())
    governed.store.add(chatWatcher({ id: "watch_mine", created_by: "h00914276" }))
    governed.store.add(chatWatcher({ id: "watch_other", created_by: "z00100001", notify: { type: "private", id: "z00100001" } }))
    const denied = await governed.service.handle(input("h00914276", "/监听删除 watch_other"))
    expect(denied.answer).toContain("未找到监听规则 `watch_other`（或不属于你）")
    const own = await governed.service.handle(input("h00914276", "/监听删除 watch_mine"))
    expect(own.answer).toContain("已删除 `watch_mine`")

    const legacy = makeService(null, { legacyAdmin: true })
    legacy.store.add(chatWatcher({ id: "watch_other2", created_by: "z00100001" }))
    const cross = await legacy.service.handle(input("h00914276", "/监听删除 watch_other2"))
    expect(cross.answer).toContain("已删除 `watch_other2`")
  })
})
