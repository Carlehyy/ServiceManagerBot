/**
 * 一人一角色（说明书《岗位与权限》§2/§3）：两份名单配置与迁移 fail-safe、入口角色认定、
 * 游客/团队职责门禁（游客仅 FAQ、团队待归类拒绝）、延后执行沿用创建人角色、
 * 会话按来源建立（dm_/group_ 键、A/B 群隔离、私聊不进群、角色不因场所改变）。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  effectiveRoleLists, findRoleListConflicts, legacyTeamCandidates, resolveRole, type Role,
} from "../src/acl/roles.js"
import { DENY_NO_PERM_TEXT, evaluateInbound, validateAclValues } from "../src/acl/index.js"
import { writableConvKey } from "../src/session/keys.js"
import { ADMIN, GID, GUEST, MR_GID, TEAM, USER, makeBot, msg } from "./helpers.js"

const textsOf = (outbox: { frames: Array<{ params: Record<string, unknown> }> }) =>
  outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? "")).join("\n")

describe("角色名单：配置、默认游客与迁移 fail-safe", () => {
  it("默认（无任何键）：全员游客", () => {
    const lists = effectiveRoleLists({})
    expect([...lists.admins]).toEqual([])
    expect([...lists.teamMembers]).toEqual([])
    expect(resolveRole("h00914276", lists)).toBe("guest")
    expect(resolveRole("", lists)).toBe("guest")
  })

  it("新键缺失时从旧名单派生：admins ← admin_acct；team ← 旧分散白名单并集（迁移不丢入口控制）", () => {
    const cfg = {
      admin_acct: ADMIN,
      dm_whitelist: ["a00000001"],
      group_member_whitelist: { [GID]: ["b00000002", "  A00000001  "] },
      schedule_allowed: ["c00000003"],
      watcher_allowed: [],
      mr_progress_allowed: ["d00000004"],
      mr_review_trigger_accounts: ["e00000005"],
    }
    const lists = effectiveRoleLists(cfg)
    expect([...lists.admins]).toEqual([ADMIN])
    expect([...lists.teamMembers].sort()).toEqual(["a00000001", "b00000002", "c00000003", "d00000004", "e00000005"])
    expect(resolveRole(ADMIN, lists)).toBe("admin")
    expect(resolveRole("b00000002", lists)).toBe("team")
    expect(resolveRole("x00000009", lists)).toBe("guest")
    expect([...legacyTeamCandidates(cfg)].sort()).toEqual([...lists.teamMembers].sort())
  })

  it("新键一旦显式写入（哪怕空数组）即接管：旧键与 admin_acct 不再参与角色认定（空名单=全员游客）", () => {
    const cfg = { admin_acct: ADMIN, admins: [], team_members: [], dm_whitelist: [ADMIN, USER] }
    const lists = effectiveRoleLists(cfg)
    expect(resolveRole(ADMIN, lists)).toBe("guest")
    expect(resolveRole(USER, lists)).toBe("guest")
    const explicit = effectiveRoleLists({ admin_acct: ADMIN, admins: [ADMIN], team_members: [TEAM], dm_whitelist: [USER] })
    expect(resolveRole(ADMIN, explicit)).toBe("admin")
    expect(resolveRole(TEAM, explicit)).toBe("team")
    // 旧 dm_whitelist 里的 USER 未写入新名单 → 游客（显式接管）
    expect(resolveRole(USER, explicit)).toBe("guest")
  })

  it("管理员优先于团队成员；工号规范化（trim/大小写）", () => {
    const lists = effectiveRoleLists({ admin_acct: ADMIN, admins: [ADMIN], team_members: [ADMIN, TEAM] })
    expect(resolveRole("  H00914276 ", lists)).toBe("admin")
    expect(resolveRole(" T00100002 ", lists)).toBe("team")
    expect(validateAclValues({ admins: [ADMIN], team_members: [ADMIN] }).some((e) => e.includes("一人一角色"))).toBe(true)
    expect(findRoleListConflicts({ admins: ["U1"], team_members: ["u1"] })).toEqual(["u1"])
  })

  it("e2e：缺失派生（admin_acct 仍是管理员，旧 dm 名单成员成团队）", async () => {
    const { bot, outbox } = makeBot({
      config: { admins: undefined, team_members: undefined, dm_whitelist: [ADMIN, TEAM] },
      reply: (p) => (p.includes("意图分类器") ? "qa" : "源码答案"),
    })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "/config show" }))
    expect(textsOf(outbox)).toContain("当前生效配置")
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "帮我查源码" }))
    expect(textsOf(outbox)).toContain("尚未归类")
    await bot.orchestrator.safeHandle(msg({ sender: USER, text: "帮我查源码" }))
    expect(textsOf(outbox)).toContain("仅支持已发布 FAQ")
    bot.close()
  })

  it("e2e：显式空名单接管后 admin_acct 也是游客", async () => {
    const { bot, outbox } = makeBot({ config: { admins: [], team_members: [] } })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "/config show" }))
    expect(textsOf(outbox)).toContain("仅支持已发布 FAQ")
    bot.close()
  })
})

describe("入口认定与黑名单", () => {
  it("黑名单=拒绝唤醒（连 FAQ 也不响应），维持现网行为", () => {
    const decision = evaluateInbound({
      isPrivate: true, sender: GUEST, groupId: "", adminAcct: ADMIN,
      dmWhitelist: [], dmBlacklist: [GUEST], groupWhitelist: [], groupBlacklist: [], groupIdsLegacy: [],
      memberWhitelistMap: {}, memberBlacklistMap: {},
    })
    expect(decision).toBe("deny_no_perm")
    expect(DENY_NO_PERM_TEXT).toBe("没有权限")
  })
})

describe("游客：仅公开 FAQ 问答，其余全部拒绝且不拉起 Pi", () => {
  it("FAQ 命中直接引用；未命中明确提示；全程零 agent 调用、不写 FAQ_pending", async () => {
    const { bot, outbox, agent, baseDir } = makeBot()
    const faq = path.join(baseDir, "data", "smbot-dev", "FAQ.md")
    mkdirSync(path.dirname(faq), { recursive: true })
    writeFileSync(faq, "# 权限\n怎么申请权限：找管理员开单。\n", "utf8")
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "怎么申请权限" }))
    const hit = textsOf(outbox)
    expect(hit).toContain("找管理员开单")
    expect(hit).not.toContain("仅支持已发布 FAQ")
    const before = outbox.frames.length
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "帮我分析源码根因" }))
    expect(textsOf(outbox).slice(before)).toContain("仅支持已发布 FAQ")
    expect(agent.calls).toHaveLength(0)
    // 游客不写任何文件：FAQ_pending 不应被创建
    expect(existsSync(bot.faq.paths.pending)).toBe(false)
    bot.close()
  })

  it("游客无法创建定时/监听（无任务落盘）", async () => {
    const { bot, outbox } = makeBot()
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "/定时 每天9点汇总告警" }))
    expect(textsOf(outbox)).toContain("仅支持已发布 FAQ")
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "/监听 有人说 X 时提醒我" }))
    expect(textsOf(outbox)).toContain("仅支持已发布 FAQ")
    expect(bot.schedule.store.list(GUEST)).toHaveLength(0)
    expect(bot.watcher.store.list(GUEST)).toHaveLength(0)
    bot.close()
  })

  it("游客在 MR 检视群贴链接不触发检视（也不触发 agent）", async () => {
    const url = "https://codehub-g.huawei.com/team/repo/merge_requests/42"
    const { bot, outbox, agent } = makeBot({ reply: () => "RISK: low" })
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, groupId: MR_GID, text: `@服务经理Bot 请检视 ${url}` }))
    expect(agent.calls).toHaveLength(0)
    expect(textsOf(outbox)).toContain("仅支持已发布 FAQ")
    expect(Object.keys(bot.mr.state())).toHaveLength(0)
    bot.close()
  })

  it("游客群聊 @ 仍只回本群（引用回复），回复里只有 FAQ 答案", async () => {
    const { bot, outbox, agent } = makeBot()
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, groupId: GID, text: "@服务经理Bot 怎么申请权限" }))
    expect(agent.calls).toHaveLength(0)
    const reply = outbox.frames.find((f) => f.action === "im_send_combine_forward_message_reply")!
    expect(reply).toBeTruthy()
    expect(String(reply.params.replyContent)).toContain("仅支持已发布 FAQ")
    bot.close()
  })

  it("游客消息不触发监听评估（角色认定先于 watcher.check）", async () => {
    const plan = { ok: true, label: "发布提醒", from: [], keywords: ["EA.30已发布"], keywords_any: [], regex: "", instruction: "汇总发布内容", confidence: 0.9 }
    const { bot, outbox } = makeBot({ reply: (p) => (p.includes("监听任务") ? "已汇总" : "qa") })
    bot.watcher.store.add(bot.watcher.build(plan, GID, ADMIN, { type: "group", id: GID }))
    const before = outbox.frames.length
    bot.orchestrator.receive(msg({ sender: GUEST, groupId: GID, text: "通知：EA.30已发布" }))
    await bot.watcher.idle()
    expect(outbox.frames.slice(before).some((f) => String(f.params.text ?? "").includes("已汇总"))).toBe(false)
    bot.orchestrator.receive(msg({ sender: ADMIN, groupId: GID, text: "通知：EA.30已发布" }))
    await bot.watcher.idle()
    expect(outbox.frames.slice(before).some((f) => String(f.params.text ?? "").includes("已汇总"))).toBe(true)
    bot.close()
  })
})

describe("团队成员：仅「准入单分析」入口，其余待归类默认拒绝", () => {
  it("源码答疑/闲聊/技能/定时/监听全部拒绝并提示待归类，且不调用 agent", async () => {
    const { bot, outbox, agent } = makeBot({ reply: () => "不该出现的回答" })
    for (const text of ["帮我查源码", "你好", "/codehub 查 MR123", "/定时 每天9点汇总", "/监听 有人说 X", "/日志分析 看崩溃"]) {
      await bot.orchestrator.safeHandle(msg({ sender: TEAM, text }))
      expect(textsOf(outbox)).toContain("尚未归类")
    }
    expect(agent.calls).toHaveLength(0)
    expect(bot.schedule.store.list(TEAM)).toHaveLength(0)
    expect(bot.watcher.store.list(TEAM)).toHaveLength(0)
    bot.close()
  })

  it("/config 属待归类能力：团队成员被角色门禁拦截（handler 内 isAdmin 校验为兜底）", async () => {
    const { bot, outbox } = makeBot()
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "/config show" }))
    expect(textsOf(outbox)).toContain("尚未归类")
    bot.close()
  })

  it("MR 检视群贴链接：团队成员收到待归类提示，不触发检视", async () => {
    const url = "https://codehub-g.huawei.com/team/repo/merge_requests/42"
    const { bot, outbox, agent } = makeBot({ reply: () => "RISK: low" })
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, groupId: MR_GID, text: `@服务经理Bot 请检视 ${url}` }))
    expect(textsOf(outbox)).toContain("尚未归类")
    expect(agent.calls).toHaveLength(0)
    expect(Object.keys(bot.mr.state())).toHaveLength(0)
    bot.close()
  })

  it("群聊/私聊不改变角色：同一团队成员两个场所都收到待归类提示", async () => {
    const { bot, outbox } = makeBot()
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "帮我查源码" }))
    const dmReply = outbox.frames.filter((f) => f.action === "im_send_text_message_to_single").at(-1)!
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, groupId: GID, text: "@服务经理Bot 帮我查源码" }))
    const groupReply = outbox.frames.filter((f) => f.action === "im_send_combine_forward_message_reply").at(-1)!
    expect(String(dmReply.params.text)).toContain("尚未归类")
    expect(String(groupReply.params.replyContent)).toContain("尚未归类")
    bot.close()
  })

  it("t10/F1：团队成员先走已发布 FAQ 检索——命中直接引用（与游客一致），未命中才回待归类提示", async () => {
    const { bot, outbox, agent, baseDir } = makeBot()
    const faq = path.join(baseDir, "data", "smbot-dev", "FAQ.md")
    mkdirSync(path.dirname(faq), { recursive: true })
    writeFileSync(faq, "# 权限\n怎么申请权限：找管理员开单。\n", "utf8")
    const lastReply = () => {
      const f = outbox.frames.at(-1)!
      return String(f.params.text ?? f.params.replyContent ?? "")
    }
    // 命中：直接引用已发布 FAQ，不再回待归类提示
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "怎么申请权限" }))
    expect(lastReply()).toContain("找管理员开单")
    expect(lastReply()).not.toContain("尚未归类")
    // 未命中：回待归类提示（文案与实现一致：FAQ 范围内可继续提问）
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "帮我查源码" }))
    expect(lastReply()).toContain("尚未归类")
    expect(lastReply()).toContain("已发布 FAQ 范围内的问题可继续直接提问")
    // 全程零 agent 调用（不拉起 Pi）
    expect(agent.calls).toHaveLength(0)
    // 游客行为不回归：同样命中直引
    await bot.orchestrator.safeHandle(msg({ sender: GUEST, text: "怎么申请权限" }))
    expect(lastReply()).toContain("找管理员开单")
    bot.close()
  })
})

describe("t10/F2：handleLockedLegacy 角色 fail-closed（不默认管理员）", () => {
  type LockedFn = (parsed: ReturnType<typeof msg>, q0: string, receiverId: string, isPrivate: boolean, chatKey: string, role?: string) => Promise<void>

  it("未传 role / 传入非法 role：按当前配置重算，TEAM 走团队门禁（FAQ 未命中回待归类），不进管理员流程", async () => {
    const { bot, outbox, agent } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "管理员全流程答案") })
    const locked = bot.orchestrator as unknown as { handleLockedLegacy: LockedFn }
    const lastReply = () => {
      const f = outbox.frames.at(-1)!
      return String(f.params.text ?? f.params.replyContent ?? "")
    }
    await locked.handleLockedLegacy(msg({ sender: TEAM, text: "帮我查源码" }), "帮我查源码", TEAM, true, `dm_${TEAM}`)
    expect(lastReply()).toContain("尚未归类")
    await locked.handleLockedLegacy(msg({ sender: TEAM, text: "再问一句" }), "再问一句", TEAM, true, `dm_${TEAM}`, "superadmin")
    expect(lastReply()).toContain("尚未归类")
    expect(agent.calls).toHaveLength(0)
    expect(textsOf(outbox)).not.toContain("管理员全流程答案")
    bot.close()
  })

  it("缺失 role 时按发送人角色重算（而非一刀切游客）：管理员照常全流程", async () => {
    const { bot, outbox, agent } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "管理员全流程答案") })
    const locked = bot.orchestrator as unknown as { handleLockedLegacy: LockedFn }
    await locked.handleLockedLegacy(msg({ sender: ADMIN, text: "普通问题" }), "普通问题", ADMIN, true, `dm_${ADMIN}`)
    expect(textsOf(outbox)).toContain("管理员全流程答案")
    expect(agent.calls.some((c) => !c.once)).toBe(true)
    bot.close()
  })
})

describe("t10/F3：入口管理员旁路按生效 admins 名单（显式接管贯通）", () => {
  it("admins 显式且不含 admin_acct：该账号不再未登记群唤醒，也不获管理员能力（按游客管道）", async () => {
    const { bot, outbox } = makeBot({ config: { admins: [USER], team_members: [] } })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: "999", text: "@服务经理Bot hi" }))
    expect(outbox.frames).toHaveLength(0)
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "/config show" }))
    expect(textsOf(outbox)).toContain("仅支持已发布 FAQ")
    bot.close()
  })

  it("admins 缺省（派生 admin_acct）时管理员入口行为不回归：未登记群照常放行并全流程回答", async () => {
    const { bot, outbox, agent } = makeBot({
      config: { admins: undefined, team_members: undefined },
      reply: (p) => (p.includes("意图分类器") ? "qa" : "管理员答案"),
    })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: "999", text: "@服务经理Bot 在吗" }))
    expect(textsOf(outbox)).toContain("管理员答案")
    expect(agent.calls.some((c) => !c.once)).toBe(true)
    bot.close()
  })
})

describe("延后执行沿用创建人角色（不换面孔）", () => {
  it("定时任务执行时把创建人工号+角色传到 agent 边界", async () => {
    const plan = { ok: true, label: "早报", cron: "0 9 * * *", instruction: "汇总昨日告警", confidence: 0.9 }
    const { bot, agent } = makeBot({
      reply: (p) => (p.includes("定时任务解析器") ? JSON.stringify(plan) : p.includes("无人值守的定时任务") ? "告警 3 条" : "qa"),
    })
    await bot.orchestrator.safeHandle(msg({ sender: USER, text: "/定时 每天9点汇总昨日告警" }))
    await bot.orchestrator.safeHandle(msg({ sender: USER, text: "好的" }))
    const runner = bot.makeScheduler()
    expect(runner.tasks).toHaveLength(1)
    await runner.runTask(runner.tasks[0]!)
    const sched = agent.calls.filter((c) => c.kind === "sched").at(-1)!
    expect(sched.requesterId).toBe(USER)
    expect(sched.role).toBe("admin")
    bot.close()
  })

  it("监听触发时沿用创建人（而非触发人）的工号+角色；存量规则缺角色时缺省传（fail-closed）", async () => {
    const plan = { ok: true, label: "提醒", from: [], keywords: ["EA.30已发布"], keywords_any: [], regex: "", instruction: "汇总", confidence: 0.9 }
    const { bot, agent } = makeBot({ reply: (p) => (p.includes("监听任务") ? "已汇总" : "qa") })
    bot.watcher.store.add(bot.watcher.build(plan, GID, ADMIN, { type: "group", id: GID }))
    bot.watcher.check(GID, GUEST, "EA.30已发布")
    await bot.watcher.idle()
    const watch = agent.calls.filter((c) => c.kind === "watch").at(-1)!
    expect(watch.requesterId).toBe(ADMIN)
    expect(watch.role).toBe("admin")
    // grandfathered：存量规则无 creator_role → 角色缺省传（下游按最保守策略处理）
    bot.watcher.store.add({ ...bot.watcher.build(plan, GID, "z00999999", { type: "group", id: GID }), creator_role: undefined })
    const calls = agent.calls.length
    bot.watcher.check(GID, GUEST, "EA.30已发布")
    await bot.watcher.idle()
    const legacy = agent.calls.slice(calls).find((c) => c.kind === "watch")!
    expect(legacy.requesterId).toBe("z00999999")
    expect(legacy.role).toBeUndefined()
    bot.close()
  })
})

describe("按来源建立会话并按原路回复（dm_/group_ 键、A/B 群隔离、私聊不进群）", () => {
  it("键名：私聊 dm_{工号}；群 group_{群}_{工号}", () => {
    expect(writableConvKey("", "H00914276")).toBe("dm_h00914276")
    expect(writableConvKey(GID, "h00914276")).toBe(`group_${GID}_h00914276`)
  })

  it("A 群与 B 群会话互不串上下文；私聊内容不进任何群", async () => {
    const gidB = "9998887770000011111"
    const { bot, agent } = makeBot({
      config: { group_whitelist: [GID, gidB] },
      reply: (p) => (p.includes("意图分类器") ? "qa" : "答案"),
    })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: GID, text: "@服务经理Bot 甲群独有问题" }))
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: gidB, text: "@服务经理Bot 乙群独有问题" }))
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "私聊独有问题" }))
    const qa = agent.calls.filter((c) => !c.once)
    const a = qa.find((c) => c.prompt.includes("甲群独有问题"))!
    const b = qa.find((c) => c.prompt.includes("乙群独有问题"))!
    const dm = qa.find((c) => c.prompt.includes("私聊独有问题"))!
    expect(a.chatKey).toBe(`chat|group_${GID}_${ADMIN}|public|main`)
    expect(b.chatKey).toBe(`chat|group_${gidB}_${ADMIN}|public|main`)
    expect(dm.chatKey).toBe(`chat|dm_${ADMIN}|public|main`)
    for (const p of [a.prompt, b.prompt]) {
      expect(p).not.toContain("私聊独有问题")
    }
    expect(a.prompt).not.toContain("乙群独有问题")
    expect(b.prompt).not.toContain("甲群独有问题")
    bot.close()
  })
})
