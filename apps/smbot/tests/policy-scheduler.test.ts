/**
 * TaskRunner 新策略接线（permission-governance）专用测试：
 * - 身份闸门：旧任务仅 created_by 合格式不视为已核实（默认暂停）；chat/admin 创建标记；
 *   admin 任务执行前核对 webOperatorId 当前绑定仍等于 owner；
 * - 能力闸门：schedule/agent 能力缺失暂停；重试前逐次复检；受控内置无通知动作无身份可跑；
 * - 受控投递：结构化 recipients 优先、兼容「收件人：」行仍在策略内逐个校验；
 *   任务执行期间被删除不沿用旧收件名单；撤权/越权收件人零帧且记 denied+原因；
 * - makeAgentAction：owner+任务身份强隔离 Agent 槽（不信任 chat_key/存量角色快照）。
 */
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { readAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"
import { gateTask, taskIdentityOf, TaskRunner, SAFE_BUILTIN_ACTIONS } from "../src/features/scheduler.js"
import { screenRecipientsByPolicy } from "../src/features/schedule-recipients.js"
import { readSchedulerRuns } from "../src/features/scheduler-runs.js"
import { makeAgentAction } from "../src/features/schedule-user.js"
import { AgentService, AgentSessionStore, FakeAgent } from "../src/agent/index.js"
import { SessionRouter } from "../src/session/router.js"
import { JsonTemplates, PromptStore } from "../src/templates/store.js"
import type { BotDeps } from "../src/features/context.js"
import { REPO_ROOT } from "./helpers.js"

const ROLE = (over: { name: string; scope?: string; recipients?: string[]; immediate?: boolean; scheduled?: boolean; agent?: boolean; schedule?: boolean; tools?: string[]; workspace?: string }) => ({
  name: over.name,
  push: { scope: over.scope ?? "reply_only", recipients: over.recipients ?? [], immediate: over.immediate ?? false, scheduled: over.scheduled ?? false },
  capabilities: { agent: over.agent ?? false, schedule: over.schedule ?? false, tools: over.tools ?? [], workspace: over.workspace ?? "none", behaviorPrompt: "" },
})

/** 策略夹具：admin（h00914276）selected 可 push 到 h00914276/z00100001；
 * member（z00100001/t00100002）self；viewer（v00100003）全关；ops（o00100004）只缺 agent。 */
function rawPolicy(over: { people?: Record<string, string>; adminRecipients?: string[]; adminBindings?: Record<string, string> } = {}): Record<string, unknown> {
  return {
    version: 1,
    people: over.people ?? { h00914276: "admin", z00100001: "member", t00100002: "member", v00100003: "viewer", o00100004: "ops" },
    blocked: [],
    roles: {
      guest: ROLE({ name: "游客" }),
      admin: ROLE({ name: "管理员", scope: "selected", recipients: over.adminRecipients ?? ["h00914276", "z00100001"], immediate: true, scheduled: true, agent: true, schedule: true, tools: ["read"], workspace: "read" }),
      member: ROLE({ name: "成员", scope: "self", immediate: true, scheduled: true, agent: true, schedule: true }),
      viewer: ROLE({ name: "观察" }),
      ops: ROLE({ name: "运维", scope: "self", immediate: true, scheduled: true, agent: false, schedule: true }),
    },
    adminBindings: over.adminBindings ?? { "1": "h00914276", "2": "z00100001" },
  }
}

function policyOf(raw: Record<string, unknown>): AccessPolicy {
  const p = readAccessPolicy({ access_policy: raw })
  if (!p) throw new Error("测试策略夹具非法")
  return p
}

const tmp = () => mkdtempSync(path.join(tmpdir(), "smbot-policy-sched-"))

const T = (p: Record<string, unknown>) => ({
  id: "t1", cron: "0 9 * * *", action: "agent", enabled: true, send_via: "bot",
  receiver: { type: "private", id: "h00914276" }, params: {}, catchup: false, catchup_window_sec: 3600,
  timeout_sec: 60, retries: 0, notify_on: "never", raw_notify: false,
  instruction: "汇总", chat_key: "hand-filled", created_by: "h00914276", created_at: "", label: "任务",
  ...p,
})

function makeRunner(
  tasks: Array<Record<string, unknown>>,
  actions: Record<string, (kw: Record<string, unknown>) => string | Promise<string>>,
  policy: () => AccessPolicy | null,
  opts: { file?: string } = {},
) {
  const dir = tmp()
  const f = opts.file ?? path.join(dir, "tasks_user.json")
  writeFileSync(f, JSON.stringify({ timezone: "Asia/Shanghai", tick_sec: 30, tasks }, null, 2), "utf8")
  const outbox = new OutboxTransport(null)
  const runsPath = path.join(dir, "runs.jsonl")
  const r = new TaskRunner({
    taskFiles: [f], watchFiles: [f], statePath: path.join(dir, "state.json"), runsPath,
    actions, messenger: new Messenger(outbox, { chunkGapMs: 0, accessPolicy: policy }),
    accessPolicy: policy,
    now: () => new Date("2026-12-01T01:00:00Z"), sleep: async () => {},
  })
  return { r, outbox, dir, f, runsPath }
}

const lastRun = async (runsPath: string) => (await readSchedulerRuns(runsPath, { limit: 1 }))[0]!

describe("taskIdentityOf / gateTask（纯函数）", () => {
  const policy = policyOf(rawPolicy())

  it("旧任务仅 created_by 合格式不视为已核实（no_trusted_marker → 暂停）", () => {
    expect(taskIdentityOf({ created_by: "h00914276" }, policy)).toEqual({ owner: null, reason: "no_trusted_marker", origin: "unknown" })
    expect(taskIdentityOf({ created_by: "h00914276", origin: "chat" }, policy)).toEqual({ owner: "h00914276", reason: "", origin: "chat" })
  })

  it("admin 任务核对 webOperatorId 当前绑定仍等于 owner（解绑/换绑即 operator_binding_changed）", () => {
    expect(taskIdentityOf({ created_by: "z00100001", origin: "admin", webOperatorId: 2 }, policy)).toEqual({ owner: "z00100001", reason: "", origin: "admin" })
    expect(taskIdentityOf({ created_by: "z00100001", origin: "admin", webOperatorId: 3 }, policy).reason).toBe("operator_binding_changed")
    expect(taskIdentityOf({ created_by: "z00100001", origin: "admin", webOperatorId: 1 }, policy).reason).toBe("operator_binding_changed")
    expect(taskIdentityOf({ created_by: "h00914276", origin: "chat" }, null).reason).toBe("owner_not_active")
  })

  it("gateTask：非内置动作要求可信身份 + schedule；agent 动作另要求 agent；受控内置动作无身份可跑", () => {
    expect(gateTask(policy, { action: "agent", created_by: "h00914276" })).toMatchObject({ allowed: false, pauseStatus: "skipped_owner" })
    expect(gateTask(policy, { action: "agent", origin: "chat", created_by: "v00100003" })).toMatchObject({ allowed: false, pauseStatus: "skipped_denied" })
    expect(gateTask(policy, { action: "agent", origin: "chat", created_by: "o00100004" })).toMatchObject({ allowed: false, pauseStatus: "skipped_denied" })
    expect(gateTask(policy, { action: "agent", origin: "chat", created_by: "h00914276" })).toMatchObject({ allowed: true, owner: "h00914276" })
    expect(gateTask(policy, { action: "faq_merge", created_by: "" })).toMatchObject({ allowed: true, owner: null })
    expect(SAFE_BUILTIN_ACTIONS.has("faq_merge")).toBe(true)
  })
})

describe("TaskRunner·新策略接线", () => {
  it("旧任务（无创建标记）默认暂停：不跑动作、零帧、执行记录 skipped_owner", async () => {
    let invoked = 0
    const { r, outbox, runsPath } = makeRunner([T({ id: "old-1" })], { agent: () => { invoked++; return "结果" } }, () => policyOf(rawPolicy()))
    await r.runTask(r.tasks[0]!)
    expect(invoked).toBe(0)
    expect(outbox.frames).toHaveLength(0)
    const rec = await lastRun(runsPath)
    expect(rec).toMatchObject({ task_id: "old-1", status: "skipped_owner", attempts: 0, delivery_status: "none", recipients: [] })
    expect(rec.result).toContain("no_trusted_marker")
  })

  it("chat 标记任务：可信 owner（schedule+agent）正常执行，结构化收件人经 push 投递", async () => {
    const kwargs: Array<Record<string, unknown>> = []
    const { r, outbox, runsPath } = makeRunner(
      [T({ id: "chat-ok", origin: "chat", recipients: ["h00914276", "z00100001"], instruction: "汇总\n收件人：h00914276,z00100001" })],
      { agent: (kw) => { kwargs.push(kw); return "结果全文" } },
      () => policyOf(rawPolicy()),
    )
    await r.runTask(r.tasks[0]!)
    expect(outbox.frames.map((f) => f.params.account)).toEqual(["h00914276", "z00100001"])
    // kwargs 契约：owner+task_id 强隔离（不信任 chat_key/creator_role）
    expect(kwargs[0]).toMatchObject({ instruction: "汇总", task_id: "chat-ok", owner: "h00914276", task_timeout: 60 })
    expect(kwargs[0]).not.toHaveProperty("chat_key")
    expect(kwargs[0]).not.toHaveProperty("creator_role")
    const rec = await lastRun(runsPath)
    expect(rec).toMatchObject({
      task_id: "chat-ok", status: "ok", attempts: 1, delivery_status: "ok",
      recipients: [{ id: "h00914276", status: "sent" }, { id: "z00100001", status: "sent" }],
    })
  })

  it("兼容行投递仍在策略内逐个校验：越权收件人零帧且记 denied+原因", async () => {
    const { r, outbox, runsPath } = makeRunner(
      [T({ id: "compat", origin: "chat", instruction: "正文\n收件人：h00914276,t00100002" })],
      { agent: () => "结果" },
      () => policyOf(rawPolicy()),
    )
    await r.runTask(r.tasks[0]!)
    expect(outbox.frames.map((f) => f.params.account)).toEqual(["h00914276"])
    const rec = await lastRun(runsPath)
    expect(rec).toMatchObject({ status: "ok", delivery_status: "partial" })
    expect(rec.recipients).toEqual([
      { id: "h00914276", status: "sent" },
      { id: "t00100002", status: "denied", reason: "recipient_out_of_scope" },
    ])
  })

  it("撤权 owner（不在名单）→ skipped_owner；缺 agent 能力 → skipped_denied 且不跑模型", async () => {
    let invoked = 0
    const agent = () => { invoked++; return "结果" }
    const revoked = makeRunner([T({ id: "revoked", origin: "chat", created_by: "x00999999" })], { agent }, () => policyOf(rawPolicy()))
    await revoked.r.runTask(revoked.r.tasks[0]!)
    expect((await lastRun(revoked.runsPath)).status).toBe("skipped_owner")

    const noAgent = makeRunner([T({ id: "no-agent", origin: "chat", created_by: "o00100004" })], { agent }, () => policyOf(rawPolicy()))
    await noAgent.r.runTask(noAgent.r.tasks[0]!)
    expect(invoked).toBe(0)
    expect(noAgent.outbox.frames).toHaveLength(0)
    expect((await lastRun(noAgent.runsPath))).toMatchObject({ status: "skipped_denied" })
  })

  it("admin 标记任务：webOperatorId 绑定不符（解绑/换绑）→ skipped_owner；绑定一致可投递", async () => {
    const agent = () => "结果"
    const noBind = makeRunner([T({ id: "adm-1", origin: "admin", created_by: "z00100001", webOperatorId: 3, notify_on: "always", instruction: "汇总" })], { agent }, () => policyOf(rawPolicy()))
    await noBind.r.runTask(noBind.r.tasks[0]!)
    expect((await lastRun(noBind.runsPath)).status).toBe("skipped_owner")
    expect(noBind.outbox.frames).toHaveLength(0)

    const otherBind = makeRunner([T({ id: "adm-2", origin: "admin", created_by: "z00100001", webOperatorId: 1, notify_on: "always", instruction: "汇总" })], { agent }, () => policyOf(rawPolicy()))
    await otherBind.r.runTask(otherBind.r.tasks[0]!)
    expect((await lastRun(otherBind.runsPath)).status).toBe("skipped_owner")

    const ok = makeRunner([T({ id: "adm-3", origin: "admin", created_by: "z00100001", webOperatorId: 2, notify_on: "always", instruction: "汇总", receiver: { type: "private", id: "z00100001" } })], { agent }, () => policyOf(rawPolicy()))
    await ok.r.runTask(ok.r.tasks[0]!)
    expect(ok.outbox.frames.map((f) => f.params.account)).toEqual(["z00100001"])
    expect((await lastRun(ok.runsPath))).toMatchObject({ status: "ok", delivery_status: "ok" })
  })

  it("受控内置无通知动作（faq_merge）无可信身份也可执行，但通知投递仍被拒（零帧）", async () => {
    let invoked = 0
    const { r, outbox, runsPath } = makeRunner(
      [T({ id: "sys-1", action: "faq_merge", created_by: "", notify_on: "always", instruction: "" })],
      { faq_merge: () => { invoked++; return "合并完成" } },
      () => policyOf(rawPolicy()),
    )
    await r.runTask(r.tasks[0]!)
    expect(invoked).toBe(1)
    expect(outbox.frames).toHaveLength(0)
    expect((await lastRun(runsPath))).toMatchObject({ status: "ok", delivery_status: "none", recipients: [] })
  })

  it("执行期间任务被删除：不沿用旧收件名单，投递中止（零帧）", async () => {
    let file = ""
    const { r, outbox, runsPath, f } = makeRunner(
      [T({ id: "gone", origin: "chat", recipients: ["h00914276"], instruction: "汇总\n收件人：h00914276" })],
      {
        agent: () => {
          unlinkSync(file)
          return "结果"
        },
      },
      () => policyOf(rawPolicy()),
    )
    file = f
    await r.runTask(r.tasks[0]!)
    expect(outbox.frames).toHaveLength(0)
    expect((await lastRun(runsPath))).toMatchObject({ status: "ok", delivery_status: "none", recipients: [] })
  })

  it("重试前复检：首次失败后撤权（保留身份但收回能力）→ 第二次尝试前暂停（skipped_denied）", async () => {
    let current: AccessPolicy | null = policyOf(rawPolicy())
    let fail = true
    const { r, outbox, runsPath } = makeRunner(
      [T({ id: "retry", origin: "chat", retries: 1, created_by: "h00914276" })],
      {
        agent: () => {
          if (fail) {
            fail = false
            // owner 仍在生效名单，但被改挂到无 schedule/agent 能力的 viewer 角色（撤权）
            current = policyOf(rawPolicy({ people: { h00914276: "viewer", z00100001: "member", t00100002: "member", v00100003: "viewer", o00100004: "ops" } }))
            throw new Error("第一次失败")
          }
          return "结果"
        },
      },
      () => current,
    )
    await r.runTask(r.tasks[0]!)
    expect(outbox.frames).toHaveLength(0)
    expect((await lastRun(runsPath))).toMatchObject({ task_id: "retry", status: "skipped_denied", attempts: 2 })
  })
})

/** 共享模式形态：taskFiles=[系统任务表, 用户任务表]（与 schedulerPaths.loadFiles 真实装配一致，用户表恒排最后）。 */
function makeShared(
  systemTasks: Array<Record<string, unknown>>,
  userTasks: Array<Record<string, unknown>>,
  policy: () => AccessPolicy | null,
  actions: Record<string, (kw: Record<string, unknown>) => string | Promise<string>> = { agent: () => "结果", faq_merge: () => "合并完成" },
) {
  const dir = tmp()
  const sys = path.join(dir, "tasks.json")
  const user = path.join(dir, "tasks_user.json")
  writeFileSync(sys, JSON.stringify({ timezone: "Asia/Shanghai", tick_sec: 30, tasks: systemTasks }, null, 2), "utf8")
  writeFileSync(user, JSON.stringify({ tasks: userTasks }, null, 2), "utf8")
  const outbox = new OutboxTransport(null)
  const runsPath = path.join(dir, "runs.jsonl")
  const r = new TaskRunner({
    taskFiles: [sys, user], watchFiles: [sys, user], statePath: path.join(dir, "state.json"), runsPath,
    actions,
    messenger: new Messenger(outbox, { chunkGapMs: 0, accessPolicy: policy }),
    accessPolicy: policy,
    now: () => new Date("2026-12-01T01:00:00Z"), sleep: async () => {},
  })
  return { r, outbox, runsPath, sys, user }
}

describe("TaskRunner·系统任务表来源 fail-closed", () => {
  it("系统表伪造 chat 身份字段（origin/created_by）：默认停用，不跑模型、零帧", async () => {
    let invoked = 0
    const f = makeShared(
      [T({ id: "spoof-chat", origin: "chat", created_by: "h00914276", recipients: ["h00914276", "z00100001"], instruction: "汇总\n收件人：h00914276,z00100001" })],
      [],
      () => policyOf(rawPolicy()),
      { agent: () => { invoked++; return "结果" }, faq_merge: () => "合并完成" },
    )
    await f.r.runTask(f.r.tasks[0]!)
    expect(invoked).toBe(0)
    expect(f.outbox.frames).toHaveLength(0)
    const rec = await lastRun(f.runsPath)
    expect(rec).toMatchObject({ task_id: "spoof-chat", status: "skipped_owner", attempts: 0, delivery_status: "none" })
    expect(rec.result).toContain("系统任务表")
  })

  it("系统表伪造 admin 身份字段（origin/webOperatorId 且绑定吻合）：同样停用（来源优先于行内标记）", async () => {
    const f = makeShared(
      [T({ id: "spoof-admin", origin: "admin", created_by: "h00914276", webOperatorId: 1, notify_on: "always", instruction: "汇总" })],
      [],
      () => policyOf(rawPolicy()),
    )
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames).toHaveLength(0)
    expect((await lastRun(f.runsPath)).status).toBe("skipped_owner")
  })

  it("系统表受控内置动作（faq_merge）：伪造身份字段仍可跑，但通知投递零帧", async () => {
    let merged = 0
    const f = makeShared(
      [T({ id: "sys-faq", action: "faq_merge", origin: "chat", created_by: "h00914276", notify_on: "always", instruction: "" })],
      [],
      () => policyOf(rawPolicy()),
      { agent: () => "结果", faq_merge: () => { merged++; return "合并完成" } },
    )
    await f.r.runTask(f.r.tasks[0]!)
    expect(merged).toBe(1)
    expect(f.outbox.frames).toHaveLength(0)
    expect((await lastRun(f.runsPath))).toMatchObject({ status: "ok", delivery_status: "none" })
  })

  it("同 id 用户表覆盖：以用户表声明为准（可信标记仍生效，覆盖机制不受影响）", async () => {
    const f = makeShared(
      [T({ id: "dup", origin: "chat", created_by: "h00914276", instruction: "系统表版本" })],
      [T({ id: "dup", origin: "chat", created_by: "h00914276", recipients: ["h00914276"], instruction: "汇总\n收件人：h00914276" })],
      () => policyOf(rawPolicy()),
    )
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames.map((x) => x.params.account)).toEqual(["h00914276"])
    expect((await lastRun(f.runsPath))).toMatchObject({ task_id: "dup", status: "ok", delivery_status: "ok" })
  })
})

