#!/usr/bin/env node
/**
 * 路由集成测试专用的本地 faux ACP agent（仅测试用；见 tests/acp-router.test.ts）。
 *
 * stdio + 换行分隔 JSON-RPC，实现 ACP v1 的最小子集。不联网、不读取真实数据；
 * 除 FAUX_ACP_LOG 指定的记录文件外不写任何文件。
 *
 * 与 fake-acp.mjs 的分工：fake-acp.mjs 按场景制造各种协议行为，供传输层测试使用；
 * 本文件只保证路由测试需要的三件事——确定、可观测、可挂起：
 * - 可观测：会话 id 形如 s-<pid>-<序号>；回复文本回显「标签|pid|会话id|prompt 原文」，
 *   测试据此判断两次调用是否落在同一进程、同一会话上；
 * - 可挂起：prompt 文本含 [[hold:<key>]] 时，等到控制目录出现 release-<key> 文件后才应答，
 *   由测试决定何时放行，不靠 sleep 估时间；
 * - 可控的结果：[[stop:<reason>]] 指定 stopReason，[[empty]] 不输出文本，
 *   [[crash]] 不应答、直接以退出码 7 结束，[[rpc_error]] 返回 JSON-RPC 错误。
 *
 * 标记在回显前会被去掉。除这些标记外，agent 不解释 prompt 内容。
 *
 * 环境变量：
 *   FAUX_ACP_LOG      逐行追加的 JSONL 记录文件；每条都带 pid
 *   FAUX_ACP_CONTROL  控制目录；release-<key> 文件出现在这里即放行对应的挂起
 *   FAUX_ACP_LABEL    回显里的标签，默认 faux
 *
 * stdin 读到 EOF 即以退出码 0 结束；父进程失联时最多存活 60 秒。
 */
import { appendFileSync, existsSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"

const LOG_FILE = process.env.FAUX_ACP_LOG ?? ""
const CONTROL_DIR = process.env.FAUX_ACP_CONTROL ?? ""
const LABEL = process.env.FAUX_ACP_LABEL ?? "faux"
/** 挂起上限：测试没有放行时（例如断言已失败）不至于让进程一直留着。 */
const HOLD_MAX_MS = 30_000

// 父进程已清理目录时写入会失败：只忽略，不崩溃。
process.stdout.on("error", () => {})
process.stderr.on("error", () => {})
process.stdin.on("error", () => {})

const record = (entry) => {
  if (!LOG_FILE) return
  try {
    appendFileSync(LOG_FILE, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
  } catch {
    /* 记录丢失不影响 agent 的行为 */
  }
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
setTimeout(() => finish(0), 60_000)
process.on("uncaughtException", (error) => {
  record({ __event: "agent_error", name: String(error?.name ?? "Error") })
  finish(1)
})

const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
const MARKER = (name) => new RegExp(`\\[\\[${name}(?::([^\\]]*))?\\]\\]`)
const option = (text, name) => MARKER(name).exec(text)?.[1] ?? ""
const has = (text, name) => MARKER(name).test(text)

let sessions = 0

async function onPrompt(message) {
  const sessionId = message.params?.sessionId
  const text = (message.params?.prompt ?? []).map((block) => block?.text ?? "").join("")
  if (has(text, "crash")) return finish(7)
  if (has(text, "rpc_error")) {
    return send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "faux agent failure" } })
  }

  const hold = option(text, "hold")
  if (hold) {
    const release = path.join(CONTROL_DIR, `release-${hold}`)
    const deadline = Date.now() + HOLD_MAX_MS
    while (!existsSync(release) && Date.now() < deadline) await sleep(10)
  }
  if (!has(text, "empty")) {
    const echo = text.replace(/\[\[[a-z_]+(?::[^\]]*)?\]\]/g, "").trim()
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${LABEL}|${process.pid}|${sessionId}|${echo}` } },
      },
    })
  }
  reply(message.id, { stopReason: option(text, "stop") || "end_turn" })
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
  if (typeof message.method !== "string") return
  if (message.method === "initialize") reply(message.id, { protocolVersion: 1, agentCapabilities: {} })
  else if (message.method === "session/new") {
    sessions += 1
    reply(message.id, { sessionId: `s-${process.pid}-${sessions}` })
  } else if (message.method === "session/prompt") void onPrompt(message)
  // 其余方法（含 session/cancel 通知）只记录，不应答。
})
lines.on("close", () => {
  record({ __event: "stdin_eof" })
  finish(0)
})

record({
  __event: "ready",
  label: LABEL,
  script: process.argv[1],
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  // 只记录变量名：测试据此核对「按登记表原样启动」，不需要任何变量值。
  envKeys: Object.keys(process.env).sort(),
})
