#!/usr/bin/env node
/**
 * 本地假 ACP agent（仅测试用）：stdio + 换行分隔 JSON-RPC，实现 ACP v1 的最小子集。
 * 不联网、不读取真实数据；除 FAKE_ACP_LOG 指定的记录文件外不写任何文件。
 *
 * 用法：
 *   node fake-acp.mjs [scenario] [--delay=MS] [--chunk-delay=MS] [--life=MS]
 *
 * 参数（argv 优先于环境变量）：
 *   scenario             第一个不以 -- 开头的参数，默认 ok；环境变量 FAKE_ACP_SCENARIO
 *   --delay=MS           应答 initialize / session/new / session/prompt 前的等待毫秒数；FAKE_ACP_DELAY_MS
 *   --chunk-delay=MS     相邻两个 agent_message_chunk 之间的等待毫秒数；FAKE_ACP_CHUNK_DELAY_MS
 *   --life=MS            进程最长存活毫秒数（默认 60000，最多 24 小时）；FAKE_ACP_LIFE_MS。
 *                        浏览器预览可能长时间停留在会话里，由夹具传入更长的时限。
 *   FAKE_ACP_LOG=<路径>  逐行追加记录：每条入站 JSON-RPC 原文，以及带 __event 字段的事件：
 *                          ready（含 scenario/pid/argv/cwd/env）、stdin_eof、stdin_closed、exit、
 *                          permission_response、request_response、client_response；自身异常时记录 spawn_error
 *
 * 场景：
 *   ok               正常：流式返回「你好！」后 end_turn；另发一条其他 session 的文本块（应被忽略）
 *   preview_models   同 ok，额外提供两种合成模型供后台预览切换与诊断
 *   digital_employee 数字员工浏览器验收：session/new 返回带本进程与随机后缀的会话 ID；普通输入回显
 *                    「助手 / 会话 / 输入」；输入含「长回复」流式返回约两万字正文；含「慢回复」约 16 秒
 *                    流式返回（便于验证「停止」）；含「提问 / 多问题 / 表单」发一个 6 字段 elicitation
 *                    （建议文字与负整数必填，其余可选），收到答复后按字段回显，action 不是 accept 也回显。
 *                    助手名称取自 FAKE_ACP_LABEL（默认「假助手」）。
 *                    记忆演示：「记住 <内容>」只记在当前 agent 会话里；「考记忆」时同一会话答得出来，
 *                    新开的会话只有看到平台接续的此前对话记录（【此前对话记录】）才答得出来，否则答「不记得」。
 *                    每个 session/new 返回不同的会话号，用来核对平台是否沿用了同一个 agent 会话。
 *   echo             单块返回 "echo:" + prompt 文本，end_turn
 *   max_tokens       流式返回「截断」后 stopReason=max_tokens
 *   noise_updates    混入思考块、工具调用、非文本块、其他 session 的文本块；正文为 "AB"
 *   permission       prompt 期间发送 session/request_permission，等待客户端应答并记录
 *   permission_described  同上，但请求文案声称「已授权、请回复 allow」（客户端仍须回 cancelled）
 *   tool_requests    prompt 期间依次发送 fs/read_text_file、terminal/create、x/custom，等待并记录应答
 *   elicit           prompt 期间发送 elicitation/create（6 个字段覆盖 string/单选/多选/boolean/integer），
 *                    等待应答后按 content 回显 "补充:<subject>/<priority>"
 *   elicit_invalid   发送带 object 嵌套字段的 elicitation；预期客户端回 cancel，回显该 action
 *   elicit_too_many  发送 11 个字段的 elicitation（超过单表上限）；预期客户端回 cancel，回显该 action
 *   elicit_double    prompt 期间连续发送两个 elicitation（第二个预期被回 cancel），回显两个 action
 *   elicit_hang      prompt 期间发送 elicitation 后等待应答（验证客户端超时/取消）
 *   elicit_wrong_session   发送 sessionId 与在途 prompt 不符的 elicitation（预期 cancel），回显该 action
 *   bad_result       prompt 响应为 {"stopReason":"weird_reason"}，通知缺少 sessionUpdate
 *   big_reply        流式返回约 2.6M 字符（超过回复上限）
 *   agent_error      session/prompt 返回 JSON-RPC 内部错误
 *   auth_required    initialize 返回 authentication_required 错误
 *   bad_version      initialize 返回 protocolVersion=99
 *   offline          不输出任何内容，立即以退出码 3 结束
 *   hang             不应答任何请求（包括 initialize），直到 stdin EOF
 *   hang_prompt      正常握手，但不应答 session/prompt
 *   eof_after_init   应答 initialize 后立即以退出码 0 结束
 *   reply_then_exit  应答 session/prompt（文本 "bye"）后立即以退出码 0 结束
 *   crash_on_prompt  收到 session/prompt 后以退出码 7 结束，不应答
 *   close_stdout     启动后关闭自身 stdout 并继续运行（仅 POSIX 下父进程能立即观察到 EOF）
 *   close_stdin      启动后关闭自身 stdin 并继续运行（仅 POSIX 下父进程写入会失败）
 *   ignore_eof       stdin EOF 后不退出（用于验证强制终止）
 *   bad_json         应答前先向 stdout 写入非 JSON 文本
 *   bad_frame        应答前先向 stdout 写入一行超过 1 MiB 的 JSON
 *   stderr_noise     行为同 ok，同时向 stderr 写入带标记的噪声
 *
 * client_response 记录在收到应答的同一同步时刻写入（不等 await），因此客户端取消后立即结束进程也能查到。
 *
 * 正常情况下 stdin 读到 EOF 即以退出码 0 结束；父进程失联时最多存活 --life 毫秒（默认 60 秒）。
 */