describe("TaskRunner·运行绑定（执行/投递定义快照，防改派旧结果）", () => {
  const rewrite = (file: string, tasks: Array<Record<string, unknown>>): void => {
    writeFileSync(file, JSON.stringify({ timezone: "Asia/Shanghai", tick_sec: 30, tasks }, null, 2), "utf8")
  }

  it("排队前定义被修改（instruction 变更）：本次运行停止，不跑旧定义、零帧", async () => {
    let invoked = 0
    const f = makeRunner([T({ id: "chg", origin: "chat", instruction: "旧指令", recipients: ["h00914276"] })],
      { agent: () => { invoked++; return "结果" } }, () => policyOf(rawPolicy()))
    // runTask 前改文件（内存快照仍是旧定义）
    rewrite(f.f, [T({ id: "chg", origin: "chat", instruction: "新指令", recipients: ["h00914276"] })])
    await f.r.runTask(f.r.tasks[0]!)
    expect(invoked).toBe(0)
    expect(f.outbox.frames).toHaveLength(0)
    const rec = await lastRun(f.runsPath)
    expect(rec).toMatchObject({ task_id: "chg", status: "skipped_owner", attempts: 0, delivery_status: "none" })
    expect(rec.result).toContain("快照不一致")
  })

  it("执行中暂停（enabled=false）：重试前停止（不再跑、零帧）", async () => {
    let invoked = 0
    const f = makeRunner([T({ id: "pause", origin: "chat", retries: 1 })],
      {
        agent: () => {
          invoked++
          if (invoked === 1) rewrite(f.f, [T({ id: "pause", origin: "chat", retries: 1, enabled: false })])
          throw new Error("第一次失败")
        },
      },
      () => policyOf(rawPolicy()))
    await f.r.runTask(f.r.tasks[0]!)
    expect(invoked).toBe(1)
    expect(f.outbox.frames).toHaveLength(0)
    const rec = await lastRun(f.runsPath)
    expect(rec).toMatchObject({ task_id: "pause", status: "skipped_owner", attempts: 2 })
    expect(rec.result).toContain("已被暂停")
  })

  it("执行中修改收件人：旧结果不改派新收件人（快照目标全部 denied、零帧）", async () => {
    const f = makeRunner([T({ id: "recv", origin: "chat", instruction: "汇总\n收件人：h00914276", recipients: ["h00914276"] })],
      {
        agent: () => {
          rewrite(f.f, [T({ id: "recv", origin: "chat", instruction: "汇总\n收件人：z00100001", recipients: ["z00100001"] })])
          return "旧结果"
        },
      },
      () => policyOf(rawPolicy()))
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames).toHaveLength(0)
    const rec = await lastRun(f.runsPath)
    expect(rec).toMatchObject({ task_id: "recv", status: "ok", delivery_status: "failed" })
    expect(rec.recipients).toEqual([{ id: "h00914276", status: "denied", reason: "definition_changed" }])
  })

  it("执行中 owner 变化：停止投递（身份变化不沿用）", async () => {
    const f = makeRunner([T({ id: "own", origin: "chat", created_by: "h00914276", instruction: "汇总\n收件人：h00914276", recipients: ["h00914276"] })],
      {
        agent: () => {
          rewrite(f.f, [T({ id: "own", origin: "chat", created_by: "z00100001", instruction: "汇总\n收件人：h00914276", recipients: ["h00914276"] })])
          return "结果"
        },
      },
      () => policyOf(rawPolicy()))
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames).toHaveLength(0)
    expect((await lastRun(f.runsPath))).toMatchObject({ task_id: "own", status: "ok", delivery_status: "failed" })
  })

  it("执行中来源变化（用户表→系统表）：停止投递（来源优先于行内标记）", async () => {
    const task = T({ id: "mv", origin: "chat", created_by: "h00914276", instruction: "汇总\n收件人：h00914276", recipients: ["h00914276"] })
    const f = makeShared([], [task], () => policyOf(rawPolicy()), {
      agent: () => {
        // 运行中把任务从用户表挪到系统表（同定义同标记）：来源变化 → 中止投递
        writeFileSync(f.user, JSON.stringify({ tasks: [] }, null, 2), "utf8")
        writeFileSync(f.sys, JSON.stringify({ timezone: "Asia/Shanghai", tasks: [task] }, null, 2), "utf8")
        return "结果"
      },
    })
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames).toHaveLength(0)
    const rec = await lastRun(f.runsPath)
    expect(rec).toMatchObject({ task_id: "mv", status: "ok", delivery_status: "failed" })
    expect(rec.recipients).toEqual([{ id: "h00914276", status: "denied", reason: "source_not_trusted" }])
  })

  it("系统表的无通知合并执行期间迁入用户表并热重载，不给旧结果新增投递资格", async () => {
    const task = T({ id: "move-faq", action: "faq_merge", origin: "chat", recipients: ["h00914276"] })
    const f = makeShared([task], [], () => policyOf(rawPolicy()), {
      faq_merge: () => {
        rewrite(f.sys, [])
        rewrite(f.user, [task])
        f.r.reloadTasks()
        return "已完成合并"
      },
    })
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames).toHaveLength(0)
    expect((await lastRun(f.runsPath)).recipients).toEqual([
      { id: "h00914276", status: "denied", reason: "definition_changed" },
    ])
  })

  it("label-only 编辑不影响运行：照常执行并投递快照收件人", async () => {
    const f = makeRunner([T({ id: "lbl", origin: "chat", label: "旧标题", instruction: "汇总\n收件人：h00914276", recipients: ["h00914276"] })],
      {
        agent: () => {
          rewrite(f.f, [T({ id: "lbl", origin: "chat", label: "新标题", instruction: "汇总\n收件人：h00914276", recipients: ["h00914276"] })])
          return "结果"
        },
      },
      () => policyOf(rawPolicy()))
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames.map((x) => x.params.account)).toEqual(["h00914276"])
    expect((await lastRun(f.runsPath))).toMatchObject({ task_id: "lbl", status: "ok", delivery_status: "ok" })
  })

  it("显式 group receiver（id 形似工号）：模型照跑、单收件通知零帧", async () => {
    const f = makeRunner([T({ id: "grp", origin: "chat", receiver: { type: "group", id: "h00914276" }, notify_on: "always", instruction: "汇总" })],
      { agent: () => "结果" }, () => policyOf(rawPolicy()))
    await f.r.runTask(f.r.tasks[0]!)
    expect(f.outbox.frames).toHaveLength(0)
    const rec = await lastRun(f.runsPath)
    expect(rec).toMatchObject({ task_id: "grp", status: "ok", delivery_status: "none", recipients: [] })
  })
})

