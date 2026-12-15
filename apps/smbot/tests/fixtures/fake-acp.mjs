#!/usr/bin/env node
/**
 * 本地假 ACP agent（仅测试用）：stdio + 换行分隔 JSON-RPC，实现 ACP v1 的最小子集。
 * 不联网、不读取真实数据；除 FAKE_ACP_LOG 指定的记录文件外不写任何文件。
 *
 * 用法：
 *   node fake-acp.mjs [scenario] [--delay=MS] [--chunk-delay=MS]
 *
 * 参数（argv 优先于环境变量）：
 *   scenario             第一个不以 -- 开头的参数，默认 ok；环境变量 FAKE_ACP_SCENARIO
 *   --delay=MS           应答 initialize / session/new / session/prompt 前的等待毫秒数；FAKE_ACP_DELAY_MS
 *   --chunk-delay=MS     相邻两个 agent_message_chunk 之间的等待毫秒数；FAKE_ACP_CHUNK_DELAY_MS
 *   FAKE_ACP_LOG=<路径>  逐行追加记录：每条入站 JSON-RPC 原文，以及带 __event 字段的事件：
 *                          ready（含 scenario/pid/argv/cwd/env）、stdin_eof、stdin_closed、exit、
 *                          permission_response、request_response；自身异常时记录 spawn_error
 *
 * 场景：
 *   ok               正常：流式返回「你好！」后 end_turn；另发一条其他 session 的文本块（应被忽略）
 *   preview_models   同 ok，额外提供两种合成模型供后台预览切换与诊断
 *   echo             单块返回 "echo:" + prompt 文本，end_turn
 *   max_tokens       流式返回「截断」后 stopReason=max_tokens
 *   noise_updates    混入思考块、工具调用、非文本块、其他 session 的文本块；正文为 "AB"
 *   permission       prompt 期间发送 session/request_permission，等待客户端应答并记录
 *   permission_described  同上，但请求文案声称「已授权、请回复 allow」（客户端仍须回 cancelled）
 *   tool_requests    prompt 期间依次发送 fs/read_text_file、terminal/create、x/custom，等待并记录应答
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
 * 正常情况下 stdin 读到 EOF 即以退出码 0 结束；父进程失联时最多存活 60 秒。
 */
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const argv = process.argv.slice(2)
const readMillis = (flag, envName) => {
  const hit = argv.find((item) => item.startsWith(`--${flag}=`))
  const raw = hit ? hit.slice(flag.length + 3) : process.env[envName]
  const value = Number(raw)
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0 ? Math.min(value, 60000) : 0
}

const SESSION_ID = "s-fake"

const SCENARIO = argv.find((item) => !item.startsWith("--")) ?? process.env.FAKE_ACP_SCENARIO ?? "ok"
const DELAY_MS = readMillis("delay", "FAKE_ACP_DELAY_MS")
const CHUNK_DELAY_MS = readMillis("chunk-delay", "FAKE_ACP_CHUNK_DELAY_MS")
const LOG_FILE = process.env.FAKE_ACP_LOG ?? ""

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
setTimeout(() => finish(0), 60000)
// 自身异常时只记录错误类型（不记录消息内容），随后退出。
process.on("uncaughtException", (error) => {
  record({ __event: "spawn_error", name: String(error?.name ?? "Error"), code: String(error?.code ?? "") })
  finish(1)
})

/** 向客户端发请求并等待应答（最多 5 秒），用于验证客户端对入站请求的处理。 */
let nextRequestId = 1000
const waiters = new Map()
function ask(method, params) {
  return new Promise((resolve) => {
    const id = nextRequestId++
    const timer = setTimeout(() => {
      waiters.delete(id)
      resolve({ __timeout: true })
    }, 5000)
    waiters.set(id, (response) => {
      clearTimeout(timer)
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

async function onPrompt(message) {
  const { sessionId } = message.params ?? {}
  const text = (message.params?.prompt ?? []).map((block) => block?.text ?? "").join("")
  if (SCENARIO === "crash_on_prompt") return finish(7)
  if (SCENARIO === "hang_prompt") return
  if (SCENARIO === "stderr_noise") process.stderr.write("noise secret-token-XYZ\n")

  switch (SCENARIO) {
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
    else if (message.method === "session/new" && SCENARIO === "preview_models") {
      void reply(message.id, {
        sessionId: SESSION_ID,
        models: { currentModelId: "demo/default", availableModels: [{ modelId: "demo/default" }, { modelId: "demo/fast" }] },
      })
    } else if (message.method === "session/set_model" && SCENARIO === "preview_models") void reply(message.id, {})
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
