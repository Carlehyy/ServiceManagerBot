/**
 * Messenger 新策略接线（permission-governance）专用测试：
 * - 未接线（旧独立单测）：sendTo/sendText 原样可发；push 不是合法通道（policy_not_wired）；
 * - 接线后：裸 sendTo/sendText 默认拒（零帧）；push 逐收件人 authorizePush 校验（被拒零帧）；
 * - reply 固定提示不进 onSent/群缓冲；治理模式引用回复缺群锚点直接拒（不降级明文）；
 * - push 逐片来源复核（source_revoked）与逐片最新策略校验；群缓冲仅真正发出才写入。
 */
import { describe, expect, it } from "vitest"
import { Messenger, OutboxTransport, pushTargets, type SentNotice } from "../src/chat/sender.js"
import { readAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"

/** 策略夹具：admin（h00914276）可 scheduled push 到 h00914276/z00100001；成员 t00100002 仅 self；
 * v00100003 无 agent 能力（角色 viewer）。 */
function policyFixture(over: Record<string, unknown> = {}): AccessPolicy {
  const raw = {
    version: 1,
    people: { h00914276: "admin", z00100001: "member", t00100002: "member", v00100003: "viewer" },
    blocked: [],
    roles: {
      guest: { name: "游客", push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false }, capabilities: { agent: false, schedule: false, tools: [], workspace: "none", behaviorPrompt: "" } },
      admin: { name: "管理员", push: { scope: "selected", recipients: ["h00914276", "z00100001"], immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: ["read"], workspace: "read", behaviorPrompt: "" } },
      member: { name: "成员", push: { scope: "self", recipients: [], immediate: true, scheduled: true }, capabilities: { agent: true, schedule: true, tools: [], workspace: "none", behaviorPrompt: "" } },
      viewer: { name: "观察", push: { scope: "reply_only", recipients: [], immediate: false, scheduled: false }, capabilities: { agent: false, schedule: false, tools: [], workspace: "none", behaviorPrompt: "" } },
    },
    adminBindings: { "1": "h00914276" },
    ...over,
  }
  const policy = readAccessPolicy({ access_policy: raw })
  if (!policy) throw new Error("测试策略夹具非法")
  return policy
}

const GID = "1022664912033419453"

/** 收集 onSent/onGroupReply 的测试替身。 */
function taps() {
  const sent: SentNotice[] = []
  const groups: Array<[string, string]> = []
  return {
    sent,
    groups,
    onSent: (n: SentNotice) => sent.push(n),
    onGroupReply: (gid: string, text: string) => groups.push([gid, text]),
  }
}

describe("Messenger·未接线（旧独立单测行为）", () => {
  it("sendTo/sendText 照常发送；push 整体拒绝（policy_not_wired）", async () => {
    const outbox = new OutboxTransport(null)
    const m = new Messenger(outbox, { chunkGapMs: 0 })
    expect(await m.sendText("内容", "h00914276")).toBe(true)
    expect(await m.sendTo("内容2", { type: "private", id: "z00100001" })).toBe(true)
    expect(outbox.frames).toHaveLength(2)
    const r = await m.push("内容", "h00914276", "h00914276", "scheduled")
    expect(r.ok).toBe(false)
    expect(r.outcomes).toEqual([{ recipient: "h00914276", ok: false, reason: "policy_not_wired" }])
    expect(outbox.frames).toHaveLength(2)
  })

  it("治理关闭时缺 msgId 的引用回复仍回退明文（旧行为）；群缓冲仅成功写入", async () => {
    const outbox = new OutboxTransport(null)
    const t = taps()
    const m = new Messenger(outbox, { chunkGapMs: 0, onSent: t.onSent, onGroupReply: t.onGroupReply })
    expect(await m.userReply(false, GID, "", "回退明文")).toBe(true)
    expect(outbox.frames).toHaveLength(1)
    expect(outbox.frames[0]!.action).toBe("im_send_text_message_to_single")
    expect(t.groups).toEqual([[GID, "回退明文"]])
  })
})

