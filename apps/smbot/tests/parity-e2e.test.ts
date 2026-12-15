/** 对拍：消息编排端到端（wsbot.handle_message）+ 已下线命令 + MR / 协作 / 日志分析，全部走 outbox 测试替身。 */
import { describe, expect, it } from "vitest"
import { ADMIN, GID, MR_GID, USER, makeBot, msg } from "./helpers.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import { Orchestrator } from "../src/bot/orchestrator.js"

describe("编排：基础路由", () => {
  it("私聊答疑：收到表情 → qa prompt → 直发格式化回复", async () => {
    const { bot, outbox, agent } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "这是答案") })
    await bot.orchestrator.safeHandle(msg({ text: "怎么申请权限" }))
    expect(outbox.frames[0]!.action).toBe("im_add_emoji_reply")
    const last = outbox.frames.at(-1)!
    expect(last.action).toBe("im_send_text_message_to_single")
    expect(last.params.account).toBe(USER)
    expect(String(last.params.text)).toContain("这是答案")
    expect(agent.calls.some((c) => c.prompt.includes("怎么申请权限") && !c.once)).toBe(true)
  })

  it("群未 @ 只进缓冲不回复；@ 后引用回复且带群近况", async () => {
    const { bot, outbox, agent } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "群答案") })
    await bot.orchestrator.safeHandle(msg({ groupId: GID, text: "今天发布 EA.30" }))
    expect(outbox.frames).toHaveLength(0)
    await bot.orchestrator.safeHandle(msg({ groupId: GID, text: "@服务经理Bot 发布了什么" }))
    const reply = outbox.frames.at(-1)!
    expect(reply.action).toBe("im_send_combine_forward_message_reply")
    expect(String(reply.params.replyContent)).toContain("群答案")
    const qa = agent.calls.find((c) => !c.once)!
    expect(qa.prompt).toContain("今天发布 EA.30")
  })

  it("未登记群静默；名单外私聊按游客固定提示（无 Agent、无 FAQ，不拒绝也不放开能力）", async () => {
    const { bot, outbox } = makeBot()
    // 未登记群对非管理员静默（默认 sender USER 属管理员名单，会按 t10/F3 入口旁路放行，故用游客身份验证）
    await bot.orchestrator.safeHandle(msg({ sender: "x00000009", groupId: "999", text: "@服务经理Bot hi" }))
    expect(outbox.frames).toHaveLength(0)
    await bot.orchestrator.safeHandle(msg({ sender: "x00000009", text: "怎么申请权限" }))
    const texts = outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? "")).join("\n")
    expect(texts).toContain("未开通智能问答")
    // 只回本人，绝不进群
    expect(outbox.frames.every((f) => f.params.account === "x00000009" || f.params.receiverId === "x00000009")).toBe(true)
  })

  it("自身消息跳过；5 秒内重复消息只处理一次", async () => {
    const { bot, outbox } = makeBot({ reply: () => "qa" })
    await bot.orchestrator.safeHandle(msg({ sender: "p_smbot", text: "x" }))
    expect(outbox.frames).toHaveLength(0)
    await bot.orchestrator.safeHandle(msg({ text: "/help" }))
    const n = outbox.frames.length
    await bot.orchestrator.safeHandle(msg({ text: "/help" }))
    expect(outbox.frames.length).toBe(n)
  })

  it("/help 走模板；闲聊走 chitchat；取消无任务；新任务重置", async () => {
    const { bot, outbox, agent } = makeBot({ reply: () => "你好呀" })
    await bot.orchestrator.safeHandle(msg({ text: "/help" }))
    expect(String(outbox.frames.at(-1)!.params.text).length).toBeGreaterThan(20)
    await bot.orchestrator.safeHandle(msg({ text: "谢谢" }))
    expect(agent.calls.at(-1)!.prompt).toContain("chitchat")
    await bot.orchestrator.safeHandle(msg({ text: "/取消" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("没有正在进行的任务")
    await bot.orchestrator.safeHandle(msg({ text: "/新任务" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("已开启新任务")
  })

  it("3 秒合并：同一人连续两条合并为一条处理", async () => {
    const { bot, agent } = makeBot({ reply: (p) => (p.includes("意图分类器") ? "qa" : "ok") })
    bot.orchestrator.receive(msg({ text: "第一句" }))
    bot.orchestrator.receive(msg({ text: "第二句" }))
    await new Promise((r) => setTimeout(r, 60))
    await bot.orchestrator.idle()
    const qa = agent.calls.filter((c) => !c.once)
    expect(qa).toHaveLength(1)
    expect(qa[0]!.prompt).toContain("第一句 第二句")
    expect(Orchestrator.combine([msg({ text: "a" }), msg({ text: "b" })]).text).toBe("a b")
  })

  it("handler 异常被兜底为错误回复", async () => {
    const { bot, outbox } = makeBot({ reply: () => { throw new Error("boom") } })
    await bot.orchestrator.safeHandle(msg({ text: "/teamwork 一起排查" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toMatch(/出错|boom|失败|未能完成/)
  })
})

describe("已下线命令：固定回复，不转模型", () => {
  it("/定时、/监听、/autofix 命中固定下线文案（模板可自定义）；模型零调用", async () => {
    const { bot, outbox, agent } = makeBot({ reply: () => "不该出现的模型回答" })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "/定时 每天9点汇总昨日告警" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("定时任务功能已下线")
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "回复【张三】：/监听 有人说 X 时提醒我" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("消息监听功能已下线")
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: GID, text: "@服务经理Bot /自动修复 干跑" }))
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("/autofix（/自动修复）功能已下线")
    expect(agent.calls.length).toBe(0)
  })
})

describe("MR 检视群：免 @ 识别链接 → 表情 → 检视 → 结论表情 + 汇总", () => {
  const url = "https://codehub-g.huawei.com/team/repo/merge_requests/42"
  it("受理、去重、同仓库排队、队列查询", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { bot, outbox } = makeBot({ reply: async (p) => (p.includes("MR 检视执行者") ? (await gate, "RISK: low") : "qa") })
    await bot.orchestrator.safeHandle(msg({ groupId: MR_GID, text: `请检视 ${url}` }))
    expect(outbox.frames.at(-1)!.action).toBe("im_add_emoji_reply")
    await bot.orchestrator.safeHandle(msg({ groupId: MR_GID, text: `再贴一次 ${url}` }))
    const n = outbox.frames.length
    await bot.orchestrator.safeHandle(msg({ groupId: MR_GID, text: "https://codehub-g.huawei.com/team/repo/merge_requests/43" }))
    expect(outbox.frames.length).toBe(n + 1)
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("已排队")
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: MR_GID, text: "@服务经理Bot 检视队列" }))
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("排队中 1 个")
    release()
    await bot.mr.idle()
    const texts = outbox.texts()
    expect(texts.some((t) => t.includes("[勾]"))).toBe(true)
    expect(texts.some((t) => t.includes("风险等级：low"))).toBe(true)
    expect(bot.mr.state()["team/repo#42"]!.status).toBe("done")
    expect(bot.mr.state()["team/repo#43"]!.status).toBe("done")
  })

  it("403 直接提示；agent 无输出按失败处理（叉），不误报", async () => {
    const { bot, outbox } = makeBot({
      reply: () => "",
      codehub: Object.assign(new FakeCodeHub(), { checkAccess: async (_r: string, id: string) => (id === "1" ? "403" as const : "ok" as const) }),
    })
    await bot.orchestrator.safeHandle(msg({ groupId: MR_GID, text: "https://codehub-g.huawei.com/a/b/merge_requests/1" }))
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("403")
    await bot.orchestrator.safeHandle(msg({ groupId: MR_GID, text: "https://codehub-g.huawei.com/a/b/merge_requests/2" }))
    await bot.mr.idle()
    expect(outbox.texts().some((t) => t.includes("[叉]"))).toBe(true)
    expect(bot.mr.state()["a/b#2"]!.status).toBe("fail")
  })
})

describe("协作与日志分析", () => {
  it("/teamwork 进入后普通消息走协作，再次 /teamwork 退出", async () => {
    const { bot, outbox, agent } = makeBot({ reply: () => "协作回复" })
    await bot.orchestrator.safeHandle(msg({ text: "/teamwork 排查 502" }))
    expect(outbox.texts().join("\n")).toContain("协作回复")
    await bot.orchestrator.safeHandle(msg({ text: "继续看下网关" }))
    expect(agent.calls.at(-1)!.kind).not.toBe("once")
    expect(agent.calls.some((c) => c.prompt.includes("意图分类器"))).toBe(false)
    await bot.orchestrator.safeHandle(msg({ text: "/teamwork" }))
    expect(outbox.texts().at(-1)).toMatch(/退出|结束/)
  })

  it("/日志分析 无附件先提示上传", async () => {
    const { bot, outbox } = makeBot()
    await bot.orchestrator.safeHandle(msg({ text: "/日志分析 看下崩溃" }))
    expect(outbox.texts().at(-1)).toContain("请发送日志压缩包")
  })
})