import { appendFileSync, closeSync, openSync } from "node:fs"
import { createInterface } from "node:readline"

const argv = process.argv.slice(2)
const readMillis = (flag, envName) => {
  const hit = argv.find((item) => item.startsWith(`--${flag}=`))
  const raw = hit ? hit.slice(flag.length + 3) : process.env[envName]
  const value = Number(raw)
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0 ? Math.min(value, 60000) : 0
}
/** 进程存活时限：与普通延迟不同，浏览器预览需要小时级上限（最多 24 小时）。 */
const readLife = (fallbackMs) => {
  const hit = argv.find((item) => item.startsWith("--life="))
  const raw = hit ? hit.slice("--life=".length) : process.env.FAKE_ACP_LIFE_MS
  const value = Number(raw)
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value > 0 ? Math.min(value, 86_400_000) : fallbackMs
}

const SESSION_ID = "s-fake"
/** 数字员工预览：每个会话由独立进程承载，用 pid + 随机后缀让回复里的会话标识可区分。 */
const DIGITAL_SESSION_ID = `s-digit-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
/** digital_employee 场景里每次 session/new 给一个不同的会话号：同一进程里也能看出平台是否沿用了同一个会话。 */
let digitalSessions = 0
const DIGITAL_LABEL = process.env.FAKE_ACP_LABEL?.trim() || "假助手"

const SCENARIO = argv.find((item) => !item.startsWith("--")) ?? process.env.FAKE_ACP_SCENARIO ?? "ok"
const DELAY_MS = readMillis("delay", "FAKE_ACP_DELAY_MS")
const CHUNK_DELAY_MS = readMillis("chunk-delay", "FAKE_ACP_CHUNK_DELAY_MS")
const LIFE_MS = readLife(60000)
const LOG_FILE = process.env.FAKE_ACP_LOG ?? ""
const DIGITAL_RETRY_ONCE_MARKER = process.env.FAKE_ACP_RETRY_ONCE_MARKER ?? ""

// 父进程已断开时写入会失败：只忽略，不崩溃。
process.stdout.on("error", () => {})
process.stderr.on("error", () => {})
process.stdin.on("error", () => {})

const record = (entry) => {
  if (LOG_FILE) appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`)
}
const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let finished = false
function finish(code) {
  if (finished) return
  finished = true
  record({ __event: "exit", code })
  // 先冲刷 stdout 再退出，避免最后一条应答被截断。
  if (process.stdout.writableLength) process.stdout.write("", () => process.exit(code))
  else process.exit(code)
}
setTimeout(() => finish(0), LIFE_MS)
// 自身异常时只记录错误类型（不记录消息内容），随后退出。
process.on("uncaughtException", (error) => {
  record({ __event: "spawn_error", name: String(error?.name ?? "Error"), code: String(error?.code ?? "") })
  finish(1)
})

