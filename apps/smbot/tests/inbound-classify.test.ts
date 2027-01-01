/**
 * 入站治理专用测试（严格轨纯函数）：classifyInbound 判定顺序、黑名单静默、
 * 可证 @ 证据 fail closed、空策略关固定提示、群聊与私聊同一份工号名单（旧群名单不再设门禁）。
 * 不连网关、不写业务数据。
 * 注意：群消息的 @ 证据在本仓库当前协议下不可证明——这里的 verified 证据全部是
 * 测试合成的内部事件（synthetic），不代表真机协议已具备 @ 元数据。
 */
import { describe, expect, it } from "vitest"
import { classifyInbound, policyClosedText, shouldWriteBusinessData, type PipelineContext } from "../src/chat/pipeline.js"
import { hasVerifiedMention, looksLikeAtAll, parseWsMessage, type MentionVerifier, type ParsedInbound } from "../src/chat/messaging.js"
import { emptyAccessPolicy, newAccessRole, validateAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"

const GID = "1022664912033419453"
const OTHER_GID = "999888777666"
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

/** 严格轨真实装配不再注入任何旧名单（assemble.ts 只在 legacy 测试轨注入）。 */
function ctxOf(policy?: AccessPolicy | null): PipelineContext {
  return {
    botDisplayName: "团队助手",
    mentionNames: ["团队助手"],
    selfSender: SELF,
    publicSenderMaxRounds: 5,
    acl: {},
    ...(policy === undefined ? {} : { accessPolicy: policy }),
  }
}

/**
 * 对本用例最不利的旧名单组合：只认 GID 一个群、群内只认 QA、群内拉黑 ADMIN。
 * 旧群门禁下这组名单会拒掉绝大多数消息；严格轨必须完全无视它们。
 */
function ctxWithHostileLegacyGroupLists(policy?: AccessPolicy | null): PipelineContext {
  const ctx = ctxOf(policy)
  ctx.acl = {
    groupWhitelist: [GID],
    groupBlacklist: [OTHER_GID],
    groupIdsLegacy: [],
    memberWhitelistMap: { [GID]: [QA] },
    memberBlacklistMap: { [GID]: [ADMIN] },
  }
  return ctx
}

/**
 * 对本用例最不利的旧私聊名单组合：在上面那份旧群名单之上，旧私聊白名单只认 QA、旧私聊
 * 黑名单拉黑 ADMIN。旧私聊门禁下 ADMIN 会被黑名单拒收、QA 会被白名单放行；严格轨必须
 * 完全无视它们——群聊与私聊只看 access_policy。
 */
function ctxWithHostileLegacyDmLists(policy?: AccessPolicy | null): PipelineContext {
  const ctx = ctxWithHostileLegacyGroupLists(policy)
  ctx.acl = { ...ctx.acl, dmWhitelist: [QA], dmBlacklist: [ADMIN] }
  return ctx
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
  it("旧机器人配置仍识别旧提及和新旧回复前缀", () => {
    const ctx = { ...ctxOf(buildPolicy({ [ADMIN]: "admin" })), botDisplayName: "服务经理Bot", mentionNames: ["服务经理Bot"] }
    const group = { groupId: GID, mention: syntheticMention() }
    for (const name of ["团队助手", "服务经理Bot"]) {
      expect(classifyInbound(msg({ ...group, text: `🤖【${name}】已回复` }), ctx).kind).toBe("skip_self")
    }
    const tagged = msg({ ...group, text: "@服务经理Bot 请查看工单" })
    expect(classifyInbound(tagged, ctx)).toMatchObject({ kind: "allow", question: "请查看工单" })
    expect(classifyInbound({ ...tagged, mention: undefined }, ctx).kind).toBe("silent")
  })
  it("策略黑名单（policy.blocked）先行：静默，无固定文案、无任何上下文写入", () => {
    const policy = buildPolicy({ [ADMIN]: "admin", [BLOCKED]: "admin" }, { blocked: [BLOCKED] })
    const cls = classifyInbound(msg({ sender: BLOCKED, text: "帮我看下工单" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("blocked")
    expect(cls.buffer).toBeUndefined()
    expect(cls.batchable).toBe(false)
  })

  it("未列名工号私聊仅返回固定开通提示", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ sender: QA, text: "帮我看下工单" }), ctxOf(policy))
    expect(cls.kind).toBe("policy_closed")
  })

  it("旧私聊白/黑名单不再拦人：同一份最不利旧名单下，群聊与私聊的判定成对一致", () => {
    // 上一条只验证「未列名回落固定提示」；这里把旧私聊黑名单真正指向发送人、旧私聊白名单排除发送人，
    // 证明拒收与放行都只来自 access_policy，且群聊和私聊得到同一个结论。
    const pair = (policy: AccessPolicy, sender: string) => {
      const ctx = ctxWithHostileLegacyDmLists(policy)
      const dm = classifyInbound(msg({ sender, text: "你好" }), ctx)
      const grp = classifyInbound(msg({ sender, groupId: GID, text: "你好", mention: syntheticMention() }), ctx)
      // 场所差异（isPrivate / receiverId / buffer / convKey）之外，两者的判定必须相同
      expect(grp.kind).toBe(dm.kind)
      expect(grp.reason).toBe(dm.reason)
      expect(grp.batchable).toBe(dm.batchable)
      expect(grp.access).toEqual(dm.access)
      if (dm.kind !== "allow") expect(grp.buffer).toBeUndefined()
      return dm
    }
    // 已列名：旧私聊黑名单拉黑了 ADMIN、旧私聊白名单不含 ADMIN → 群、私聊同样放行，且是同一个角色
    const listed = pair(buildPolicy({ [ADMIN]: "admin" }), ADMIN)
    expect(listed).toMatchObject({ kind: "allow", batchable: true })
    expect(listed.access?.id).toBe("admin")
    // 策略黑名单：群、私聊同样静默——拒收只来自 policy.blocked
    const blocked = pair(buildPolicy({ [ADMIN]: "admin" }, { blocked: [ADMIN] }), ADMIN)
    expect(blocked).toMatchObject({ kind: "silent", reason: "blocked", batchable: false })
    // 名单外：QA 在旧私聊白名单里也不因此获得能力 → 群、私聊同样回固定提示
    const outsider = pair(buildPolicy({ [ADMIN]: "admin" }), QA)
    expect(outsider).toMatchObject({ kind: "policy_closed", batchable: true })
  })

  it("旧群内人员黑名单不再生效：群聊与私聊只看 policy.blocked", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const withMemberBlack = ctxWithHostileLegacyGroupLists(policy)
    // 旧名单在 GID 群里拉黑了 ADMIN：严格轨仍按策略放行（群、私聊同口径）
    const grp = classifyInbound(msg({ sender: ADMIN, groupId: GID, text: "你好", mention: syntheticMention() }), withMemberBlack)
    expect(grp.kind).toBe("allow")
    const dm = classifyInbound(msg({ sender: ADMIN, text: "你好" }), withMemberBlack)
    expect(dm.kind).toBe("allow")
    // 真正的拒收来源只有策略黑名单：群里和私聊一样静默
    const blocked = ctxWithHostileLegacyGroupLists(buildPolicy({ [ADMIN]: "admin" }, { blocked: [ADMIN] }))
    for (const groupId of [GID, ""]) {
      const cls = classifyInbound(msg({ sender: ADMIN, groupId, text: "你好", ...(groupId ? { mention: syntheticMention() } : {}) }), blocked)
      expect(cls).toMatchObject({ kind: "silent", reason: "blocked", batchable: false })
      expect(cls.buffer).toBeUndefined()
    }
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

  it("旧群白/黑名单不再拦群：未列入旧白名单的群、命中旧黑名单的群，已列名人员照常放行", () => {
    const ctx = ctxWithHostileLegacyGroupLists(buildPolicy({ [ADMIN]: "admin" }))
    for (const groupId of [OTHER_GID, "1022664912033419454"]) {
      const cls = classifyInbound(msg({ groupId, text: "你好", mention: syntheticMention() }), ctx)
      expect(cls).toMatchObject({ kind: "allow", batchable: true })
      expect(cls.receiverId).toBe(groupId)
    }
  })

  it("群 ID 不合法仍然静默（无法引用回复），与群名单无关", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    for (const groupId of ["not-a-group", "12345"]) {
      const cls = classifyInbound(msg({ groupId, text: "你好", mention: syntheticMention() }), ctxWithHostileLegacyGroupLists(policy))
      expect(cls).toMatchObject({ kind: "silent", reason: "invalid_group_id", batchable: false })
      expect(cls.buffer).toBeUndefined()
    }
  })

  it("旧群内人员白名单不再拦人：名单外人员按策略回固定提示，已列名人员放行", () => {
    const ctx = ctxWithHostileLegacyGroupLists(buildPolicy({ [ADMIN]: "admin", [QA]: "qa" }))
    const outsider = classifyInbound(msg({ sender: UNKNOWN, groupId: GID, text: "你好", mention: syntheticMention() }), ctx)
    expect(outsider).toMatchObject({ kind: "policy_closed", batchable: true })
    expect(outsider.buffer).toBeUndefined()
    // 管理员不在旧群内白名单里，但策略里有角色：放行（群、私聊一致）
    expect(classifyInbound(msg({ sender: ADMIN, groupId: GID, text: "你好", mention: syntheticMention() }), ctx).kind).toBe("allow")
    expect(classifyInbound(msg({ sender: ADMIN, text: "你好" }), ctx).kind).toBe("allow")
    expect(classifyInbound(msg({ sender: QA, groupId: GID, text: "你好", mention: syntheticMention() }), ctx).kind).toBe("allow")
  })

  it("群无可证 @：文本里手打 @名字 不算证据，静默且零上下文副作用", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ groupId: GID, text: "@团队助手你好" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("not_mentioned")
    expect(cls.buffer).toBeUndefined()
    expect(cls.batchable).toBe(false)
  })

  it("@全体（含混合）单列静默原因：不是定向 @", () => {
    const policy = buildPolicy({ [ADMIN]: "admin" })
    const cls = classifyInbound(msg({ groupId: GID, text: "@所有人团队助手帮大家看下" }), ctxOf(policy))
    expect(cls.kind).toBe("silent")
    expect(cls.reason).toBe("at_all_or_mixed")
    expect(cls.buffer).toBeUndefined()
    // 验证器明确给出 at_all 附注（不可证明定向）同样归为 at_all_or_mixed
    const viaNote = classifyInbound(msg({ groupId: GID, text: "通知", mention: syntheticMention("at_all") }), ctxOf(policy))
    expect(viaNote.reason).toBe("at_all_or_mixed")
    const mixed = classifyInbound(msg({ groupId: GID, text: "@所有人 @团队助手通知", mention: syntheticMention() }), ctxOf(policy))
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
    expect(policyClosedText("服务经理Bot")).toMatch(/^🤖【团队助手】.*尚未纳入服务白名单/)
    expect(policyClosedText("工单值守")).toMatch(/^🤖【工单值守】/)
  })

  it("空有效策略：已验证群（可证 @ + msgId + 群 ID 合法）同样回固定提示，未验证群静默", () => {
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

    const grp = classifyInbound(msg({ sender: ADMIN, groupId: GID, text: "@团队助手帮我看下工单", mention: syntheticMention() }), ctxOf(policy))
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
      const skipped = classifyInbound(msg({ sender, groupId: GID, text: "🤖【团队助手】已回复", mention: syntheticMention() }), ctx)
      expect(skipped).toMatchObject({ kind: "skip_self", batchable: false })
      expect(skipped.buffer).toBeUndefined()
    }
  })
})

describe("@ 证据（可注入协议验证器）", () => {
  const wsMsg = { type: "weLinkMessage", func: "receiveIMMessage", data: { showText: "@团队助手你好", userAccount: ADMIN, groupId: GID, msgId: "w1", userName: "张三" } }

  it("无验证器（真实装配现状）：任何文本都不产生 @ 证据（fail closed）", () => {
    const parsed = parseWsMessage(structuredClone(wsMsg))
    expect(parsed).not.toBeNull()
    expect(parsed!.mention).toBeUndefined()
    expect(hasVerifiedMention(parsed!)).toBe(false)
    // 旧文本匹配能命中（legacy 展示用），但不构成放行证据
    expect(looksLikeAtAll("@所有人 看下")).toBe(true)
    expect(looksLikeAtAll("@团队助手你好")).toBe(false)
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