describe("makeAgentAction（Agent 槽隔离）", () => {
  function fakeDeps(messenger: Messenger, agent: FakeAgent, baseDir: string): BotDeps {
    return {
      baseDir,
      live: (_k: string, def: unknown) => def,
      prompts: new PromptStore(path.join(REPO_ROOT, "prompts")),
      templates: new JsonTemplates(path.join(REPO_ROOT, "templates")),
      agent: new AgentService(agent, 600),
      store: new AgentSessionStore(null),
      router: new SessionRouter(new AgentSessionStore(null)),
      messenger,
      sendMsgPath: "",
    } as BotDeps
  }

  it("新策略接线：owner+任务身份强隔离槽，角色按当前策略重算，不信任 chat_key/存量快照", async () => {
    const agent = new FakeAgent(() => "结果")
    const m = new Messenger(new OutboxTransport(null), { accessPolicy: () => policyOf(rawPolicy()) })
    const action = makeAgentAction(fakeDeps(m, agent, tmp()), 120)
    const out = await action({ instruction: "汇总昨日告警", task_id: "t9", owner: "h00914276", task_timeout: 60 })
    expect(out).toBe("结果")
    const call = agent.calls.find((c) => c.kind === "sched")!
    expect(call.chatKey).toBe("sched|sched:admin:h00914276:t9|public|main")
    expect(call.requesterId).toBe("h00914276")
    expect(call.role).toBe("admin")
  })

  it("新策略接线：owner 无 agent 能力即拒（fail-closed），不调用模型", async () => {
    const agent = new FakeAgent(() => "结果")
    const m = new Messenger(new OutboxTransport(null), { accessPolicy: () => policyOf(rawPolicy()) })
    const action = makeAgentAction(fakeDeps(m, agent, tmp()), 120)
    const out = await action({ instruction: "汇总", task_id: "t9", owner: "v00100003", task_timeout: 60 })
    expect(out).toContain("任务身份未获当前策略授权")
    expect(agent.calls.some((c) => c.kind === "sched")).toBe(false)
  })

  it("未接线（旧独立单测）：沿用 chat_key/created_by/creator_role 快照行为", async () => {
    const agent = new FakeAgent(() => "结果")
    const m = new Messenger(new OutboxTransport(null), { chunkGapMs: 0 })
    const action = makeAgentAction(fakeDeps(m, agent, tmp()), 120)
    await action({ instruction: "汇总", chat_key: "hand-key", task_timeout: 60, created_by: "h00914276", creator_role: "admin" })
    const call = agent.calls.find((c) => c.kind === "sched")!
    expect(call.chatKey).toBe("sched|hand-key|public|main")
    expect(call.requesterId).toBe("h00914276")
    expect(call.role).toBe("admin")
  })
})

describe("screenRecipientsByPolicy（纯函数）", () => {
  it("逐个 authorize：通过进 allowed（归一），未通过进 denied 带原因；去重保序", () => {
    const screen = screenRecipientsByPolicy(
      ["h00914276", "h00914276", "z00100001", "t00100002", " "],
      (id) => (id === "t00100002" ? { ok: false, reason: "recipient_out_of_scope" } : { ok: true, recipient: id }),
    )
    expect(screen.allowed).toEqual(["h00914276", "z00100001"])
    expect(screen.denied).toEqual([{ id: "t00100002", reason: "recipient_out_of_scope" }])
  })
})