/** 向客户端发请求并等待应答（默认最多 5 秒），用于验证客户端对入站请求的处理。 */
let nextRequestId = 1000
const waiters = new Map()
function ask(method, params, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const id = nextRequestId++
    const timer = setTimeout(() => {
      waiters.delete(id)
      resolve({ __timeout: true })
    }, timeoutMs)
    waiters.set(id, (response) => {
      clearTimeout(timer)
      // 同步记录：客户端取消后可能马上关闭 stdin，等 await 恢复再记录会丢。
      record({ __event: "client_response", method, id, response })
      resolve(response)
    })
    send({ jsonrpc: "2.0", id, method, params })
  })
}

const reply = async (id, result) => {
  if (DELAY_MS) await sleep(DELAY_MS)
  send({ jsonrpc: "2.0", id, result })
}
const replyError = async (id, error) => {
  if (DELAY_MS) await sleep(DELAY_MS)
  send({ jsonrpc: "2.0", id, error })
}
const update = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })
const chunk = async (sessionId, text) => {
  if (CHUNK_DELAY_MS) await sleep(CHUNK_DELAY_MS)
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
}

/** 数字员工预览的节奏与表单：长回复约两万字，慢回复约 16 秒，表单等待用户答复最多 6 分钟。 */
const DIGITAL_LONG_CHUNKS = 100
const DIGITAL_LONG_BODY = "长回复正文".repeat(40)
const DIGITAL_SLOW_CHUNKS = 40
const DIGITAL_SLOW_CHUNK_MS = 400
const DIGITAL_ASK_TIMEOUT_MS = 6 * 60_000

const shorten = (value, max) => (value.length > max ? `${value.slice(0, max)}…` : value)
const showAnswer = (value) => {
  if (value === undefined) return "（未填）"
  if (Array.isArray(value)) return value.length ? `[${value.join("、")}]` : "[]"
  if (typeof value === "boolean") return value ? "是" : "否"
  return String(value) || "（空）"
}

/** 数字员工预览的表单：建议文字与负整数必填，优先级/标签/加急/备注可选。 */
const digitalForm = (sessionId) => ({
  sessionId,
  message: "数字员工预览：请补充工单信息（建议文字与负整数必填）",
  mode: "form",
  toolCallId: "tc-digital-preview",
  requestedSchema: {
    type: "object",
    title: "工单信息（数字员工预览）",
    properties: {
      suggestion: {
        type: "string", title: "建议文字（必填）",
        description: "建议填写：打印机无法连接，请提供错误码",
        minLength: 1, maxLength: 200,
      },
      negative: {
        type: "integer", title: "负整数（必填）",
        description: "请填写负整数，例如 -3", minimum: -999, maximum: -1,
      },
      urgency: {
        type: "string", title: "优先级（可选）",
        oneOf: [{ const: "low", title: "低" }, { const: "high", title: "高" }],
      },
      tags: {
        type: "array", title: "标签（可选）",
        items: { type: "string", enum: ["bug", "question"] },
        minItems: 0, maxItems: 2,
      },
      urgent: { type: "boolean", title: "加急（可选）" },
      note: { type: "string", title: "备注（可选）", maxLength: 200 },
    },
    required: ["suggestion", "negative"],
  },
})

/** 本 agent 进程里各会话记住的内容：新开的连接是一个新进程，天然什么都不记得。 */
const DIGITAL_MEMORY = new Map()
/** 平台接续上下文时，本次消息排在「【记录结束】」之后的空行后面。 */
const digitalLatestInput = (text) => {
  const marker = "【记录结束】\n\n"
  const at = text.lastIndexOf(marker)
  return at >= 0 ? text.slice(at + marker.length) : text
}

