/** 对拍：消息编排端到端（wsbot.handle_message）+ 监听 / 定时 / MR / 协作 / 日志分析，全部走 outbox 测试替身。 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { ADMIN, GID, MR_GID, TEAM, USER, makeBot, msg } from "./helpers.js"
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

  it("未登记群静默；名单外私聊按游客回复（仅公开 FAQ，不拒绝也不放开能力）", async () => {
    const { bot, outbox } = makeBot()
    // 未登记群对非管理员静默（默认 sender USER 属管理员名单，会按 t10/F3 入口旁路放行，故用游客身份验证）
    await bot.orchestrator.safeHandle(msg({ sender: "x00000009", groupId: "999", text: "@服务经理Bot hi" }))
    expect(outbox.frames).toHaveLength(0)
    await bot.orchestrator.safeHandle(msg({ sender: "x00000009", text: "怎么申请权限" }))
    const texts = outbox.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? "")).join("\n")
    expect(texts).toContain("仅支持已发布 FAQ")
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

describe("监听：创建 → 确认 → 命中执行 → 结果卡片进 outbox", () => {
  it("全流程", async () => {
    const plan = { ok: true, label: "发布提醒", from: [], keywords: ["EA.30已发布"], keywords_any: [], regex: "", instruction: "汇总发布内容", confidence: 0.9 }
    const { bot, outbox } = makeBot({
      reply: (p) => (p.includes("监听规则解析器") ? JSON.stringify(plan) : p.includes("监听任务") ? "已汇总" : "qa"),
    })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: GID, text: "@服务经理Bot /监听 有人说「EA.30已发布」时汇总发布内容" }))
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("请确认")
    await bot.orchestrator.safeHandle(msg({ sender: USER, groupId: GID, text: "@服务经理Bot 是" }))
    // 待确认按「群+人」隔离（与 Python 一致）：别人说「是」看不到管理员的待确认项
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("当前没有待确认的任务或规则")
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: GID, text: "@服务经理Bot 是" }))
    expect(String(outbox.frames.at(-1)!.params.replyContent)).toContain("✅ 已创建")
    expect(bot.watcher.store.list(ADMIN)).toHaveLength(1)
    const before = outbox.frames.length
    bot.orchestrator.receive(msg({ sender: USER, groupId: GID, text: "通知：EA.30已发布" }))
    await bot.watcher.idle()
    const card = outbox.frames.slice(before).find((f) => String(f.params.text ?? "").includes("已汇总"))!
    expect(card.params.account).toBe(GID)
    expect(String(card.params.text)).toContain("发布提醒")
    // 冷却期内不重复触发
    expect(bot.watcher.check(GID, USER, "EA.30已发布")).toHaveLength(0)
  })

  it("无待确认时批复给出明确提示；团队成员建监听被拒并提示待归类", async () => {
    const { bot, outbox } = makeBot()
    await bot.orchestrator.safeHandle(msg({ text: "确认" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("当前没有待确认的任务或规则")
    await bot.orchestrator.safeHandle(msg({ sender: TEAM, text: "/监听 有人说 X 时提醒我" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("尚未归类")
    expect(bot.watcher.store.list(TEAM)).toHaveLength(0)
  })
})

describe("定时：私聊创建 → 确认 → 调度器到点执行 → 结果私发", () => {
  it("全流程（隔离数据目录，不碰现网 tasks.json）", async () => {
    const plan = { ok: true, label: "早报", cron: "0 9 * * *", instruction: "汇总昨日告警", confidence: 0.9 }
    const { bot, outbox, baseDir } = makeBot({
      reply: (p) => (p.includes("定时任务解析器") ? JSON.stringify(plan) : p.includes("无人值守的定时任务") ? "告警 3 条" : "qa"),
    })
    await bot.orchestrator.safeHandle(msg({ text: "/定时 每天9点汇总昨日告警" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("cron=`0 9 * * *`")
    await bot.orchestrator.safeHandle(msg({ text: "修改" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("请把新的时间描述发我")
    await bot.orchestrator.safeHandle(msg({ text: "好的" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("✅ 已创建")
    const file = path.join(baseDir, "data", "smbot-dev", "tasks_user.json")
    expect(existsSync(file)).toBe(true)
    expect(existsSync(path.join(baseDir, "data", "tasks.json"))).toBe(false)
    const task = JSON.parse(readFileSync(file, "utf8")).tasks[0]
    const runner = bot.makeScheduler()
    expect(runner.tasks.map((t) => t.id)).toEqual([task.id])
    await runner.runTask(runner.tasks[0]!)
    const report = outbox.frames.at(-1)!
    expect(report.params.account).toBe(USER)
    expect(String(report.params.text)).toContain("告警 3 条")
    // 执行记录：结果全文 / 状态 / 耗时 / 投递（无收件人行为 none）
    const runsFile = path.join(baseDir, "data", "smbot-dev", "scheduler_runs.jsonl")
    const rec = JSON.parse(readFileSync(runsFile, "utf8").trim())
    expect(rec).toMatchObject({ task_id: task.id, status: "ok", attempts: 1, delivery_status: "none", recipients: [] })
    expect(rec.result).toBe("告警 3 条")
    expect(rec.duration_ms).toBeGreaterThanOrEqual(0)
  })

  it("带「收件人：」行：执行成功后逐个私聊收件人，不再发管理员简报，执行记录留投递明细", async () => {
    const plan = { ok: true, label: "早报", cron: "0 9 * * *", instruction: "汇总昨日告警\n收件人：h00914276,z00100001", confidence: 0.9 }
    const { bot, outbox, baseDir } = makeBot({
      reply: (p) => (p.includes("定时任务解析器") ? JSON.stringify(plan) : p.includes("无人值守的定时任务") ? "告警 3 条" : "qa"),
    })
    await bot.orchestrator.safeHandle(msg({ text: "/定时 每天9点汇总昨日告警" }))
    const preview = String(outbox.frames.at(-1)!.params.text)
    expect(preview).toContain("执行成功后私聊 h00914276、z00100001（共 2 人）")
    await bot.orchestrator.safeHandle(msg({ text: "好的" }))
    expect(String(outbox.frames.at(-1)!.params.text)).toContain("✅ 已创建")
    const file = path.join(baseDir, "data", "smbot-dev", "tasks_user.json")
    const task = JSON.parse(readFileSync(file, "utf8")).tasks[0]
    expect(task.recipients).toEqual(["h00914276", "z00100001"])
    expect(task.notify_on).toBe("never")
    const runner = bot.makeScheduler()
    const before = outbox.frames.length
    await runner.runTask(runner.tasks[0]!)
    const sent = outbox.frames.slice(before)
    expect(sent.map((f) => f.params.account)).toEqual(["h00914276", "z00100001"])
    for (const f of sent) expect(String(f.params.text)).toBe("告警 3 条")
    const rec = JSON.parse(readFileSync(path.join(baseDir, "data", "smbot-dev", "scheduler_runs.jsonl"), "utf8").trim())
    expect(rec).toMatchObject({
      status: "ok", delivery_status: "ok",
      recipients: [{ id: "h00914276", status: "sent" }, { id: "z00100001", status: "sent" }],
    })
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
