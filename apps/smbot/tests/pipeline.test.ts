
import { describe, expect, it } from "vitest"
import { decideInbound, shouldWriteWritableTranscript } from "../src/chat/pipeline.js"
import { replyMode } from "../src/chat/reply.js"
import { isResetCommand, SessionIdleTracker, resetAck } from "../src/session/idle.js"
import { parseWsMessage, isMentioned, stripBotMention, splitMessage } from "../src/chat/messaging.js"
import { DENY_NO_PERM_TEXT } from "../src/acl/index.js"

const GID = "1022664912033419453"
const ADMIN = "h00914276"
const ctx = {
  botDisplayName: "服务经理Bot",
  mentionNames: ["服务经理Bot"],
  selfSender: "p_autofixbot",
  publicSenderMaxRounds: 5,
  acl: {
    adminAcct: ADMIN,
    groupWhitelist: [GID],
    dmWhitelist: [],
    dmBlacklist: [],
    groupBlacklist: [],
    groupIdsLegacy: [],
  },
}

function msg(partial: Partial<{ sender: string; groupId: string; text: string; msgId: string; senderName: string; quoted_content: string }>) {
  return {
    sender: "t00100001", groupId: GID, text: "@服务经理Bot 你好", msgId: "m1",
    quoted_content: "", senderName: "张三", ...partial,
  }
}

describe("reply mode", () => {
  it("group quotes, dm direct", () => {
    expect(replyMode(false)).toBe("quote")
    expect(replyMode(true)).toBe("direct")
  })
})

describe("reset / idle", () => {
  it("recognizes reset commands", () => {
    expect(isResetCommand("新任务")).toBe(true)
    expect(isResetCommand("/新任务")).toBe(true)
    expect(isResetCommand("/会话重置")).toBe(true)
    expect(isResetCommand("/会话重置 当前")).toBe(true)
    expect(isResetCommand("你好")).toBe(false)
  })

  it("idle after 1800s", () => {
    const t = new SessionIdleTracker()
    expect(t.maybeIdleReset("dm_u1", 1000, 1800)).toBe(false)
    expect(t.peekIdle("dm_u1", 1000 + 1799, 1800)).toBe(false)
    expect(t.peekIdle("dm_u1", 1000 + 1800, 1800)).toBe(false) // 需要超过 idle，不是等于
    expect(t.maybeIdleReset("dm_u1", 1000 + 1801, 1800)).toBe(true)
  })
})

describe("inbound pipeline", () => {
  it("unregistered group is silent even when mentioned", () => {
    const r = decideInbound(msg({ groupId: "999", text: "@服务经理Bot 你好" }), ctx)
    expect(r.action).toBe("silent")
    expect(shouldWriteWritableTranscript(r)).toBe(false)
  })

  it("unmentioned group message only buffers in allowed group", () => {
    const r = decideInbound(msg({ text: "闲聊一句" }), ctx)
    expect(r.action).toBe("buffer_only")
    if (r.action === "buffer_only") expect(r.buffer.groupId).toBe(GID)
    expect(shouldWriteWritableTranscript(r)).toBe(false)
  })

  it("unmentioned in unregistered group stays silent and does not buffer", () => {
    const r = decideInbound(msg({ groupId: "999", text: "闲聊一句" }), ctx)
    expect(r.action).toBe("silent")
  })

  it("person deny replies 没有权限 and does not write transcript", () => {
    const r = decideInbound(msg({ text: "@服务经理Bot hi" }), {
      ...ctx,
      acl: { ...ctx.acl, memberBlacklistMap: { [GID]: ["t00100001"] } },
    })
    expect(r.action).toBe("deny_no_perm")
    if (r.action === "deny_no_perm") {
      expect(r.reply).toBe(DENY_NO_PERM_TEXT)
      expect(r.mode).toBe("quote")
    }
    expect(shouldWriteWritableTranscript(r)).toBe(false)
  })

  it("dm blacklist deny is direct 没有权限", () => {
    const r = decideInbound(msg({ groupId: "", sender: "z00804913", text: "hi" }), {
      ...ctx,
      acl: { ...ctx.acl, dmWhitelist: [ADMIN], dmBlacklist: ["z00804913"] },
    })
    expect(r.action).toBe("deny_no_perm")
    if (r.action === "deny_no_perm") {
      expect(r.mode).toBe("direct")
      expect(r.receiverId).toBe("z00804913")
    }
  })

  it("dm 白名单外（未拉黑）按游客放行进入游客管道，而不是拒绝", () => {
    const r = decideInbound(msg({ groupId: "", sender: "z00804913", text: "hi" }), {
      ...ctx,
      acl: { ...ctx.acl, dmWhitelist: [ADMIN], dmBlacklist: [] },
    })
    expect(r.action).toBe("handle")
    if (r.action === "handle") {
      expect(r.role).toBe("guest")
      expect(r.receiverId).toBe("z00804913")
    }
  })

  it("handle 结果带入口角色：管理员名单优先于团队成员名单", () => {
    const acl = { ...ctx.acl, admins: ["t00100001"], teamMembers: ["t00100001", "z00804913"] }
    const admin = decideInbound(msg({ text: "@服务经理Bot hi" }), { ...ctx, acl })
    const team = decideInbound(msg({ sender: "z00804913", text: "@服务经理Bot hi" }), { ...ctx, acl })
    const guest = decideInbound(msg({ sender: "x00000009", text: "@服务经理Bot hi" }), { ...ctx, acl })
    expect(admin.action === "handle" && admin.role).toBe("admin")
    expect(team.action === "handle" && team.role).toBe("team")
    expect(guest.action === "handle" && guest.role).toBe("guest")
    // 同一人私聊/群聊角色不变（仅会话键不同）
    const dm = decideInbound(msg({ sender: "z00804913", groupId: "", text: "hi" }), { ...ctx, acl })
    expect(dm.action === "handle" && dm.role).toBe("team")
  })

  it("admin always allowed including unregistered group", () => {
    const r = decideInbound(msg({ sender: ADMIN, groupId: "999", text: "@服务经理Bot 在吗" }), {
      ...ctx, acl: { ...ctx.acl, groupWhitelist: [] },
    })
    expect(r.action).toBe("handle")
    if (r.action === "handle") expect(r.convKey).toBe("group_999_h00914276")
  })

  it("reset command drops session and does not write transcript", () => {
    const r = decideInbound(msg({ text: "@服务经理Bot 新任务" }), ctx)
    expect(r.action).toBe("reset")
    if (r.action === "reset") {
      expect(r.reply).toBe(resetAck("服务经理Bot"))
      expect(r.mode).toBe("quote")
      expect(r.convKey).toBe("group_" + GID + "_t00100001")
    }
    expect(shouldWriteWritableTranscript(r)).toBe(false)
  })

  it("dm reset is direct", () => {
    const r = decideInbound(msg({ groupId: "", sender: ADMIN, text: "/会话重置" }), ctx)
    expect(r.action).toBe("reset")
    if (r.action === "reset") {
      expect(r.mode).toBe("direct")
      expect(r.convKey).toBe("dm_h00914276")
    }
  })

  it("skips self messages but may buffer in allowed group", () => {
    const r = decideInbound(msg({ sender: "p_AutoFixBot", text: "🤖【服务经理Bot】已回复" }), ctx)
    expect(r.action).toBe("skip_self")
    if (r.action === "skip_self") expect(r.buffer?.groupId).toBe(GID)
  })

  it("same person different places have different keys", () => {
    const g = decideInbound(msg({ text: "@服务经理Bot a" }), ctx)
    const d = decideInbound(msg({ groupId: "", sender: "t00100001", text: "a" }), ctx)
    expect(g.convKey).toBe("group_" + GID + "_t00100001")
    expect(d.convKey).toBe("dm_t00100001")
  })
})