describe("Messenger·新策略接线", () => {
  it("裸 sendTo/sendText 默认拒：零帧、false、不 emit onSent", async () => {
    const outbox = new OutboxTransport(null)
    const t = taps()
    const m = new Messenger(outbox, { chunkGapMs: 0, onSent: t.onSent, onGroupReply: t.onGroupReply, accessPolicy: () => policyFixture() })
    expect(await m.sendText("主动消息", "h00914276")).toBe(false)
    expect(await m.sendTo("主动消息", { type: "private", id: "h00914276" })).toBe(false)
    expect(outbox.frames).toHaveLength(0)
    expect(t.sent).toHaveLength(0)
  })

  it("push 授权收件人正常发送（via=push 进 onSent），未授权收件人零帧且保留明确原因", async () => {
    const outbox = new OutboxTransport(null)
    const t = taps()
    const m = new Messenger(outbox, { chunkGapMs: 0, onSent: t.onSent, accessPolicy: () => policyFixture() })
    const ok = await m.push("结果全文", "z00100001", "h00914276", "scheduled")
    expect(ok.ok).toBe(true)
    expect(ok.outcomes).toEqual([{ recipient: "z00100001", ok: true }])
    expect(outbox.frames).toHaveLength(1)
    expect(outbox.frames[0]!.params.account).toBe("z00100001")
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0]).toMatchObject({ target: "z00100001", via: "push", ok: true })

    // admin 的 selected 范围不含 t00100002：拒收件人（recipient_out_of_scope）
    const denied = await m.push("结果", "t00100002", "h00914276", "scheduled")
    expect(denied.ok).toBe(false)
    expect(denied.outcomes).toEqual([{ recipient: "t00100002", ok: false, reason: "recipient_out_of_scope" }])
    expect(outbox.frames).toHaveLength(1)

    // 多收件人混合：允许的照发、被拒的零帧
    const mixed = await m.push("结果", ["h00914276", "t00100002"], "h00914276", "scheduled")
    expect(mixed.ok).toBe(false)
    expect(mixed.outcomes).toEqual([
      { recipient: "h00914276", ok: true },
      { recipient: "t00100002", ok: false, reason: "recipient_out_of_scope" },
    ])
    expect(outbox.frames).toHaveLength(2)
  })

  it("push 角色无对应 kind 能力（push_not_allowed）、非白名单收件人（recipient_not_allowed）、未配置策略（policy_not_configured）", async () => {
    const outbox = new OutboxTransport(null)
    let policy: AccessPolicy | null = policyFixture()
    const m = new Messenger(outbox, { chunkGapMs: 0, accessPolicy: () => policy })
    // viewer 角色 push 全关：即使发给自己也拒
    const self = await m.push("结果", "v00100003", "v00100003", "immediate")
    expect(self.outcomes).toEqual([{ recipient: "v00100003", ok: false, reason: "push_not_allowed" }])
    expect(outbox.frames).toHaveLength(0)
    // 不在生效名单的收件人
    const unknown = await m.push("结果", "x00999999", "h00914276", "scheduled")
    expect(unknown.outcomes).toEqual([{ recipient: "x00999999", ok: false, reason: "recipient_not_allowed" }])
    // 策略未配置（access_policy 缺失）：fail-closed
    policy = null
    const none = await m.push("结果", "h00914276", "h00914276", "scheduled")
    expect(none.outcomes).toEqual([{ recipient: "h00914276", ok: false, reason: "policy_not_configured" }])
    expect(outbox.frames).toHaveLength(0)
  })

  it("push 分片：每个分片都按最新策略校验，热撤销在下一分片生效（零多余帧）", async () => {
    const outbox = new OutboxTransport(null)
    let policy: AccessPolicy | null = policyFixture()
    const m = new Messenger(outbox, { chunkGapMs: 0, chunkChars: 4, accessPolicy: () => policy })
    policy = null
    const r = await m.push("超过四字的内容", "h00914276", "h00914276", "scheduled")
    expect(r.ok).toBe(false)
    expect(r.outcomes).toEqual([{ recipient: "h00914276", ok: false, reason: "policy_not_configured" }])
    expect(outbox.frames).toHaveLength(0)
  })

  it("push 逐片来源复核：recheck 未通过中止后续分片（source_revoked），不再笼统 send_failed", async () => {
    const outbox = new OutboxTransport(null)
    const m = new Messenger(outbox, { chunkGapMs: 0, chunkChars: 4, accessPolicy: () => policyFixture() })
    let calls = 0
    const recheck = (): boolean => (++calls <= 1)
    const r = await m.push("超过四字的内容", "h00914276", "h00914276", "scheduled", recheck)
    expect(r.ok).toBe(false)
    expect(r.outcomes).toEqual([{ recipient: "h00914276", ok: false, reason: "source_revoked" }])
    expect(outbox.frames).toHaveLength(1)
    expect(String(outbox.frames[0]!.params.text)).toContain("(1/2)")
    expect(calls).toBe(2)
  })

  it("reply 固定提示：正常发出但不进 onSent、不写群缓冲；治理模式缺群锚点的引用回复直接拒（不降级明文）", async () => {
    const outbox = new OutboxTransport(null)
    const t = taps()
    const m = new Messenger(outbox, { chunkGapMs: 0, onSent: t.onSent, onGroupReply: t.onGroupReply, accessPolicy: () => policyFixture() })
    // 私聊直发：发出、零轨迹
    expect(await m.reply(true, "h00914276", "m1", "固定提示")).toBe(true)
    expect(outbox.frames).toHaveLength(1)
    // 群引用：发出、零轨迹、零群缓冲
    expect(await m.reply(false, GID, "m2", "固定提示")).toBe(true)
    expect(outbox.frames).toHaveLength(2)
    expect(outbox.frames[1]!.action).toBe("im_send_combine_forward_message_reply")
    expect(t.sent).toHaveLength(0)
    expect(t.groups).toHaveLength(0)
    // 治理模式：群回复缺锚点（msgId）直接拒，不降级明文
    expect(await m.reply(false, GID, "", "无锚点")).toBe(false)
    expect(await m.userReply(false, GID, "", "无锚点")).toBe(false)
    expect(await m.quoteReply(GID, "", "无锚点")).toBe(false)
    expect(outbox.frames).toHaveLength(2)
  })

  it("push 显式 group Receiver 一律拒（即便 id 形似白名单工号）：零帧 + group_target_rejected", async () => {
    const outbox = new OutboxTransport(null)
    const m = new Messenger(outbox, { chunkGapMs: 0, accessPolicy: () => policyFixture() })
    const r = await m.push("内容", [{ type: "group", id: "h00914276" } as never, "h00914276"], "h00914276", "scheduled")
    expect(r.ok).toBe(false)
    expect(r.outcomes).toEqual([
      { recipient: "h00914276", ok: false, reason: "group_target_rejected" },
      { recipient: "h00914276", ok: true },
    ])
    // 群目标零帧；仅字符串工号目标发出
    expect(outbox.frames).toHaveLength(1)
    expect(outbox.frames[0]!.params.account).toBe("h00914276")
    const only = await m.push("内容", { type: "group", id: "1022664912033419453" } as never, "h00914276", "immediate")
    expect(only.ok).toBe(false)
    expect(only.outcomes).toEqual([{ recipient: "1022664912033419453", ok: false, reason: "group_target_rejected" }])
    expect(outbox.frames).toHaveLength(1)
  })

  it("reply 可选守卫：分片等待期撤权即中止后续分片", async () => {
    const outbox = new OutboxTransport(null)
    const m = new Messenger(outbox, { chunkGapMs: 0, chunkChars: 4, accessPolicy: () => policyFixture() })
    let calls = 0
    const guard = (): boolean => (++calls <= 1)
    const ok = await m.reply(true, "h00914276", "m1", "超过四字的内容", guard)
    expect(ok).toBe(false)
    expect(outbox.frames).toHaveLength(1)
    expect(String(outbox.frames[0]!.params.text)).toContain("(1/2)")
    expect(calls).toBe(2)
  })

  it("群缓冲只在真正发出后写入（发送失败不进缓冲）", async () => {
    const t = taps()
    const failing = {
      name: "fail",
      send: async (): Promise<boolean> => false,
    }
    const m = new Messenger(failing, { onSent: t.onSent, onGroupReply: t.onGroupReply, accessPolicy: () => policyFixture() })
    expect(await m.userReply(false, GID, "m1", "内容")).toBe(false)
    expect(t.groups).toHaveLength(0)
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0]!.ok).toBe(false)
  })
})

describe("pushTargets 收件入参归一", () => {
  it("仅接受工号字符串：去空白、去重保序；非字符串（含 Receiver/群对象）进 invalid", () => {
    expect(pushTargets(["h00914276", " h00914276 ", " ", "z00100001"])).toEqual({ targets: ["h00914276", "z00100001"], invalid: [] })
    expect(pushTargets("h00914276")).toEqual({ targets: ["h00914276"], invalid: [] })
    expect(pushTargets("  ")).toEqual({ targets: [], invalid: [] })
    expect(pushTargets([{ type: "private", id: "h00914276" }, { type: "group", id: "1022664912033419453" }, 123])).toEqual({
      targets: [],
      invalid: [
        { recipient: "h00914276", reason: "invalid_target" },
        { recipient: "1022664912033419453", reason: "group_target_rejected" },
        { recipient: "123", reason: "invalid_target" },
      ],
    })
  })
})