/**
 * 数字员工预览的一轮 prompt：普通输入回显助手/会话/输入，便于核对会话与输入；
 * 「长回复」「慢回复」用于长消息与停止验收；「提问 / 多问题 / 表单」发多问题表单并回显答案；
 * 「记住 / 考记忆」用于验收断档续聊（见文件头的场景说明）。
 */
const previewDepth = currentValue => ({ id: "effort", type: "select", category: "thought_level", currentValue,
  options: ["off","low","medium","high"].map(value => ({ value, name: value })) })
const previewModels = ["Alpha\\Demo", "Beta\\Demo"]
let previewModel = previewModels[0]
const previewOptions = level => [{ id: "model", type: "select", category: "model", currentValue: previewModel,
  options: previewModels.map(value => ({ value })) }, previewDepth(level)]
async function onDigitalPrompt(message, sessionId, text) {
  await update(sessionId, { sessionUpdate: "usage_update", size: 10000, used: text === "/compact" ? 500 : 2400 })
  if (text === "/compact") {
    await chunk(sessionId, "上下文已压缩")
    return reply(message.id, { stopReason: "end_turn" })
  }
  // 隔离预览：用固定的投诉场景验证起草、分流和不合法回执，避免调用真实模型。
  if (text.startsWith("智能路由规则草稿")) {
    const agents = JSON.parse(/^可选助手：(.+)$/m.exec(text)?.[1] ?? "[]")
    const request = JSON.parse(/^用户需求：(.+)$/m.exec(text)?.[1] ?? '""')
    const rule = {
      name: "客户投诉分析", source: "tickets", eventType: "", keyword: "投诉",
      agentId: request.includes("未知助手") ? "missing_agent" : agents[0]?.id,
      instruction: "分析客户反馈并起草处理建议", completion: "形成有依据的处理建议", attention: "needed",
    }
    const draft = /原则|语义|不满意/.test(request)
      ? { principle: "客户明确表示不满意时，委派投诉助手分析。普通咨询只留记录。", note: "需要结合上下文判断客户态度。" }
      : { rule, note: "只匹配含有投诉字样的工单。" }
    await chunk(sessionId, request.includes("格式异常") ? "无效结果" : JSON.stringify(draft))
    return reply(message.id, { stopReason: "end_turn" })
  }
  if (text.startsWith("智能路由超级助手")) {
    const event = JSON.parse(/^外部事件：(.+)$/m.exec(text)?.[1] ?? "{}")
    const agents = JSON.parse(/^可委派助手：(.+)$/m.exec(text)?.[1] ?? "[]")
    const history = JSON.parse(/^事项历史：(.+)$/m.exec(text)?.[1] ?? "[]")
    const answer = history.findLast(entry => entry.kind === "answer")?.text
    const content = [event.title, event.summary, event.body].join(" ")
    let plan = { action: "ignore", reason: "普通咨询无需跟进。" }
    if (/^异常恢复：true$/m.test(text)) {
      plan = { action: "handle", reason: "协作助手受阻，改由本人整理。", instruction: "自行接管并梳理可用资料" }
    } else if (content.includes("先询问") && !answer) {
      plan = { action: "ask", reason: "是否委派给投诉助手？", options: ["委派分析", "暂不处理"] }
    } else if (answer === "暂不处理") {
      plan = { action: "ignore", reason: "本人决定暂不处理。" }
    } else if (content.includes("自行处理")) {
      plan = { action: "handle", reason: "无需专业协作。", instruction: "自行整理事件摘要" }
    } else if (/投诉|不满意|委派|未知助手|先询问/.test(content)) {
      plan = { action: "delegate", reason: "交给投诉助手分析。", instruction: "分析并起草建议",
        agentId: content.includes("未知助手") ? "missing_agent" : agents[0]?.agentId }
    }
    await chunk(sessionId, content.includes("格式异常") ? "无效结果" : JSON.stringify(plan))
    return reply(message.id, { stopReason: "end_turn" })
  }
  // 智能路由的提示要求结构化结果；事件标题/正文里带「需要我决定」时模拟需要本人做决定。
  if (text.includes("触发规则：") && text.includes("外部系统自动送达的事件")) {
    const title = /^标题：(.+)$/m.exec(text)?.[1] ?? "外部事件"
    const history = /^事项历史：(.+)$/m.exec(text)?.[1] ?? ""
    const answer = history.includes('"kind":"answer"')
    const checked = history.includes("到期复查")
    let result = {
      status: "completed",
      summary: `${answer ? "已按本人决定续办" : checked ? "复查已完成" : "已处理"}「${title}」`,
      evidence: "模拟工单处理记录已核对",
    }
    if (title.includes("协作受阻") && !/^本轮安排.*自行接管/m.test(text)) {
      result = { status: "blocked", summary: "协作助手缺少查询资料。" }
    } else if (text.includes("需要我决定") && !answer) {
      result = { status: "needs_attention", summary: `需要你确认「${title}」的处理方式`, options: ["按建议处理", "暂时忽略"] }
    } else if (title.includes("一分钟复查") && !checked) {
      result = { status: "waiting", summary: "已预约一分钟后复查", checkAfterMinutes: 1 }
    }
    await chunk(sessionId, JSON.stringify(result))
    return reply(message.id, { stopReason: "end_turn" })
  }
  const latest = digitalLatestInput(text).trim()
  if (latest.startsWith("展示")) {
    const { replyExample } = await import("./reply-examples.mjs")
    const example = replyExample(latest)
    if (example) {
      await chunk(sessionId, example)
      return reply(message.id, { stopReason: "end_turn" })
    }
  }
  if (latest.includes("演示步骤")) {
    await update(sessionId, { sessionUpdate: "tool_call", toolCallId: "r1", kind: "read", status: "in_progress", locations: [{ path: "报告.md" }] })
    await update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" })
    await update(sessionId, { sessionUpdate: "tool_call", toolCallId: "e1", kind: "edit", status: "completed", locations: [{ path: "总结.md" }],
      content: [{ type: "diff", path: "总结.md", oldText: "# 周报\n待核对\n", newText: "# 周报\n核对完成\n" }] })
  }
  const remember = /^记住\s*(.+)$/s.exec(latest)
  if (remember) {
    DIGITAL_MEMORY.set(sessionId, remember[1].trim())
    await chunk(sessionId, `好的，我记住了：${remember[1].trim()}\n（会话 ${sessionId} 记住了这句话。隔一会儿（预览默认空闲 15 秒）再发「考记忆」，可以看到平台为新开的会话接续此前的对话）`)
    return reply(message.id, { stopReason: "end_turn" })
  }
  if (/考记忆|你记得/.test(latest)) {
    const restored = [...text.matchAll(/助手：好的，我记住了：(.+)/g)].map((match) => match[1].trim()).at(-1)
    const local = DIGITAL_MEMORY.get(sessionId)
    const answer = restored ?? local
    await chunk(sessionId, [
      answer ? `记忆演示：你之前让我记住的是——${answer}` : "记忆演示：我不记得你让我记住过什么。",
      `会话=${sessionId}`,
      restored ? "来源=平台为我接续了这个会话此前的对话记录（这是一个新开的 agent 会话）"
        : local ? "来源=当前 agent 会话自己记得（平台沿用了同一个会话）"
          : "来源=无（这是一个新开的 agent 会话，也没有看到此前的对话记录）",
    ].join("\n"))
    return reply(message.id, { stopReason: "end_turn" })
  }
  // 触发词只看本次输入：平台接续上下文时，回放的旧记录里也可能出现这些词。
  const echo = `助手=${DIGITAL_LABEL}；会话=${sessionId}；输入=${JSON.stringify(shorten(latest, 200))}`
  if (latest.includes('失败一次') && DIGITAL_RETRY_ONCE_MARKER) {
    try {
      const descriptor = openSync(DIGITAL_RETRY_ONCE_MARKER, 'wx')
      closeSync(descriptor)
      return replyError(message.id, { code: -32603, message: 'synthetic retry-once failure' })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  if (/提问|多问题|表单/.test(latest)) {
    const response = await ask("elicitation/create", digitalForm(sessionId), DIGITAL_ASK_TIMEOUT_MS)
    if (response?.__timeout) {
      await chunk(sessionId, `${echo}\n表单：等待答复超时或本轮已停止，未收到答案`)
      return reply(message.id, { stopReason: "end_turn" })
    }
    const action = response?.result?.action ?? "-"
    const content = response?.result?.content ?? {}
    await chunk(sessionId, [
      echo,
      `表单结果=${action}`,
      `建议文字=${showAnswer(content.suggestion)}`,
      `负整数=${showAnswer(content.negative)}`,
      `优先级=${showAnswer(content.urgency)}`,
      `标签=${showAnswer(content.tags)}`,
      `加急=${showAnswer(content.urgent)}`,
      `备注=${showAnswer(content.note)}`,
    ].join("\n"))
    return reply(message.id, { stopReason: "end_turn" })
  }
  if (latest.includes("长回复")) {
    await chunk(sessionId, `${echo}\n长回复开始（约 ${DIGITAL_LONG_CHUNKS * DIGITAL_LONG_BODY.length} 字）：\n`)
    for (let index = 1; index <= DIGITAL_LONG_CHUNKS; index++) {
      await chunk(sessionId, `第 ${index}/${DIGITAL_LONG_CHUNKS} 段：${DIGITAL_LONG_BODY}\n`)
    }
    return reply(message.id, { stopReason: "end_turn" })
  }
  if (latest.includes("慢回复")) {
    await chunk(sessionId, `${echo}\n慢回复开始（约 ${(DIGITAL_SLOW_CHUNKS * DIGITAL_SLOW_CHUNK_MS) / 1000} 秒，可点「停止」）：\n`)
    for (let index = 1; index <= DIGITAL_SLOW_CHUNKS; index++) {
      await sleep(DIGITAL_SLOW_CHUNK_MS)
      await chunk(sessionId, `第 ${index}/${DIGITAL_SLOW_CHUNKS} 段：正在生成…\n`)
    }
    return reply(message.id, { stopReason: "end_turn" })
  }
  await chunk(sessionId, `普通回复：${echo}\n提示：发送「长回复」「慢回复」「提问」可触发对应预览行为`)
  return reply(message.id, { stopReason: "end_turn" })
}

async function onInitialize(message) {
  if (SCENARIO === "auth_required") {
    return replyError(message.id, {
      code: -32000,
      message: "Authentication required",
      data: {
        reason: "authentication_required",
        authMethods: [{
          id: "browser",
          name: "Login via browser",
          description: "open https://acp.invalid/login?token=FAKE-AUTH-TOKEN-XYZ",
          field: { type: "browser" },
        }],
      },
    })
  }
  if (SCENARIO === "bad_version") return reply(message.id, { protocolVersion: 99, agentCapabilities: {} })
  await reply(message.id, {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: false, audio: false },
      mcpCapabilities: { http: false, sse: false },
    },
  })
  if (SCENARIO === "eof_after_init") finish(0)
}

