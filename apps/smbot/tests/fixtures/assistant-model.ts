import { replyExample } from "./reply-examples.mjs"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { ModelStorage } from "../../src/model-config/storage.js"
import { runtimeDataPath } from "../../src/paths.js"
import { decisionDraftSchema } from "../../src/smart-routing/decision.js"

export function seedAssistantModel(baseDir: string, id: number) {
  new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated")).write(id, {
    version: 1,
    revision: 1,
    providers: [
      {
        name: "离线演示",
        id: randomUUID(),
        endpoint: "https://offline.invalid/v1",
        protocol: "openai",
        enabled: true,
        kind: "chat",
        apiKey: "",
        engineId: "",
        models: [
          { slot: "chat", name: "离线演示", preferred: true, images: true },
          { slot: "chat", name: "离线备用", preferred: false },
        ],
      },
    ],
  })
}

// A deterministic provider fixture only. Reads must travel back through Pi before
// the next tool call can use any resource ID or revision.
function projectStep(
  text: string,
  context: string,
  toolText?: string,
): string | { name: string; args: object } | undefined {
  if (text.replace(/^在「测试[甲乙]」电脑上，/u, "在测试甲电脑上") === "在测试甲电脑上先执行 echo FLOW_A，然后根据输出执行第二条命令，再取回 ~/flow.txt") {
    if (toolText) return toolText.includes('"version"') ? "已创建并取回文件。" : "进度和结果请查看操作卡。"
    const data = context.split("本任务已完成步骤（仅数据）").at(1) ?? ""
    if (data.includes("FLOW_B")) return { name: "download_file", args: { path: "~/flow.txt" } }
    const command = data.includes("FLOW_A") ? "echo FLOW_B > flow.txt && cat flow.txt" : "echo FLOW_A"
    return { name: "prepare_command", args: { command } }
  }
  if (toolText?.startsWith("已加入预览")) return "已准备好变更。"
  if (["生成一份月度版本报告", "修订这份报告，调整到第二版", "修订这份报告，调整到第三版"].includes(text)) {
    const actual = text.includes("第三版") ? 96 : text.includes("第二版") ? 94 : 92
    return ["# 月度版本报告", "", "## 复核", "", "交付 " + actual + " 件。", "",
      "| 月份 | 实际（件） | 达成率 |", "|---|---|---|", "| 一月 | " + actual + " | " + actual + "% |", "",
      "## 月度趋势", "", "~~~smbot-chart", JSON.stringify({
        version: 2, type: "bar", title: "月度计划与实际", unit: "件", series: ["计划", "实际"],
        points: [{ label: "一月", values: [100, actual] }],
      }), "~~~"].join("\n")
  }
  if (text === "生成一份数据分析报告") return "# 交付统计\n\n## 核对范围\n\n第一批 25 件，第二批 75 件。\n\n" +
    replyExample("展示对照：一月 计划 12件 实际 10件；二月 计划 18件 实际 19件")!.split("\n\n")[0]
  if (text === "修订这份报告，增加合计" || text === "这份报告里第一批多少件") {
    const file = JSON.parse(context.split("\n")[1]!).file
    if (!file?.text.includes("第一批 25 件")) return "未收到原报告"
    return text.startsWith("修订") ? file.text + "\n\n合计 100 件。" : "第一批共 25 件。"
  }
  if (context.includes("本轮附件.txt")) {
    if (context.includes("Forecast: 23 tasks")) return "第 2 页预测有 23 项任务。"
    if (context.includes("仅预览，未读取内容")) return "附件可预览，本轮没有收到原件内容。"
    return "已收到选中的附件内容。"
  }
  if (text === "演示工具处理过程") return toolText ? "工具处理结束。" : { name: "list_projects", args: { q: "统计演练" } }
  if (text === "查询统计演练项目") {
    if (!toolText) return { name: "list_projects", args: { q: "统计演练" } }
    const item = JSON.parse(toolText).items?.[0]
    if (item && !item.taskId) return { name: "list_tasks", args: { projectId: item.projectId } }
    return "查询完成。"
  }
  if (text === "生成验收周报.md 文件" || text === "把上一份文件改为复核通过") {
    if (toolText) return "周报已整理。"
    const edit = text.startsWith("把")
    const input = JSON.parse(context.split("\n")[1]!).file
    return { name: "deliver_file", args: { name: "验收周报.md",
      text: edit ? input.text.replace("待复核", "复核通过") : "## 进展\n\n待复核" } }
  }
  if (text === "整理会话摘要" && context.includes('"previous":')) {
    const { previous, history } = JSON.parse(context.split("\n")[1]!)
    const pending = history.map((m: { text: string }) => m.text.match(/待确认事项：[^。]+/u)?.[0]).filter(Boolean)
    return JSON.stringify({ summary: [previous, ...pending].filter(Boolean).join("。") || "已整理早期对话。" })
  }
  if (text === "生成用户画像" || text === "复核用户画像") {
    const { messages, candidates } = JSON.parse(context.split("\n")[1]!)
    if (candidates) return JSON.stringify({ keep: candidates.map((c: { id: number }) => c.id) })
    const refs = messages.filter((m: { text: string }) => m.text.includes("读书会")).map((m: { id: number }) => m.id)
    return JSON.stringify({ items: refs.length ? [
      { category: "focus", text: "你正在筹备读书会。", refs: refs.slice(0, 1) },
      { category: "discovery", text: "你在多次对话中准备读书会，可以把共用环节整理为清单。", refs: refs.slice(0, 2) },
    ] : [] })
  }
  if (text === "反思表达偏好") {
    const {utterance} = JSON.parse(context.split("\n")[1]!)
    return utterance.includes("开门见山") ? JSON.stringify({cue:"conclusion",quote:utterance}) : "null"
  }
  if (text==="怎样做好回访？" || text==="如何安排复盘？") {
    return context.includes("先给结论，再展开说明") ? "先说结论，先确认对方的实际诉求。" : "可以分几个步骤准备。"
  }
  if (/^(太长了|不对，先给结论|以后回答请开门见山|以后回答请分点写)/u.test(text)) return "我会调整回答方式。"
  if (text === "提炼已采用的个人技能") {
    if (context.includes("周报") && context.includes("结论优先"))
      return JSON.stringify({ topic: "周报", steps: ["conclusion", "progress", "concise"] })
    return context.includes("周报") ? JSON.stringify({ topic: "周报", steps: ["risk", "progress", "evidence"] }) : "null"
  }
  if (/^帮我写内部周报[：:]/u.test(text)) {
    if (text.includes("顺序核对")) return "进展：已回访\n结论：通过\n风险：无"
    if (text.includes("顺序偏差")) return "风险：未核实。\n后续安排另议。"
    if (context.includes("先给结论，再展开说明")) return "经验已应用。先说结论，再列进展。"+text.slice(8)
    const learned = context.includes('"name":"周报"')
    if (learned && text.includes("分行演示")) return "进展：第六期\n结论：验收通过\n风险：无"
    if (learned && context.includes("先给出结论或推荐方案")) return "沿用周报方法。结论优先，摘要：" + text.slice(8)
    return (learned ? "沿用周报方法" : "周报草稿") + "。风险待核实。本期进展及依据：" + text.slice(8)
  }
  if (text === "继续跟进") return context.split("当前跟进事项（仅作背景）")[1]?.split("\n")[0] ?? "未选择跟进事项"
  if (text === "还有哪些待确认事项？") return JSON.parse(context.split("\n")[1]!).summary || "暂无摘要"
  if (text.startsWith("查看已启用偏好")) return JSON.parse(context.split("\n")[1]!).memory || "暂无偏好"
  if (text === "我平时喜欢先看结论") return { name: "remember", args: { preference: "先看结论" } }
  if (text.startsWith("记住：")) return { name: "remember", args: { preference: text.slice(3) } }
  if (toolText?.startsWith("{")) {
    const receipt = JSON.parse(toolText)
    if (receipt.ok !== undefined) return receipt.text ?? receipt.error
  }
  const create = text.match(/^创建(空?)项目[：:]\s*(.+)$/)
  const plan = (title: string, i: number) => ({ title, start: "2028-03-0" + (1 + i), due: "2028-03-0" + (2 + i) })
  if (create && !create[1] && /^排障演练[甲乙丙丁]$/u.test(create[2]!)) {
    const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
    const tasks = ["复现故障", "定位根因"].map((name, i) => ({
      title: name + create[2]!.slice(-1), start: day(0), due: day(i + 3),
    }))
    return { name: "create_project", args: { name: create[2], tasks } }
  }
  if (create?.[1]) return { name: "create_project", args: { name: create[2] } }
  if (create)
    return {
      name: "create_project",
      args: {
        name: create[2],
        tasks: ["整理名单", "逐一回访", "汇总反馈"].map(plan),
      },
    }
  if (text === "给刚才的项目补充任务：复核、归档") {
    const history = JSON.parse(context.split("\n")[1]!).history
    const q = history.at(-1)?.text.match(/创建项目「([^」]+)」/)?.[1]
    if (!q) return "请提供项目名称"
    if (!toolText) return { name: "list_projects", args: { q, owned: true } }
    const { items, total } = JSON.parse(toolText)
    if (total !== 1) return "请确认项目名称"
    return {
      name: "create_tasks",
      args: { projectId: items[0].projectId, projectRevision: items[0].revision, tasks: ["复核", "归档"].map(plan) },
    }
  }
  const task = text.match(/^在「(.+)」新建任务「(.+)」，截止(\d{4}-\d{2}-\d{2})(?:，分派给(\w+))?$/)
  const update = text.match(/^把「(.+)」进度更新为(\d+)%$/)
  const list = text.startsWith("列出我负责的逾期任务")
  if (!task && !update && !list) return
  if (!toolText) {
    if (task) return { name: "list_projects", args: { q: task[1], owned: true } }
    return { name: "list_tasks", args: list ? { mine: true, status: "overdue" } : { mine: true, q: update![1] } }
  }
  const { items, total } = JSON.parse(toolText)
  if (list) return "我负责的逾期任务共 " + total + " 项。" + items.map((t: { title: string }) => t.title).join("、")
  if (total !== 1) return "没有找到唯一匹配的项目或任务。"
  const row = items[0]
  if (task)
    return {
      name: "create_task",
      args: {
        projectId: row.projectId,
        projectRevision: row.revision,
        title: task[2],
        start: task[3],
        due: task[3],
        assignee: task[4],
      },
    }
  return {
    name: "update_task_progress",
    args: { taskId: row.taskId, revision: row.revision, progress: Number(update![2]) },
  }
}

