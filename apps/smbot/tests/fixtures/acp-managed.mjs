#!/usr/bin/env node
/**
 * 托管（acp-workspace.json）路由测试专用的本地合成 ACP agent（仅测试用；见 tests/acp-managed-router.test.ts）。
 *
 * 测试注入的启动规划以真实 planLaunch 的产物为基础，仅把可执行文件换成 node + 本脚本：
 * 进程看到的 argv / cwd / env 即真实规划的传输参数（ssh / wsl / 本机三个位置），测试据此核对，
 * 不连接任何真实的 ssh、WSL 或 Agent。除 FAUX_MANAGED_LOG 指定的记录文件外不写任何文件。
 *
 * 协议行为与 faux-acp-router.mjs 一致（stdio JSONL、回显「标签|pid|会话id|prompt 原文」、
 * [[hold:<key>]] 挂起等待控制目录出现 release-<key> 文件），另实现托管侧需要的模型元数据：
 * - FAUX_MANAGED_MODELS=grouped：session/new 返回新版 configOptions（category=model 的 select，选项含分组）；
 * - FAUX_MANAGED_MODELS=legacy ：返回旧版 models（currentModelId + availableModels）；
 * - FAUX_MANAGED_MODELS=grouped-lie：session/new 同 grouped，但 session/set_config_option 的确认里
 *   currentValue 故意不等于请求值（模拟 agent 确认与请求不符）；
 * - 其他值：不声明任何模型信息。
 * session/set_config_option 的确认按协议回读同一 configId 的 currentValue（等于请求值才算选中）；
 * 旧版 session/set_model 按协议只回空对象。两个请求都记录，供测试断言选择了哪个模型。
 *
 * 环境变量：
 *   FAUX_MANAGED_LOG      逐行追加的 JSONL 记录文件；每条都带 pid
 *   FAUX_MANAGED_CONTROL  控制目录；release-<key> 文件出现在这里即放行对应的挂起
 *   FAUX_MANAGED_LABEL    回显里的标签，默认 managed
 *   FAUX_MANAGED_MODELS   模型元数据形态：grouped / legacy / 其他（不声明）
 *
 * stdin 读到 EOF 即以退出码 0 结束；父进程失联时最多存活 60 秒。
 */
import { appendFileSync, existsSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"

const LOG_FILE = process.env.FAUX_MANAGED_LOG ?? ""
const CONTROL_DIR = process.env.FAUX_MANAGED_CONTROL ?? ""
const LABEL = process.env.FAUX_MANAGED_LABEL ?? "managed"
const MODELS = process.env.FAUX_MANAGED_MODELS ?? "none"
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
const HOLD = /\[\[hold:([^\]]+)\]\]/

let sessions = 0

/** session/new 应答：按 FAUX_MANAGED_MODELS 声明模型元数据（分组 select / 旧版 models / 不声明）。 */
function sessionResult(sessionId) {
  if (MODELS.startsWith("grouped")) {
    return {
      sessionId,
      configOptions: [{
        id: "cfg-model",
        label: "模型",
        category: "model",
        type: "select",
        currentValue: "m-default",
        options: [
          { label: "云端", options: [{ label: "A", value: "m-a" }, { label: "B", value: "m-b" }] },
          { label: "本地", value: "m-c" },
        ],
      }],
    }
  }
  if (MODELS === "legacy") {
    return { sessionId, models: { currentModelId: "m-default", availableModels: [{ modelId: "m-a" }, { modelId: "m-b" }] } }
  }
  return { sessionId }
}

async function onPrompt(message) {
  const sessionId = message.params?.sessionId
  const text = (message.params?.prompt ?? []).map((block) => block?.text ?? "").join("")
  const hold = HOLD.exec(text)?.[1]
  if (hold) {
    const release = path.join(CONTROL_DIR, `release-${hold}`)
    const deadline = Date.now() + HOLD_MAX_MS
    while (!existsSync(release) && Date.now() < deadline) await sleep(10)
  }
  const echo = text.replace(/\[\[hold:[^\]]*\]\]/g, "").trim()
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${LABEL}|${process.pid}|${sessionId}|${echo}` } },
    },
  })
  reply(message.id, { stopReason: "end_turn" })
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
    reply(message.id, sessionResult(`s-${process.pid}-${sessions}`))
  } else if (message.method === "session/set_config_option") {
    // 确认按协议回读同一 configId 的 currentValue；grouped-lie 故意回读成别的值（确认与请求不符）。
    const confirmed = MODELS === "grouped-lie" ? "m-lie" : message.params?.value
    reply(message.id, { configOptions: [{ id: "cfg-model", category: "model", type: "select", currentValue: confirmed }] })
  } else if (message.method === "session/set_model") {
    reply(message.id, {}) // 旧版 set_model 按协议只回空对象，没有模型回读字段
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
  models: MODELS,
  script: process.argv[1],
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  // 只记录变量名：测试据此核对白名单，不需要任何变量值。
  envKeys: Object.keys(process.env).sort(),
})