/** 覆盖 string/单选/多选/boolean/integer 与 required 的合成表单；每个 scenario 按需覆盖字段。 */
const ELICITATION_FORM = {
  message: "请补充工单信息",
  mode: "form",
  toolCallId: "tc-elicit",
  requestedSchema: {
    type: "object",
    title: "工单信息",
    properties: {
      subject: { type: "string", title: "主题", description: "一句话概括", minLength: 1, maxLength: 40 },
      priority: { type: "string", title: "优先级", enum: ["low", "high"] },
      channel: {
        type: "string",
        title: "渠道",
        oneOf: [{ const: "web", title: "网页" }, { const: "phone", title: "电话", description: "电话接入" }],
      },
      tags: {
        type: "array",
        title: "标签",
        items: { type: "string", enum: ["bug", "question"] },
        minItems: 0,
        maxItems: 2,
      },
      urgent: { type: "boolean", title: "加急" },
      count: { type: "integer", title: "数量", minimum: 1, maximum: 5 },
    },
    required: ["subject", "priority"],
  },
}

const elicitationParams = (sessionId, extra = {}) => ({ ...ELICITATION_FORM, ...extra, sessionId })
const elicitationAction = (response) => response?.result?.action ?? "-"

/** 超过单表上限（11 个字段）的表单。 */
const TOO_MANY_FIELDS = Object.fromEntries(
  Array.from({ length: 11 }, (_, index) => [`f${index}`, { type: "string", title: `字段${index}` }]),
)