describe("messaging", () => {
  it("parses weLinkMessage and mention", () => {
    const p = parseWsMessage({
      type: "weLinkMessage",
      func: "receiveIMMessage",
      data: { showText: "@服务经理Bot 你好", userAccount: "sip:h00914276@hw2014", groupId: GID, msgId: "9" },
    })
    expect(p?.sender).toBe("h00914276")
    expect(p?.text).toContain("你好")
    expect(isMentioned(p!.text, ["服务经理Bot"])).toBe(true)
    expect(isMentioned("服务经理Bot 请看", ["服务经理Bot"])).toBe(false)
    expect(stripBotMention("@服务经理Bot 你好", ["服务经理Bot"])).toBe("你好")
  })

  it("新品牌名置首时 @ 剥离不被泛化别名截断，且旧别名仍兼容", () => {
    // 与 smbot.config.example.json 的过渡名单同序：新全名必须在泛化「服务经理」之前，
    // 否则 @服务经理智能团队 会先被「服务经理」剥掉，问题残留「智能团队 …」。
    const names = ["服务经理智能团队", "服务经理Bot", "ServiceManagerBot", "服务经理"]
    expect(isMentioned("@服务经理智能团队 你好", names)).toBe(true)
    expect(stripBotMention("@服务经理智能团队 你好", names)).toBe("你好")
    expect(stripBotMention("@服务经理智能团队 /help", names)).toBe("/help")
    // 旧别名过渡期保留
    expect(isMentioned("@服务经理Bot 你好", names)).toBe(true)
    expect(stripBotMention("@服务经理Bot 你好", names)).toBe("你好")
    expect(stripBotMention("@服务经理 你好", names)).toBe("你好")
  })

  it("parses quote card", () => {
    const card = JSON.stringify({
      cardType: 65,
      cardContext: { preMsg: { content: "原消息" }, replyMsg: { content: "跟进一下" } },
    })
    const p = parseWsMessage({
      type: "weLinkMessage", func: "receiveIMMessage",
      data: { showText: card, userAccount: "h00914276", groupId: GID, msgId: "1" },
    })
    expect(p?.text).toBe("跟进一下")
    expect(p?.quoted_content).toBe("原消息")
  })

  it("splits long messages by line", () => {
    const text = "aaaa\n" + "b".repeat(20)
    expect(splitMessage(text, 10)[0]!.length).toBeLessThanOrEqual(10)
    expect(splitMessage("short", 10)).toEqual(["short"])
  })
})
