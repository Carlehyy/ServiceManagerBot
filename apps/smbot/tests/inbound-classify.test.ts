/**
 * 入站治理专用测试（严格轨纯函数）：classifyInbound 门禁顺序、黑名单静默、
 * 可证 @ 证据 fail closed、空策略关固定提示。不连网关、不写业务数据。
 * 注意：群消息的 @ 证据在本仓库当前协议下不可证明——这里的 verified 证据全部是
 * 测试合成的内部事件（synthetic），不代表真机协议已具备 @ 元数据。
 */
import { describe, expect, it } from "vitest"
import { classifyInbound, policyClosedText, shouldWriteBusinessData, type PipelineContext } from "../src/chat/pipeline.js"
import { hasVerifiedMention, looksLikeAtAll, parseWsMessage, type MentionVerifier, type ParsedInbound } from "../src/chat/messaging.js"
import { emptyAccessPolicy, newAccessRole, validateAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"

const GID = "1022664912033419453"
const ADMIN = "h00914276"
const QA = "a00100003"
const TARGET = "z00100002"
const BLOCKED = "d00100007"
const UNKNOWN = "c00100006"
const SELF = "p_smbot"

function buildPolicy(people: Record<string, string>, opts: { blocked?: string[]; generation?: string } = {}): AccessPolicy {
  const base = emptyAccessPolicy()
  // 内置管理员默认未启用 Agent（显式启用即绑定口径）：按用例需要显式打开。
  base.roles.admin!.capabilities = { agent: true, behaviorPrompt: "" }
  const qa = newAccessRole("问答")
  qa.capabilities = { agent: true, behaviorPrompt: "" }
  const pusher = newAccessRole("推送员")
  pusher.push = { scope: "selected", recipients: Object.hasOwn(people, TARGET) ? [TARGET] : [], immediate: true }
  pusher.capabilities = { agent: false, behaviorPrompt: "" }
  const { policy, errors } = validateAccessPolicy({
    version: 1,
    people,
    blocked: opts.blocked ?? [],
    roles: { guest: base.roles.guest!, admin: base.roles.admin!, qa, pusher },
    adminBindings: {},
    ...(opts.generation ? { generation: opts.generation } : {}),
  })
  if (!policy) throw new Error(`测试策略无效: ${errors.join("；")}`)
  return policy
}

function ctxOf(policy?: AccessPolicy | null): PipelineContext {
  return {
    botDisplayName: "服务经理Bot",
    mentionNames: ["服务经理Bot"],
    selfSender: SELF,
    publicSenderMaxRounds: 5,
    acl: {
      groupWhitelist: [GID],
      groupBlacklist: [],
      groupIdsLegacy: [],
      memberWhitelistMap: {},
      memberBlacklistMap: {},
    },
    ...(policy === undefined ? {} : { accessPolicy: policy }),
  }
}

let seq = 0
function msg(p: Partial<ParsedInbound>): ParsedInbound {
  return { sender: ADMIN, groupId: "", text: "", msgId: `m${++seq}`, quoted_content: "", senderName: "张三", ...p }
}

/** 合成的可信 @ 证据（仅测试内部事件，绝不冒充真机协议）。 */
function syntheticMention(note?: string): ParsedInbound["mention"] {
  return { verified: !note, source: "test-synthetic", ...(note ? { note } : {}) }
}

describe("严格入站判定 classifyInbound", () => {
  it("策略黑名单（policy.blocked）先行：静默，无固定文案、无任何上下文写入", () => {
    const policy = buildPolicy({ [ADMIN]: "admin", [BLOCKED]: "admin" }, { blocked: [BLOCKED] })
    const cls = classifyInbound(msg({ sender: BLOCKED, text: "帮我看下工单" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("blocked")
    expect(cls.buffer).toBeUndefined()
    expect(cls.batchable).toBe(false)
  })

  it("旧 dm_blacklist 不再作严格轨全局黑名单（迁移预览口径）：仅 policy.blocked 生效", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ sender: QA, text: "帮我看下工单" }), ctxOf(policy))
    expect(cls.kind).toBe("policy_closed")
  })

  it("群内人员黑名单保留：本群拉黑即静默", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(
      msg({ sender: ADMIN, groupId: GID, text: "你好", mention: syntheticMention() }),
      ctxOf({ ...policy, blocked: [] }),
    )
    expect(cls.kind).toBe("allow")
    const withMemberBlack = ctxOf(policy)
    withMemberBlack.acl.memberBlacklistMap = { [GID]: [ADMIN] }
    const denied = classifyInbound(msg({ sender: ADMIN, groupId: GID, text: "你好", mention: syntheticMention() }), withMemberBlack)
    expect(denied.kind).toBe("silent")
    expect(denied.reason).toBe("blocked")
  })

  it("不可信来源（非完整工号）一律静默，且无上下文写入", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    for (const sender of ["", "abc", "not-an-id", "00914276"]) {
      const cls = classifyInbound(msg({ sender, text: "hi" }), ctxOf(policy))
      expect(cls.kind).toBe("silent")
      expect(cls.reason).toBe("untrusted_sender")
      expect(cls.buffer).toBeUndefined()
    }
  })

  it("群门禁（群白/黑名单）先行：未注册群静默", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ groupId: "999888777666", text: "你好", mention: syntheticMention() }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("group_denied")
  })

  it("群内白名单是额外门禁，管理员与名单外人员都不能绕过", () => {
    const ctx = ctxOf(buildPolicy({ [ADMIN]: "admin", [QA]: "qa" }))
    ctx.acl.memberWhitelistMap = { [GID]: [QA] }
    for (const sender of [ADMIN, UNKNOWN]) {
      const denied = classifyInbound(msg({ sender, groupId: GID, text: "你好", mention: syntheticMention() }), ctx)
      expect(denied).toMatchObject({ kind: "silent", reason: "group_denied", batchable: false })
      expect(denied.buffer).toBeUndefined()
    }
    expect(classifyInbound(msg({ sender: QA, groupId: GID, text: "你好", mention: syntheticMention() }), ctx).kind).toBe("allow")
    expect(classifyInbound(msg({ sender: ADMIN, text: "你好" }), ctx).kind).toBe("allow")
  })

  it("群无可证 @：文本里手打 @名字 不算证据，静默且零上下文副作用", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ groupId: GID, text: "@服务经理Bot 你好" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("not_mentioned")
    expect(cls.buffer).toBeUndefined()
    expect(cls.batchable).toBe(false)
  })

  it("@全体（含混合）单列静默原因：不是定向 @", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ groupId: GID, text: "@所有人 服务经理Bot 帮大家看下" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("at_all_or_mixed")
    expect(cls.buffer).toBeUndefined()
    // 验证器明确给出 at_all 附注（不可证明定向）同样归为 at_all_or_mixed
    const viaNote = classifyInbound(msg({ groupId: GID, text: "通知", mention: syntheticMention("at_all") }), ctxOf(policy))
    expect(viaNote.reason).toBe("at_all_or_mixed")
    const mixed = classifyInbound(msg({ groupId: GID, text: "@所有人 @服务经理Bot 通知", mention: syntheticMention() }), ctxOf(policy))
    expect(mixed).toMatchObject({ kind: "silent", reason: "at_all_or_mixed", batchable: false })
    expect(mixed.buffer).toBeUndefined()
  })

  it("群消息缺 msgId：静默且零上下文副作用", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ groupId: GID, text: "你好", msgId: "", mention: syntheticMention() }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("missing_group_msg_id")
    expect(cls.buffer).toBeUndefined()
  })

  it("accessPolicy===null（未启用/损坏）：一律静默，连固定提示也不回", () => {
    const cls = classifyInbound(msg({ text: "帮我看下工单" }), ctxOf(null))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("policy_disabled")
  })

  it("accessPolicy 未注入（undefined）同样按 null 处理：fail closed，不回落旧语义", () => {
    const cls = classifyInbound(msg({ text: "帮我看下工单" }), ctxOf(undefined))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("policy_disabled")
  })

  it("空有效策略（people 为空）：合法 DM 回固定提示（policy_closed）", () => {
    const cls = classifyInbound(msg({ text: "帮我看下工单" }), ctxOf(emptyAccessPolicy()))
    expect(cls.kind).toBe("policy_closed")
    expect(cls.batchable).toBe(true)
    expect(policyClosedText("服务经理Bot")).toContain("尚未纳入服务白名单")
  })

  it("空有效策略：已验证群（可证 @ + msgId + 群门禁过）同样回固定提示，未验证群静默", () => {
    const policy = emptyAccessPolicy()
    const ctx = ctxOf(policy)
    const verified = classifyInbound(msg({ groupId: GID, text: "你好", mention: syntheticMention() }), ctx)
    expect(verified.kind).toBe("policy_closed")
    expect(verified.batchable).toBe(true)
    const unverified = classifyInbound(msg({ groupId: GID, text: "你好" }), ctx)
    expect(unverified.kind).toBe("silent")
    expect(unverified.reason).toBe("not_mentioned")
  })

  it("有角色的合法 DM：allow 且带角色授权；群消息需可证 @ 且去 @ 名", () => {
    const policy = buildPolicy({ [ADMIN]: "admin", [QA]: "qa" })
    const dm = classifyInbound(msg({ sender: ADMIN, text: "帮我看下工单" }), ctxOf(policy))
    expect(dm.kind).toBe("allow")
    expect(dm.access?.id).toBe("admin")
    expect(dm.access?.role.capabilities.agent).toBe(true)
    expect(dm.isPrivate).toBe(true)
    expect(dm.receiverId).toBe(ADMIN)
    expect(dm.mentioned).toBe(true)
    expect(shouldWriteBusinessData(dm)).toBe(true)

    const grp = classifyInbound(msg({ sender: ADMIN, groupId: GID, text: "@服务经理Bot 帮我看下工单", mention: syntheticMention() }), ctxOf(policy))
    expect(grp.kind).toBe("allow")
    expect(grp.question).toBe("帮我看下工单")
    expect(grp.receiverId).toBe(GID)
  })

  it("黑名单优先于空策略固定提示：拉黑的人不回任何文案", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" }, { blocked: [UNKNOWN] })
    const cls = classifyInbound(msg({ sender: UNKNOWN, text: "hi" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("blocked")
  })

  it("严格轨的自身回显和机器人格式文本都不进群缓冲", () => {
    const ctx = ctxOf(buildPolicy({ [ADMIN]: "admin" }))
    for (const sender of [SELF, ADMIN]) {
      const skipped = classifyInbound(msg({ sender, groupId: GID, text: "🤖【服务经理Bot】已回复", mention: syntheticMention() }), ctx)
      expect(skipped).toMatchObject({ kind: "skip_self", batchable: false })
      expect(skipped.buffer).toBeUndefined()
    }
  })
})

