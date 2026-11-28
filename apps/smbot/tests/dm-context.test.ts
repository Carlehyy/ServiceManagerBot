import { describe, expect, it } from "vitest"
import { ADMIN, GID, USER, makeBot, msg } from "./helpers.js"

const sentTexts = (outbox: { frames: Array<{ params: Record<string, unknown> }> }) =>
  outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? f.params.content ?? ""))

async function say(bot: ReturnType<typeof makeBot>["bot"], text: string, sender = USER, groupId = "") {
  await bot.orchestrator.safeHandle(msg({ sender, groupId, text }))
  await bot.orchestrator.idle()
}

describe("私聊：同一人的上下文与会话", () => {
  it("闲聊后追问「我刚才发了什么」：路由和答疑的 prompt 都带本人前文，且闲聊与答疑共用同一个会话", async () => {
    const { bot, agent } = makeBot({
      reply: (p) => {
        if (p.includes("意图分类器")) return "qa"
        if (p.includes("请使用 chitchat skill")) return "你好呀，我是服务经理Bot"
        return "你先问了「你好」，然后问了「我刚才给你发了哪些消息呢」"
      },
    })
    await say(bot, "你好")
    await say(bot, "我刚才给你发了哪些消息呢")
    const router = agent.calls.filter((c) => c.once && c.prompt.includes("意图分类器")).at(-1)!
    expect(router.prompt).toContain("你好")
    expect(router.prompt).toContain("我是服务经理Bot") // 机器人上一轮的回复也在
    expect(router.prompt.split("我刚才给你发了哪些消息呢").length - 1).toBe(1) // 当前这条不重复进上下文
    const chat = agent.calls.filter((c) => !c.once)
    const chitchat = chat.find((c) => c.prompt.includes("请使用 chitchat skill"))!
    const qa = chat.find((c) => c.prompt.includes("请使用 group-answer skill"))!
    expect(qa.prompt).toContain("私聊最近记录")
    expect(qa.prompt).toContain("你好呀，我是服务经理Bot")
    expect(qa.chatKey).toBe(chitchat.chatKey) // A：同一个会话
    expect(qa.chatKey).toContain("dm_z00100001")
    bot.close()
  })

  it("群聊的闲聊仍是独立会话，且不带私聊历史", async () => {
    const { bot, agent } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "好的") })
    await say(bot, "你好", USER) // 私聊先留一条
    await say(bot, "@服务经理Bot 你好", USER, GID)
    await say(bot, "@服务经理Bot 怎么申请权限", USER, GID)
    const chat = agent.calls.filter((c) => !c.once)
    const groupChitchat = chat.find((c) => c.chatKey.startsWith("chitchat|group_"))
    const groupQa = chat.find((c) => c.chatKey.startsWith("chat|group_"))
    expect(groupChitchat).toBeTruthy()
    expect(groupQa).toBeTruthy()
    expect(groupQa!.chatKey).not.toBe(groupChitchat!.chatKey)
    expect(groupQa!.prompt).not.toContain("私聊最近记录")
    bot.close()
  })

  it("绝不跨人：别人的私聊内容不会出现在我的 prompt 里", async () => {
    const { bot, agent } = makeBot({
      reply: (p) => (p.includes("意图分类器") ? "qa" : p.includes("请使用 chitchat skill") ? "ADMIN-REPLY" : "答"),
    })
    await say(bot, "你好 ADMIN-SECRET", ADMIN)
    await say(bot, "我刚才发了什么", USER)
    for (const c of agent.calls) {
      if (c.prompt.includes("我刚才发了什么")) expect(c.prompt).not.toMatch(/ADMIN-SECRET|ADMIN-REPLY/)
    }
    bot.close()
  })
})

describe("答疑提示词里的 FAQ 路径", () => {
  it("是有效的绝对路径，不会被拼成 base\\base\\data\\FAQ.md", async () => {
    const { bot, agent, baseDir } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "答") })
    await say(bot, "怎么重置密码")
    const qa = agent.calls.find((c) => !c.once && c.prompt.includes("请使用 group-answer skill"))!
    const line = qa.prompt.split("\n").find((l) => l.startsWith("FAQ 知识库文件"))!
    const p = line.slice(line.lastIndexOf("）：") + 2).trim()
    expect(p).toMatch(/FAQ\.md$/)
    expect(p.startsWith(baseDir)).toBe(true)
    expect(p.split(baseDir).length - 1).toBe(1)
    bot.close()
  })
})

describe("出站兜底过滤接入编排", () => {
  it("答疑回复里的路径与权限拒绝字样不会发给用户", async () => {
    const leaked = "无法读取 FAQ 知识库文件（路径 D:\\h00914276\\个人项目\\ServiceManagerBot\\data\\FAQ.md 超出当前工作目录权限，读取被策略拒绝）。\n结论：请在登录页点击忘记密码。"
    const { bot, outbox } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : leaked) })
    await say(bot, "怎么重置密码")
    const all = sentTexts(outbox).join("\n")
    expect(all).toContain("请在登录页点击忘记密码")
    expect(all).not.toMatch(/D:\\|FAQ\.md|工作目录|策略拒绝/)
    bot.close()
  })

  it("整条都是泄露内容时回退通用话术，并且不写入 FAQ 待审", async () => {
    const { bot, outbox } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "读取被策略拒绝。") })
    await say(bot, "一个很奇怪的问题")
    const all = sentTexts(outbox).join("\n")
    expect(all).toContain("暂时没找到确切答案")
    expect(all).not.toContain("策略")
    bot.close()
  })
})