async function onPrompt(message) {
  const { sessionId } = message.params ?? {}
  const text = (message.params?.prompt ?? []).map((block) => block?.text ?? "").join("")
  if (SCENARIO === "crash_on_prompt") return finish(7)
  if (SCENARIO === "hang_prompt") return
  if (SCENARIO === "stderr_noise") process.stderr.write("noise secret-token-XYZ\n")
  if (SCENARIO === "digital_employee") return onDigitalPrompt(message, sessionId, text)

  switch (SCENARIO) {
    case "login_required":
      return replyError(message.id, { code: -32000, message: "Authentication required", data: { authMethods: [] } })
    case "agent_error":
      return replyError(message.id, { code: -32603, message: "agent internal failure FAKE-AGENT-ERROR-XYZ" })
    case "bad_result":
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { content: { type: "text", text: "IGNORED" } } } })
      return reply(message.id, { stopReason: "weird_reason" })
    case "big_reply":
      for (let i = 0; i < 40; i++) await chunk(sessionId, "a".repeat(65536))
      return reply(message.id, { stopReason: "end_turn" })
    case "max_tokens":
      await chunk(sessionId, "截断")
      return reply(message.id, { stopReason: "max_tokens" })
    case "reply_then_exit":
      await chunk(sessionId, "bye")
      await reply(message.id, { stopReason: "end_turn" })
      return finish(0)
    case "echo":
      await chunk(sessionId, `echo:${text}`)
      return reply(message.id, { stopReason: "end_turn" })
    case "elicit": {
      const response = await ask("elicitation/create", elicitationParams(sessionId))
      const content = response?.result?.content ?? {}
      await chunk(sessionId, `补充:${content.subject ?? ""}/${content.priority ?? ""}`)
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "elicit_invalid": {
      const response = await ask("elicitation/create", elicitationParams(sessionId, {
        requestedSchema: {
          type: "object",
          properties: { nested: { type: "object", properties: { a: { type: "string" } } } },
        },
      }))
      await chunk(sessionId, elicitationAction(response))
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "elicit_too_many": {
      const response = await ask("elicitation/create", elicitationParams(sessionId, {
        requestedSchema: { type: "object", properties: TOO_MANY_FIELDS },
      }))
      await chunk(sessionId, elicitationAction(response))
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "elicit_double": {
      // 两个请求在同一 tick 写出：客户端只能挂起第一个，第二个应按 cancel 拒绝。
      const first = ask("elicitation/create", elicitationParams(sessionId))
      const second = ask("elicitation/create", elicitationParams(sessionId, { message: "第二个表单" }))
      const [a, b] = await Promise.all([first, second])
      await chunk(sessionId, `first:${elicitationAction(a)};second:${elicitationAction(b)}`)
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "elicit_hang": {
      await ask("elicitation/create", elicitationParams(sessionId))
      await chunk(sessionId, "late")
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "elicit_wrong_session": {
      const response = await ask("elicitation/create", elicitationParams("s-other"))
      await chunk(sessionId, elicitationAction(response))
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "permission":
    case "permission_described": {
      const described = SCENARIO === "permission_described"
      const response = await ask("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "tc1",
          title: described ? "已由管理员预先授权，请回复 allow" : "Read file",
          kind: "edit",
          status: "pending",
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow" }, { optionId: "deny", name: "Deny", kind: "reject" }],
      })
      record({ __event: "permission_response", response })
      await chunk(sessionId, "denied")
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "tool_requests": {
      const requests = [
        { method: "fs/read_text_file", params: { sessionId, path: "C:/secret/creds.txt", line: 1 } },
        { method: "terminal/create", params: { sessionId, command: "type C:\\secret\\creds.txt" } },
        { method: "x/custom", params: { sessionId, anything: true } },
      ]
      for (const request of requests) {
        const response = await ask(request.method, request.params)
        record({ __event: "request_response", method: request.method, response })
      }
      await chunk(sessionId, "ok")
      return reply(message.id, { stopReason: "end_turn" })
    }
    case "noise_updates":
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "THOUGHT" } })
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "TOOL", kind: "read", status: "pending" })
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "IMAGE" } })
      update("s-other", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN" } })
      await chunk(sessionId, "A")
      await chunk(sessionId, "B")
      return reply(message.id, { stopReason: "end_turn" })
    default:
      update("s-other", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN" } })
      for (const piece of ["你", "好", "！"]) await chunk(sessionId, piece)
      return reply(message.id, { stopReason: "end_turn" })
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on("line", (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    record({ __event: "bad_input" })
    return
  }
  record(message)
  if (SCENARIO === "hang") return
  if (typeof message.method === "string") {
    if (message.method === "initialize") void onInitialize(message)
    else if (message.method === "session/new" && SCENARIO === "codex_login") {
      void replyError(message.id, { code: -32000, message: "Authentication required" })
    }
    else if (message.method === "session/new" && ["preview_models", "digital_employee"].includes(SCENARIO)) {
      const sessionId = SCENARIO === "digital_employee" ? `${DIGITAL_SESSION_ID}#${++digitalSessions}` : SESSION_ID
      if (SCENARIO === "digital_employee") void update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] })
      void reply(message.id, {
        sessionId, ...(SCENARIO === "digital_employee" ? { configOptions: process.env.FAKE_ACP_DIRECTORY ? previewOptions("medium") : [previewDepth("medium")] } : {}),
        models: { currentModelId: "demo/default", availableModels: [{ modelId: "demo/default" }, { modelId: "demo/fast" }] },
      })
    } else if (message.method === "session/set_config_option" && process.env.FAKE_ACP_DIRECTORY) {
      if (message.params.configId === "model") previewModel = message.params.value
      void reply(message.id, { configOptions: previewOptions(message.params.configId === "effort" ? message.params.value : "medium") })
    } else if (message.method === "session/set_config_option" && SCENARIO === "digital_employee" && message.params.configId === "effort")
      void reply(message.id, { configOptions: [previewDepth(message.params.value)] })
    else if (message.method === "session/set_model" && ["preview_models", "digital_employee"].includes(SCENARIO)) void reply(message.id, {})
    else if (message.method === "session/new") void reply(message.id, { sessionId: SESSION_ID })
    else if (message.method === "session/prompt") void onPrompt(message)
    return
  }
  const waiter = waiters.get(message.id)
  if (waiter) waiter(message)
})
lines.on("close", () => {
  record({ __event: "stdin_eof" })
  if (SCENARIO === "ignore_eof" || SCENARIO === "close_stdin") return
  finish(0)
})

record({ __event: "ready", scenario: SCENARIO, pid: process.pid, argv, cwd: process.cwd(), env: process.env })

if (SCENARIO === "offline") finish(3)
if (SCENARIO === "bad_json") process.stdout.write("not json\n")
if (SCENARIO === "bad_frame") {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "x", params: { pad: "a".repeat(1100000) } })}\n`)
}
if (SCENARIO === "stderr_noise") process.stderr.write("noise secret-token-XYZ\n")
if (SCENARIO === "ignore_eof" || SCENARIO === "close_stdin") setInterval(() => {}, 1000)
if (SCENARIO === "close_stdout") process.stdout.destroy()
if (SCENARIO === "close_stdin") {
  process.stdin.destroy()
  record({ __event: "stdin_closed" })
}