// A second provider scenario exercises dependent writes, a tool batch in one
// model message, and re-reading the stored result before a natural stop.
function followProject(receipts: { content: string }[]) {
  const rows = receipts.map((r) => JSON.parse(r.content))
  if (rows.some((r) => r.ok === false)) return "项目操作未完成"
  if (!rows.length) return { name: "create_project", args: { name: "联动验收" } }
  const { projectId, revision: projectRevision } = rows[0]
  const task = (title: string) => ({
    name: "create_task",
    args: {
      projectId,
      projectRevision,
      title,
      start: "2028-03-01",
      due: "2028-03-02",
    },
  })
  const last = rows.at(-1)
  switch (rows.length) {
    case 1:
      return [task("收集需求"), task("复核需求")]
    case 3:
      return { name: "get_task", args: { taskId: rows[1].taskId } }
    case 4:
      return { name: "update_task_progress", args: { taskId: last.taskId, revision: last.revision, progress: 60 } }
    case 5:
      return task("归档成果")
    case 6:
      return { name: "list_tasks", args: { projectId } }
    case 7:
      return { name: "get_project", args: { projectId } }
    default:
      return "已核对「" + last.name + "」的 " + last.total + " 项任务，平均进度 " + last.averageProgress + "%。"
  }
}

// Exercise Pi's actual OpenAI adapter, tool call loop and sandbox without a network.
let failedDrafts = 0
export const assistantPreviewFetch: typeof fetch = async (_url, init) => {
  const { model, messages, tools } = JSON.parse(String(init?.body))
  const last = messages.at(-1)
  const result = last.role === "tool"
  const useTool = !result && JSON.stringify(messages.slice(0, -1)).replaceAll('\\"', '"').includes('"file":{')
  const delegate = tools?.find((t: { function: { name: string } }) => t.function.name === "message_bot")
  const request = JSON.stringify(last.content)
  const roster: { target: string; name: string; shared: boolean }[] = delegate
    ? JSON.parse(delegate.function.description.split("Directory: ")[1])
    : []
  const chosen =
    roster.find((d) => request.includes(d.name)) ??
    roster.find((d) => !d.shared) ??
    roster.find((d) => d.name.includes("成员助手")) ??
    roster[0]
  const handoff = !result && chosen && /委派|派给|交给/.test(request)
  const code =
    'const sum = file.text.trim().split(/[,\\s]+/).reduce((s,n)=>s+Number(n),0); return {text:String(sum),file:{name:"合计.txt",text:String(sum)}}'
  const content = messages.findLast((m: { role: string }) => m.role === "user").content
  const text = typeof content === "string" ? content : content[0].text
  if (result && text === "演示工具处理过程") await delay(3800, undefined, { signal: init?.signal ?? undefined })
  if (text === "模拟慢回复") await delay(5000, undefined, { signal: init?.signal ?? undefined })
  if (text === "模拟断连" && model === "离线演示") throw Object.assign(Error("reset"), { code: "ECONNRESET" })
  if (text === "模拟限流" && model === "离线演示") return new Response(null, { status: 429 })
  const batch = text.match(/^把我负责的逾期任务进度更新为(\d+)%$/)
  const rows =
    batch && result && last.content.startsWith("{") && !JSON.parse(last.content).preview
      ? JSON.parse(last.content)
      : undefined
  const plugin = () => {
    // Exercise the real tool loop, including a second model call after listing.
    if (messages.some((m: {role: string; content: string}) => m.role === "system" && m.content.includes("本轮仅处理本人个人目录"))) {
      const dir = text.includes("工单") ? "工单" : ""
      if (text.includes("删除")) return result ? "请核对删除清单。" :
        { name: "trash_file", args: { path: "清单.csv" } }
      if (text.includes("资料.pdf")) return result ? "收到选页。" : { name: "read_file", args: { path: "资料.pdf" } }
      if (!result) return { name: "list_directory", args: { path: dir } }
      if (/汇总/.test(text) && last.content.includes("entries")) return {
        name: "summarize_table", args: { paths: ["工单/本月.csv"], groupBy: "部门", sum: "金额", output: "工单/月报.csv" },
      }
      return "已核对本次工具返回的数据。"
    }
    const context = messages.find((m: {role:string})=>m.role==="user").content
    if (text === "故障排查怎么安排？")
      return messages.some((m: {role:string;content:string}) => m.role === "system" && m.content.includes("先复现故障"))
        ? "建议先复现故障，记录现象后再定位原因。" : "请说明故障范围。"
    if (text==="查看插件技能") return String(context).split("技能说明：")[1] ?? "未加载插件技能"
    const marketExamples: Record<string, [string, Record<string, unknown>]> = {
      '把 10 英里换算成公里': ['convert_unit', { value: 10, from_unit: 'mi', to_unit: 'km' }],
      '给我今天的每日英语': ['daily_english', {}],
    }
    if (Object.hasOwn(marketExamples, text)) {
      if (result) return last.content
      const [name,args] = marketExamples[text]!
      const tool = tools?.find((t: {function:{name:string}}) => t.function.name.endsWith('__'+name))
      return tool ? { name:tool.function.name, args } : '本轮未提供此插件工具'
    }
    const qr = text.match(/^生成二维码：(.+)$/)
    if (qr) {
      if (result) return last.content
      const tool = tools?.find((t: {function:{name:string}}) => t.function.name.endsWith("__make_qrcode"))
      return tool ? { name:tool.function.name, args:{content:qr[1]} } : "本轮未提供此插件工具"
    }
    if(/GitHub|Issue|拉取请求|私库|PR/i.test(text)){
      if(result)return last.content.startsWith("已加入预览")?"请确认":"查询结果："+last.content
      const number=Number(text.match(/\d+/)?.[0]??1)
      const title=text.match(/标题是「([^」]+)」/)?.[1]
      const body=text.match(/(?:原文|正文)是「([^」]+)」/)?.[1]
      const suffix=title?"create_issue":body?"add_issue_comment":/PR|拉取请求/.test(text)?"list_pull_requests":/列出.*Issue/.test(text)?"list_issues":/私库/.test(text)?"list_repositories":"get_issue"
      const tool=tools?.find((t:{function:{name:string}})=>t.function.name.endsWith("__"+suffix))
      if(!tool)return "本轮未提供此插件工具"
      return {name:tool.function.name,args:title?{title,body}:body?{number,body}:suffix==="get_issue"?{number}:{}}
    }
    const action=text.match(/^(保存笔记|读取笔记|小鲁班发送)：([^：]+)(?:：(.+))?$/)
    if(!action)return
    if(result)return last.content.startsWith("已加入预览") ? "请确认" : "笔记查询结果：" + last.content
    const [,kind,title,body]=action
    const suffix=kind==="保存笔记"?"save":kind==="读取笔记"?"read":"send_welink_message"
    const tool=tools?.find((t:{function:{name:string}})=>t.function.name.endsWith("__"+suffix))
    if(!tool)return "本轮未提供此插件工具"
    return {name:tool.function.name,args:kind==="小鲁班发送"?{text:title}:{title,text:body}}
  }
  const routing = () => {
    if (text !== "处理事件中枢事项") return
    const context = messages.find((message: {role:string}) => message.role === "user").content
    if (context.includes("事件处理方案草稿")) {
      const channels = JSON.parse(context.split("\n").find((line:string)=>line.startsWith("通道：")).slice(3))
      if (!channels.length) return JSON.stringify({question:"请先接入通道。"})
      return JSON.stringify({rules:[{name:"核实内部安排",channel:channels[0].id,eventType:"created",agent:"assistant",attention:"urgent",instruction:"先列出内部安排"}],fallback:true,askWhen:"涉及承诺先问我",principles:"核实资料"})
    }
    if (context.includes("讨论本张待决卡")) return JSON.stringify({
      reply:"仅起草内部安排，不会发送。",decision:context.includes('本人本轮："仅整理')?"仅整理内部安排，不对外发送。":""
    })
    if (!context.includes("智能路由超级助手")) return JSON.stringify({ status:"completed", summary:"离线演示已按决定整理安排，实际交付待核实。", evidence:"本人决定" })
    if (context.includes('"kind":"answer"')) return JSON.stringify({ action:"handle", reason:"已收到决定", instruction:"整理安排" })
    const event = JSON.parse(context.split("\n").find((line: string) => line.startsWith("外部事件："))!.slice("外部事件：".length)) as {
      title: string; summary?: string; body?: string; data?: { previewDecision?: unknown }
    }
    const example = decisionDraftSchema.safeParse(event.data?.previewDecision)
    if (example.success) return JSON.stringify({ action: "ask", reason: event.summary || example.data.question, brief: example.data })
    const quote = (event.body?.split("\n")[0] ?? event.title).trim().slice(0, 200)
    return JSON.stringify({ action: "ask", reason: "现有材料需要你确定下一步处理范围。", brief: {
      question: "是否先整理内部安排？", background: "事件中枢收到「" + event.title.slice(0, 160) + "」。",
      analysis: "已查看来信。实际交付和客户确认仍待核实。",
      whyYou: "是否整理方案或先补资料，需要你确定处理范围。",
      defer: "事项会留在待办，收到决定后继续。", recommendation: "先整理内部安排，便于核对后续动作。",
      recommended: 0, evidence: quote.length >= 4 ? [quote] : [],
      options: [
        { label: "整理安排", benefit: "可以尽快核对下一步", tradeoff: "仍需补核实际交付", scope: "只起草内部安排，不外发，也不标记交付" },
        { label: "先核实信息", benefit: "可以减少返工", tradeoff: "安排要等资料补齐", scope: "仅列待核实信息和凭证" },
      ],
    } })
  }
  // Read only the synthetic snapshot supplied by the platform, never infer completion from a draft.
  function eventAnswer(){
    if(!text.includes("事件中枢")) return
    for(const message of messages){
      if(typeof message.content!=="string")continue
      const match=/^工作事项快照（只读数据）(.+)$/m.exec(message.content)
      if(!match)continue
      try{
        const item=JSON.parse(match[1]!).事项?.[0]
        const task=item?.项目任务
        if(typeof task?.progress!=="number")return "未找到可见的关联任务。"
        return "关联任务「"+task.title+"」进度 "+task.progress+"%。"+(task.progress===100?
          "项目中已登记完成。":"实际交付仍待核实，未对外发送。")
      }catch{return "无法核实项目进度。"}
    }
  }
  function chatStep() {
    if (text === "概括并拟回复") {
      const data = messages.find((m: { role: string }) => m.role === "user").content
      const { incoming, history, style } = JSON.parse(data.slice(data.indexOf("\n") + 1))
      if (incoming[0] === "手动拟回复演练" && failedDrafts++ < 3) {
        return JSON.stringify({ summary: "同事请你检查新安排" })
      }
      if (incoming[0] === "拟稿重试演练" && !JSON.stringify(messages).includes("请紧凑回答")) {
        return JSON.stringify({ summary: "正在演练私聊拟稿重试" })
      }
      const previous = history.findLast((m: { sample?: string }) => m.sample)?.text
      if (style?.openings?.length) return JSON.stringify({
        summary: "同事提到" + incoming.join("、").slice(0, 100),
        draft: style.openings[0] + "，我先看一下" + (style.emoji[0] ?? "。"),
      })
      return JSON.stringify({ summary: "同事提到" + incoming.join("、").slice(0, 100),
        draft: previous ? "关于之前说的“" + previous.slice(0, 50) + "”，我再核对一下。" : "收到，我先看一下。" })
    }
    if (text === "概括新私聊") {
      const data = messages.find((m: { role: string }) => m.role === "user").content
      const rows = JSON.parse(data.slice(data.indexOf("\n") + 1)) as string[]
      return "同事提到" + rows.join("、").slice(0, 100)
    }
    const send = text.match(/^(?:告诉|通知|私聊|发给)([^，：]+)[，：]([\s\S]+)$/u)
    if (send) return result ? "请核对私聊。" : {
      name: "prepare_team_message", args: { recipients: send[1].split(/[、和]/u), text: send[2] },
    }
    const history = text.match(/^查看我和(.+?)的聊天记录(?:，搜索(.+))?$/u)
    if (history) {
      if (!result) return { name: "read_team_chat", args: { peer: history[1], keyword: history[2] } }
      const rows = JSON.parse(last.content).messages as { from: string; text: string }[]
      return rows.map(m => m.from + " · " + m.text).join("\n") || "没有符合条件的私聊。"
    }
  }
  function computerBatch() {
    if (text !== "在「测试甲」和「测试乙」电脑上，分别在各自主目录创建 batch.txt，内容为单独一行 BOTH。请为两台电脑各自生成并执行命令。") return
    if (!result) return { name: "list_computers", args: {} }
    if (!last.content.startsWith("[")) return "请查看两台电脑的操作结果。"
    const computers = JSON.parse(last.content) as { id: string; name: string }[]
    return computers.filter(d => ["测试甲", "测试乙"].includes(d.name)).map(d => ({
      name: "prepare_command", args: { host: d.id, command: "echo BOTH > batch.txt" },
    }))
  }
  const sample = text === "生成滚动样本十二行" ? 12 : text === "生成滚动样本八十行" ? 80 : 0
  const frames = Array.isArray(content) ? content.filter(p => p.type === "image_url" && /^data:image\/jpeg;base64,\/9j/.test(p.image_url.url)) : []
  const step = frames.length && text !== "简报中预测有几项任务" ? "离线模型收到 " + frames.length + " 张图像。" : (sample ? ["|序号|名称|", "|---|---|", ...Array.from({ length: sample }, (_, i) => `|${i+1}|样本${i+1}|`)].join("\n") : undefined) ?? computerBatch() ?? chatStep() ?? routing() ?? eventAnswer() ?? replyExample(text) ?? (text === "展示 Markdown 示例" ? [
    "## 本周进展", "", "**已完成** 2 个事项。", "",
    "- 复核交付", "- 归档记录", "",
    "| 项目 | 进度 |", "| --- | --- |", "| 验收 | 100% |", "",
    "```js", 'const summary = "This deliberately long example should scroll inside the code block on a narrow screen."', "```",
  ].join("\n") : plugin() ?? (
    text === "创建联动验收项目，添加任务、更新进度并复核"
      ? followProject(messages.filter((m: { role: string }) => m.role === "tool"))
      : batch && !result
        ? { name: "list_tasks", args: { mine: true, status: "overdue" } }
        : batch && rows && !rows.total
          ? "没有逾期任务。"
          : batch && rows && rows.total !== rows.items.length
            ? "请缩小查询范围。"
            : projectStep(
                text,
                messages.find((m: { role: string }) => m.role === "user").content,
                result ? last.content : undefined,
              )
  ))
  const delta =
    typeof step === "string"
      ? { role: "assistant", content: step }
      : rows?.items.length
        ? {
            role: "assistant",
            tool_calls: rows.items.map((t: { taskId: string; revision: number }, index: number) => ({
              index,
              id: "offline_" + index,
              type: "function",
              function: {
                name: "update_task_progress",
                arguments: JSON.stringify({
                  taskId: t.taskId,
                  revision: t.revision,
                  progress: Number(batch[1]),
                }),
              },
            })),
          }
        : step
          ? {
              role: "assistant",
              tool_calls: (Array.isArray(step) ? step : [step]).map((tool, index) => ({
                index,
                id: "offline_" + messages.length + "_" + index,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.args) },
              })),
            }
          : handoff
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "offline_delegate",
                    type: "function",
                    function: { name: "message_bot", arguments: JSON.stringify({ target: chosen.target }) },
                  },
                ],
              }
            : useTool
              ? {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "offline_sum",
                      type: "function",
                      function: { name: "run_javascript", arguments: JSON.stringify({ code }) },
                    },
                  ],
                }
              : {
                  role: "assistant",
                  content: result
                    ? "合计为 " + JSON.parse(last.content).text + "，已生成合计.txt。"
                    : "离线演示已收到消息。选择数字文件后可以求和。",
                }
  const data = JSON.stringify({
    id: "preview",
    object: "chat.completion.chunk",
    model: "offline",
    choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" :
      text === "处理事件中枢事项" && JSON.stringify(messages).includes("preview-limit-case") ? "length" : "stop" }],
  })
  return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}
