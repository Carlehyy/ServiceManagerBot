import { requestedClauses, turnScope } from "../src/personal-assistant/action-scope.js"
import { noteRequest } from "../src/personal-assistant/note-request.js"
import { expect, it } from "vitest"
import { intentOf, splitRequest, verifyReply } from "../src/personal-assistant/harness.js"

it.each([
  "帮我整理两项交班提醒，不用工具，不创建任务，不外发。",
  "拟一份给客户的答复，先别发给客户，也无需新建项目。",
  "只列出风险，不需要在项目里新增任何任务。",
  "未经我确认，不得更新任务进度或分派给同事。",
  "不允许创建工单，禁止委派助手。",
  "暂缓提交变更，别把草稿发到群里。",
  "现在取消刚才的操作，先不要执行。",
  "任务先不建了，进度也别动。",
  "先不要把刚才整理的两条交班提醒添加到项目任务里。",
  "只拟交班说明，不保存笔记。",
  "先创建项目，算了，取消刚才的操作。",
])("禁止的操作不产生写入要求 %s", text => {
  expect(intentOf(text)).toMatchObject({ mutation: false, denyWrite: true })
  const reply = verifyReply(text, { text: "核对值班表，盘点备用机。", calls: [] })
  expect(reply.outcome.goal).toBe("answered")
  expect(reply.text).toBe("核对值班表，盘点备用机。")
})

it("引用的禁令、状态和非操作性否定不能撤销明确指令", () => {
  for (const text of ["请创建项目「不创建任务」", "客户不满意，请创建任务「回访」", "不要忘记创建任务「复查」", "故障未解决，请更新任务进度为30%"])
    expect(intentOf(text)).toMatchObject({ mutation: true, denyWrite: false })
})

it("不将禁止添加的示例写入个人跟进，也不把模型的虚假操作回执当成草稿", () => {
  expect(splitRequest("请整理交班提醒，不添加待办，示例：\n提醒我：盘点备用机").reminder).toBeUndefined()
  expect(splitRequest("请整理交班提醒\n提醒我：盘点备用机").reminder?.text).toBe("盘点备用机")
  const reply = verifyReply("只整理两项交班提醒，不创建任务", { text: "已为你创建任务。", calls: [] })
  expect(reply.outcome.goal).toBe("blocked")
})

it.each([
  "不要新增任何任务，创建任务的要求作废。",
  "先别发给客户。原话是「创建任务并通知值班人」。",
  "先创建任务，暂时还是不要建了。",
  "不要改任何进度，只说明怎么更新进度。",
  "请勿委派，先不要使用任何插件。",
  "别对外发送，禁止写入。",
  "不要修改任务进度，只改措辞。",
])("不把冲突、撤销或引述当作新的授权 %s", text => {
  expect(intentOf(text).denyWrite).toBe(true)
})

it("分清建项目与建任务，撤回和冲突优先", () => {
  expect(turnScope("不新建项目，只创建任务「盘点」", [])).toBe("create_task")
  expect(turnScope("只创建空项目「交班」，不新增任务，不外发", [])).toBe("create_project")
  expect(turnScope("先建空项目，暂时不要新建任何项目", [])).toBe("read")
  expect(turnScope("请勿使用任何工具，整理交接记录", [])).toBe("none")
  expect(turnScope("按上面执行", [{ role: "user", text: "撤回，不执行了" }])).toBe("read")
  expect(turnScope("客户说「立即创建项目」", [])).toBe("read")
  expect(turnScope("不要", [])).toBe("read")
  expect(splitRequest("提醒我：核对交班，算了，不要提醒了").reminder).toBeUndefined()
  expect(splitRequest("提醒我：不要忘记更新进度").reminder?.text).toBe("不要忘记更新进度")
})

it("查笔记但不保存时保留查询，纯否定不选择笔记服务", () => {
  expect(noteRequest(requestedClauses("帮我查笔记，不要保存"))?.write).toBe(false)
  expect(noteRequest(requestedClauses("改成两句，不保存为笔记"))).toBeUndefined()
})

it.each([
  "这版不要给客户发消息。",
  "请别让助手处理这件事。",
  "我没让你创建任务，原文保留就好。",
  "不是让你更新进度，是给我看看。",
  "不许向客户发送邮件。",
  "不要在群里发，先等反馈。",
  "之前让你创建项目的要求取消了。",
])("口语化纠正也撤销操作权限 %s", text => {
  expect(turnScope(text, [])).toBe("read")
})

it("不会把提醒事项本身的取消订单理解为取消提醒", () => {
  expect(splitRequest("提醒我：取消订单").reminder?.text).toBe("取消订单")
})

it.each(["执行吧", "好，马上操作", "按这个执行", "把待办再列一遍", "确认执行"])("撤回后不能靠含糊的续问恢复授权 %s", text => {
  const history = [{ role: "user", text: "撤回刚才的项目创建，先不建了。" }]
  expect(turnScope(text, history)).toBe("read")
  expect(turnScope("请重新创建项目「值班」", history)).toBe("normal")
})

it("只查询后模型口头要求确认时不能冒充系统变更卡，保留找不到目标的提示", () => {
  const request = "不新建项目，只把机柜温控复测的任务进度更新为60%。"
  const reply = verifyReply(request, { text: "准备变更如下：进度 0% → 60%。请确认是否执行？", calls: ["list_tasks"] })
  expect(reply.outcome).toMatchObject({ goal: "blocked", effect: "none" })
  expect(reply.text).toContain("未生成变更确认卡")
  const missing = "未找到任务，请确认任务名称。"
  expect(verifyReply(request, { text: missing, calls: ["list_tasks"] }).text).toBe(missing)
})

it.each(["还没验收，不要把它标为完成。", "请勿关闭工单。", "任务不结单。"])("验收前的状态限制不允许变更 %s", text => {
  expect(turnScope(text, [])).toBe("read")
})

it("分别向多台电脑下达同一任务，保留句中真正的禁止要求", () => {
  const prefix = "在「办公甲」和「办公乙」电脑上，"
  const task = "分别在各自主目录创建 batch.txt"
  expect(turnScope(prefix + task + "。请为两台电脑各自生成并执行命令。", [])).toBe("normal")
  expect(requestedClauses(task)).toBe(task)
  expect(turnScope("在两台电脑上分别执行脚本", [])).toBe("normal")
  expect(turnScope(prefix + "请分别在电脑上运行命令", [])).toBe("normal")
  for (const deny of ["别执行命令", "这部分别删除", "请分别列出文件，别执行命令", "分别检查但先别执行命令"]) {
    expect(turnScope(prefix + deny, [])).toBe("read")
  }
  expect(turnScope(prefix + "分别查看，别使用工具", [])).toBe("none")
})