describe("@ 证据（可注入协议验证器）", () => {
  const wsMsg = { type: "weLinkMessage", func: "receiveIMMessage", data: { showText: "@服务经理Bot 你好", userAccount: ADMIN, groupId: GID, msgId: "w1", userName: "张三" } }

  it("无验证器（真实装配现状）：任何文本都不产生 @ 证据（fail closed）", () => {
    const parsed = parseWsMessage(structuredClone(wsMsg))
    expect(parsed).not.toBeNull()
    expect(parsed!.mention).toBeUndefined()
    expect(hasVerifiedMention(parsed!)).toBe(false)
    // 旧文本匹配能命中（legacy 展示用），但不构成放行证据
    expect(looksLikeAtAll("@所有人 看下")).toBe(true)
    expect(looksLikeAtAll("@服务经理Bot 你好")).toBe(false)
  })

  it("注入验证器：verified 证据被带上且来源可审计", () => {
    const verifier: MentionVerifier = { name: "test-protocol", verifyMention: () => ({ verified: true, source: "test-protocol" }) }
    const parsed = parseWsMessage(structuredClone(wsMsg), { mentionVerifier: verifier })
    expect(parsed!.mention).toEqual({ verified: true, source: "test-protocol" })
    expect(hasVerifiedMention(parsed!)).toBe(true)
  })

  it("验证器必须对 @全体 判不可证；验证器故障按无证据处理", () => {
    const atAll: MentionVerifier = { name: "at-all", verifyMention: () => ({ verified: false, source: "at-all", note: "at_all" }) }
    const parsed = parseWsMessage(structuredClone(wsMsg), { mentionVerifier: atAll })
    expect(parsed!.mention?.verified).toBe(false)
    expect(hasVerifiedMention(parsed!)).toBe(false)

    const broken: MentionVerifier = { name: "broken", verifyMention: () => { throw new Error("boom") } }
    const safe = parseWsMessage(structuredClone(wsMsg), { mentionVerifier: broken })
    expect(safe!.mention).toBeUndefined()
  })
})
