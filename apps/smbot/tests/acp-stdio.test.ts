/**
 * ACP stdio 传输测试：全部使用本地假 agent 子进程（tests/fixtures/fake-acp.mjs），不联网、不读真实数据。
 * 假 agent 的入站报文与生命周期事件记录在临时目录的 JSONL 文件里，断言据此检查线路上的实际内容。
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACP_ERROR, ACP_EXIT_GRACE_MS, ACP_MAX_FRAME_BYTES, AcpConnection, AcpError, type AcpElicitationRequest, type AcpTransportSink } from "../src/agent/acp/stdio.js"
import { LocalAcpConnection } from "./fixtures/local-acp.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))
const IS_WINDOWS = process.platform === "win32"
const NEVER = new AbortController().signal

let dir = ""
let seq = 0
let opened: AcpConnection[] = []
let logged: string[] = []

type Entry = Record<string, unknown>
type Options = { model?: string; args?: string[]; env?: Record<string, string>; command?: string; elicitationTimeoutMs?: number }

/** 启动一个假 agent。子进程的 env 只有这里给出的键，便于断言「不合并宿主环境」。 */
function open(scenario: string, options: Options = {}): { conn: AcpConnection; logFile: string } {
  const logFile = path.join(dir, `log-${++seq}.jsonl`)
  const conn = new LocalAcpConnection({
    command: options.command ?? process.execPath,
    args: [FIXTURE, scenario, ...(options.args ?? [])],
    cwd: dir,
    sessionCwd: dir,
    model: options.model,
    env: { FAKE_ACP_LOG: logFile, SMBOT_TEST_MARKER: "1", ...(options.env ?? {}) },
    ...(options.elicitationTimeoutMs === undefined ? {} : { elicitationTimeoutMs: options.elicitationTimeoutMs }),
  })
  opened.push(conn)
  return { conn, logFile }
}

function entries(file: string): Entry[] {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return [] // 假 agent 尚未启动
  }
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry)
}
/** 假 agent 收到的 JSON-RPC 报文（按顺序）。 */
const inbound = (file: string): Entry[] => entries(file).filter((entry) => typeof entry.method === "string")
const methods = (file: string): unknown[] => inbound(file).map((entry) => entry.method)
const events = (file: string, name: string): Entry[] => entries(file).filter((entry) => entry.__event === name)

async function waitFor(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/** 等待 agent 进程结束（传输层的 onClose 在进程真正结束或无法启动后触发）。 */
function ended(conn: AcpConnection): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("agent 进程未结束")), 8000)
    conn.onClose(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function failure(promise: Promise<unknown>): Promise<AcpError> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(AcpError)
  return error as AcpError
}

/** 完成握手并返回会话 id；elicitation=true 时按聊天连接的做法在 initialize 之前显式启用表单。 */
async function handshake(conn: AcpConnection, options: { elicitation?: boolean } = {}): Promise<string> {
  if (options.elicitation) conn.enableFormElicitation()
  await conn.initialize(NEVER)
  const sessionId = await conn.newSession(NEVER)
  expect(sessionId).toBe("s-fake")
  return sessionId
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "smbot-acp-"))
  seq = 0
  opened = []
  logged = []
  // 传输层的诊断日志走 console.log：收集起来供「不泄漏」断言使用，同时保持测试输出干净。
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "))
  })
})

afterEach(async () => {
  try {
    const ending = opened.map((conn) => ended(conn))
    for (const conn of opened) conn.close()
    await Promise.all(ending)
  } finally {
    // 即使有 agent 进程未能结束（测试因此失败），也要清掉本次的临时目录。
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("ACP stdio：请求路由与流式回复", () => {
  it("按 ACP v1 发送握手、建会话与 prompt，并只收集当前会话的文本块", async () => {
    const { conn, logFile } = open("ok")
    const sessionId = await handshake(conn)
    await expect(conn.prompt(sessionId, "你好吗", NEVER)).resolves.toEqual({ text: "你好！", stopReason: "end_turn" })

    const [initialize, fresh, prompt] = inbound(logFile)
    expect(initialize).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "smbot", version: "1" } },
    })
    expect(fresh).toEqual({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } })
    expect(prompt).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "s-fake", prompt: [{ type: "text", text: "你好吗" }] },
    })
  })

  it("按给定的参数、cwd 与私有 env 启动 agent：不经过 shell，不合并宿主环境", async () => {
    // 只存在于宿主进程环境里的探针变量：传输层不得把它带给 agent。
    process.env.SMBOT_HOST_ENV_PROBE = "host-only-value"
    try {
      // 含空格与 shell 元字符的参数：若经过 shell 会被拆分或解释，无法原样到达。
      const note = "note with space & meta;chars"
      const { conn, logFile } = open("ok", { args: [note], env: { SMBOT_PRIVATE_VALUE: "value-1" } })
      await handshake(conn)

      const [ready] = events(logFile, "ready")
      expect(ready?.argv).toEqual(["ok", note])
      expect(realpathSync(ready?.cwd as string)).toBe(realpathSync(dir))
      // 平台本身可能向子进程注入 PATH、TEMP 等系统变量（不经过传输层），所以只断言：
      // 给定的键值原样到达，且宿主独有的变量没有出现。
      const childEnv = ready?.env as Record<string, string>
      expect(childEnv).toMatchObject({ FAKE_ACP_LOG: logFile, SMBOT_TEST_MARKER: "1", SMBOT_PRIVATE_VALUE: "value-1" })
      expect(Object.keys(childEnv)).not.toContain("SMBOT_HOST_ENV_PROBE")
    } finally {
      delete process.env.SMBOT_HOST_ENV_PROBE
    }
  })

  it("原样返回 stopReason，忽略思考、工具、非文本与其他会话的更新", async () => {
    const noisy = open("noise_updates")
    await handshake(noisy.conn)
    await expect(noisy.conn.prompt("s-fake", "x", NEVER)).resolves.toEqual({ text: "AB", stopReason: "end_turn" })

    const limited = open("max_tokens")
    await handshake(limited.conn)
    await expect(limited.conn.prompt("s-fake", "x", NEVER)).resolves.toEqual({ text: "截断", stopReason: "max_tokens" })

    const odd = open("bad_result")
    await handshake(odd.conn)
    await expect(odd.conn.prompt("s-fake", "x", NEVER)).resolves.toEqual({ text: "", stopReason: "weird_reason" })
  })

  it("同一连接上的下一次 prompt 不会带入上一轮的文本", async () => {
    const { conn } = open("echo")
    await handshake(conn)
    await expect(conn.prompt("s-fake", "one", NEVER)).resolves.toEqual({ text: "echo:one", stopReason: "end_turn" })
    await expect(conn.prompt("s-fake", "two", NEVER)).resolves.toEqual({ text: "echo:two", stopReason: "end_turn" })
  })
})

describe("ACP stdio：入站请求一律拒绝", () => {
  it("对 session/request_permission 始终回复 cancelled，请求文案不构成授权", async () => {
    for (const scenario of ["permission", "permission_described"]) {
      const { conn, logFile } = open(scenario)
      await handshake(conn)
      await expect(conn.prompt("s-fake", "run", NEVER)).resolves.toEqual({ text: "denied", stopReason: "end_turn" })
      expect(events(logFile, "permission_response")[0]?.response).toEqual({
        jsonrpc: "2.0",
        id: 1000,
        result: { outcome: { outcome: "cancelled" } },
      })
    }
  })

  it("对文件、终端与未知方法的请求一律回复 method not found", async () => {
    const { conn, logFile } = open("tool_requests")
    await handshake(conn)
    await expect(conn.prompt("s-fake", "run", NEVER)).resolves.toEqual({ text: "ok", stopReason: "end_turn" })

    const answered = events(logFile, "request_response")
    expect(answered.map((entry) => entry.method)).toEqual(["fs/read_text_file", "terminal/create", "x/custom"])
    for (const entry of answered) {
      expect(entry.response).toEqual({
        jsonrpc: "2.0",
        id: expect.any(Number),
        error: { code: -32601, message: "Method not found" },
      })
    }
  })
})

describe("ACP stdio：elicitation 表单往返", () => {
  /** 假 agent 记录的所有 elicitation 应答（含被客户端直接 cancel 的）。 */
  const elicitationResponses = (file: string): Entry[] =>
    events(file, "client_response").filter((entry) => entry.method === "elicitation/create")

  it("能力按连接显式声明：默认 initialize 不带 elicitation，启用后才声明 form", async () => {
    const plain = open("ok")
    await handshake(plain.conn)
    expect(inbound(plain.logFile)[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "smbot", version: "1" },
    })

    const chat = open("elicit")
    await handshake(chat.conn, { elicitation: true })
    expect(inbound(chat.logFile)[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: "smbot", version: "1" },
    })
  })

  it("连接未启用表单能力时，即使 prompt 注册了回调也回 cancel 且不投递", async () => {
    const { conn, logFile } = open("elicit")
    await handshake(conn)
    let calls = 0
    await expect(conn.prompt("s-fake", "x", NEVER, { onElicitation: () => { calls += 1 } }))
      .resolves.toEqual({ text: "补充:/", stopReason: "end_turn" })
    expect(calls).toBe(0)
    expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "cancel" } },
    ])
    expect(conn.alive).toBe(true)
  })

  /**
   * 只走内存的假 agent：夹具表单是固定的，负数边界这类报文只能在内存里构造。
   * initialize / session/new 自动应答；prompt 与 elicitation 的应答由用例决定。
   */
  function memoryAgent(preset?: string, configOptions?: unknown[], steering?: unknown): { conn: AcpConnection; written: Entry[]; deliver: (message: Entry) => void } {
    const written: Entry[] = []
    let sendFrame: (message: Entry) => void = () => {}
    const conn = new AcpConnection((sink: AcpTransportSink) => {
      sendFrame = (message) => sink.data(`${JSON.stringify(message)}\n`)
      return {
        stderrBytes: 0,
        write(data: string) {
          for (const line of data.split("\n").filter(Boolean)) {
            const message = JSON.parse(line) as Entry
            written.push(message)
            if (message.method === "initialize") {
              queueMicrotask(() => sendFrame({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, _meta: { steering } } }))
            }
            if (message.method === "session/new") {
              queueMicrotask(() => sendFrame({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-mem", configOptions } }))
            }
          }
          return true
        },
        // 与真实 agent 的 stdin EOF 一致：收到 EOF 即结束，连接据此完成清理。
        endInput: () => sink.exit(0, null),
        terminate: () => {},
        kill: () => {},
      }
    }, { sessionCwd: dir, preset })
    opened.push(conn)
    return { conn, written, deliver: (message) => sendFrame(message) }
  }

  it("ZCode 插话只交给声明支持当前轮写入的原连接，独立回执不结束主任务", async () => {
    const { conn, written, deliver } = memoryAgent("zcode", undefined, { supported: true, timings: ["now"] })
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    expect(await conn.guide(sessionId, "early")).toBe(false)
    const done = conn.prompt(sessionId, "first", NEVER)
    const main = written.at(-1)!.id
    expect(await conn.guide("other", "wrong")).toBe(false)
    const steer = conn.guide(sessionId, "extra")
    expect(await conn.guide(sessionId, "overlap")).toBe(false)
    expect(written.at(-1)).toMatchObject({
      method: "_session/steering",
      params: {
        sessionId,
        prompt: [{ type: "text", text: "extra" }],
        _meta: { steering: { priority: "now", idleBehavior: "promptRequired" } },
      },
    })
    deliver({ id: written.at(-1)!.id, result: { outcome: "queued" } })
    expect(await steer).toBe(true)
    deliver({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "result" } },
      },
    })
    deliver({ id: main, result: { stopReason: "end_turn" } })
    await expect(done).resolves.toEqual({ text: "result", stopReason: "end_turn" })
    expect(await conn.guide(sessionId, "late")).toBe(false)
    expect(written.filter((m) => m.method === "_session/steering")).toHaveLength(1)
  })

  it("Codex 异步问题逐张显示，按编号撤回，拒绝过期答复与空答", async () => {
    const { conn, written, deliver } = memoryAgent("codex")
    conn.enableFormElicitation()
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    expect(written[0]).toMatchObject({ params: { clientCapabilities: { session: { notices: {} } } } })
    const seen: Array<number | string> = [], closed = vi.fn(), dropped = vi.fn()
    const done = conn.prompt(sessionId, "问", NEVER, {
      onElicitation: q => seen.push(q.id), onFormClosed: closed, onDroppedAnswer: dropped,
    })
    const prompt = written.at(-1)!.id
    const ask = (id: number) => deliver({ id, method: "elicitation/create", params: {
      mode: "form", sessionId, message: "请选择", _meta: { codex: { delivery: "async" } },
      requestedSchema: { properties: { question_0: { type: "string", title: "问题" + id } } },
    } })
    const cancel = (requestId: number) => deliver({ method: "$/cancel_request", params: { requestId } })
    ask(0); ask(1); ask(2); ask(3)
    expect(seen).toEqual([0])
    expect(conn.answerElicitation(0, { action: "accept", content: {} })).toBe("invalid")
    cancel(4); cancel(1); cancel(0)
    await Promise.resolve()
    expect(seen).toEqual([0, 2])
    expect(conn.answerElicitation(0, { action: "cancel" })).toBe("unknown")
    expect(conn.answerElicitation(2, { action: "decline" })).toBe("ok")
    await Promise.resolve()
    expect(seen).toEqual([0, 2, 3])
    expect(conn.answerElicitation(3, { action: "cancel" })).toBe("ok")
    expect(written.slice(-2)).toMatchObject([{ id: 2, result: { action: "decline" } }, { id: 3, result: { action: "cancel" } }])
    for (const sid of ["other", sessionId]) deliver({ method: "session/update", params: {
      sessionId: sid, update: { sessionUpdate: "notice", title: "Answer not sent", severity: "warning" },
    } })
    expect(dropped).toHaveBeenCalledTimes(1)
    for (let i = 5; i <= 13; i++) ask(i)
    expect(closed).toHaveBeenCalledWith({ kind: "capacity", id: 13 })
    deliver({ id: prompt, result: { stopReason: "end_turn" } })
    await done
    expect(closed).toHaveBeenCalledWith({ kind: "expired", id: 12, questions: ["问题12"] })
    expect(conn.answerElicitation(5, { action: "cancel" })).toBe("unknown")
  })

  it("按逻辑题数校验成对字段，独立处理提示、选项、超限和保密标记", async () => {
    const { conn, written, deliver } = memoryAgent("codex")
    conn.enableFormElicitation()
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    const forms: AcpElicitationRequest[] = [], closed = vi.fn()
    const done = conn.prompt(sessionId, "问", NEVER, { onElicitation: q => forms.push(q), onFormClosed: closed })
    const prompt = written.at(-1)!.id
    const choices = (count: number, size: number, secret = false) => Object.fromEntries(Array.from({ length: count }, (_, i) => {
      const name = "question_" + i
      const option = "选".repeat(size)
      return [
        [name, { type: "string", title: i ? "问题" : "问".repeat(1996), oneOf: [{ const: option, title: option }],
          _meta: { codex: { isSecret: secret } } }],
        [name + "_note", { type: "string", _meta: { codex: { questionId: name, role: "user_note" } } }],
      ]
    }).flat())
    const ask = (id: number, properties: unknown) => deliver({ id, method: "elicitation/create", params: {
      mode: "form", sessionId, message: "问".repeat(1996) + " (+5 more)", _meta: { codex: { delivery: "async" } },
      requestedSchema: { properties },
    } })
    ask(10, choices(1, 4, true))
    ask(11, choices(11, 4))
    ask(12, choices(1, 513))
    ask(13, choices(6, 201))
    expect(closed.mock.calls.map(([note]) => note)).toEqual([
      { id: 10, kind: "secret" }, { id: 11, kind: "limits" }, { id: 12, kind: "limits" },
    ])
    expect(forms).toHaveLength(1)
    expect(forms[0]?.fields).toHaveLength(12)
    expect(forms[0]?.message).toHaveLength(1996)
    expect(conn.answerElicitation(13, { action: "accept", content: { question_5_note: "周三" } })).toBe("ok")
    deliver({ id: prompt, result: { stopReason: "end_turn" } })
    await done
  })

  it.each([
    [-32003, "unknown", "acp_codex_quota"], [-32603, "contextWindowExceeded", "acp_codex_context"],
    [-32603, "serverOverloaded", "acp_codex_busy"], [-32603, "rateLimitExceeded", "acp_codex_rate"],
    [-32603, "unknown", "acp_agent_error"],
  ] as const)("Codex 错误仅识别已知码 %i 和已知字段 %s", async (code, codexErrorInfo, expected) => {
    const { conn, written, deliver } = memoryAgent("codex")
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    const done = conn.prompt(sessionId, "问", NEVER)
    deliver({ id: written.at(-1)!.id, error: { code, data: { codexErrorInfo }, message: "private details" } })
    await expect(done).rejects.toMatchObject({ code: expected })
  })

  it.each([
    ["codex", 206, 4, true],
    ["codex", 2000, 4, true],
    ["codex", 2001, 4, false],
    ["codex", 206, 201, false],
    ["zcode", 206, 4, false],
  ] as const)("%s 表单问题长 %i、选项长 %i 时只放宽 Codex 问题标题", async (preset, size, optionSize, visible) => {
    const { conn, written, deliver } = memoryAgent(preset)
    conn.enableFormElicitation()
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    const asks: AcpElicitationRequest[] = []
    const result = conn.prompt(sessionId, "提问", NEVER, { onElicitation: ask => asks.push(ask) })
    const prompt = written.at(-1)!.id
    const title = "问".repeat(size)
    deliver({ jsonrpc: "2.0", id: 89, method: "elicitation/create", params: {
      sessionId, mode: "form", message: "请补充", _meta: { codex: { delivery: "async" } },
      requestedSchema: { type: "object", properties: {
        first: { type: "string", title, oneOf: [{ const: "yes", title: "选".repeat(optionSize) }] },
        second: { type: "string", title: "第二个问题" },
      } },
    } })
    if (asks.length) conn.answerElicitation(89, { action: "accept", content: { first: "yes" } })
    deliver({ jsonrpc: "2.0", id: prompt, result: { stopReason: "end_turn" } })
    await result
    expect(asks.length).toBe(visible ? 1 : 0)
    if (visible) expect(asks[0]!.fields.map(f => f.title)).toEqual([title, "第二个问题"])
    expect(written.at(-1)).toMatchObject({ id: 89, result: { action: visible ? "accept" : "cancel" } })
  })

  it("自主执行保留业务追问，丢弃追问前的说明，明确的终稿优先于迟到的事件", async () => {
    const value = "agent-full-access"
    const mode = { id:"mode", category:"mode", type:"select", options:[{ value }] }
    const { conn, written, deliver } = memoryAgent("codex", [mode])
    conn.enableFormElicitation()
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    const ready = conn.prepareEmployeeTurn(sessionId, NEVER)
    deliver({jsonrpc:"2.0",id:written.at(-1)?.id,result:{configOptions:[{ ...mode, currentValue:value }]}})
    await ready
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt(sessionId,"report",NEVER,{ autonomous:true, finalOnly:true, onElicitation:r=>asks.push(r) })
    const update = (update: Entry) => deliver({jsonrpc:"2.0",method:"session/update",params:{sessionId,update}})
    const chunk = (text:string,messageId:string,phase?:string) =>
      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text},messageId,phase})
    chunk("请补充","before")
    deliver({jsonrpc:"2.0",id:88,method:"elicitation/create",params:{sessionId,mode:"form",message:"收件人",
      requestedSchema:{type:"object",properties:{name:{type:"string",title:"姓名"}}}}})
    expect(asks[0]?.message).toBe("收件人")
    expect(conn.answerElicitation(88,{action:"accept",content:{name:"示例"}})).toBe("ok")
    update({sessionUpdate:"config_option_update",configOptions:[{id:"effort"}]})
    chunk("写好了","answer","final_answer")
    update({sessionUpdate:"tool_call",toolCallId:"late"})
    chunk("。","answer")
    chunk("附加过程","late")
    deliver({jsonrpc:"2.0",id:written.find(r=>r.method==="session/prompt")?.id,result:{stopReason:"end_turn"}})
    expect((await turn).text).toBe("写好了。")
  })

  it("活动只来自当前任务的新推理、正文或工具变化，回调不携带内容", async () => {
    const { conn, written, deliver } = memoryAgent("codex")
    await conn.initialize(NEVER)
    await conn.newSession(NEVER)
    const activity = vi.fn()
    const turn = conn.prompt("s-mem","report",NEVER,{ finalOnly:true, onActivity:activity })
    const update = (update: Entry, sessionId = "s-mem") => deliver({jsonrpc:"2.0",method:"session/update",params:{sessionId,update}})
    const content = {type:"text",text:"private"}
    update({sessionUpdate:"agent_message_chunk",content},"other")
    update({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:" "}})
    update({sessionUpdate:"usage_update",size:1000,used:1})
    expect(activity).not.toHaveBeenCalled()
    update({sessionUpdate:"agent_thought_chunk",content})
    update({sessionUpdate:"agent_message_chunk",content,phase:"commentary"})
    update({sessionUpdate:"tool_call",toolCallId:"t1",status:"pending"})
    const tool = {sessionUpdate:"tool_call_update",toolCallId:"t1",status:"in_progress",rawOutput:"step"}
    update(tool)
    update(tool)
    update({...tool,rawOutput:"step 2"})
    expect(activity.mock.calls).toEqual([[],[],[],[],[]])
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"done"}})
    deliver({jsonrpc:"2.0",id:written.at(-1)?.id,result:{stopReason:"end_turn"}})
    expect((await turn).text).toBe("done")
    expect(activity).toHaveBeenCalledTimes(6)
  })

  it("静默检查只跟踪当前轮已启动的命令，完成、失败和旧更新都不续命", async () => {
    const { conn, written, deliver } = memoryAgent("codex")
    await conn.initialize(NEVER)
    await conn.newSession(NEVER)
    const turn = conn.prompt("s-mem","run",NEVER,{ finalOnly:true, onActivity:vi.fn() })
    const update = (toolCallId:string, status:string, kind?:string, sessionId="s-mem") => deliver({
      jsonrpc:"2.0",method:"session/update",params:{sessionId,update:{
        sessionUpdate:kind ? "tool_call":"tool_call_update",toolCallId,kind,status,
      }},
    })
    update("another","in_progress","execute","elsewhere")
    update("read","in_progress","read")
    update("one","pending","execute")
    expect(conn.executingCommand).toBe(false)
    update("one","in_progress")
    update("two","in_progress","execute")
    update("one","completed")
    expect(conn.executingCommand).toBe(true)
    update("two","failed")
    update("one","in_progress","execute")
    expect(conn.executingCommand).toBe(false)
    update("three","in_progress","execute")
    deliver({jsonrpc:"2.0",id:written.at(-1)?.id,result:{stopReason:"end_turn"}})
    await turn
    expect(conn.executingCommand).toBe(false)
  })

  it("数字员工按消息和工具边界提取整段终稿，过滤旁白，忽略迟到的工具更新", async () => {
    const { conn, written, deliver } = memoryAgent("codex")
    await conn.initialize(NEVER)
    await conn.newSession(NEVER)
    const turn = conn.prompt("s-mem","report",NEVER,{ finalOnly:true })
    const update = (update: Entry) => deliver({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s-mem",update}})
    const chunk = (text:string, messageId?:string, phase?:string) => update({
      sessionUpdate:"agent_message_chunk",content:{type:"text",text},messageId, _meta:{jetbrains:{air:{phase}}},
    })
    chunk("我先检查")
    update({sessionUpdate:"tool_call",toolCallId:"t1",kind:"execute"})
    chunk("我来汇总", "progress")
    chunk("第一段", "answer")
    update({sessionUpdate:"tool_call_update",toolCallId:"t1",status:"completed"})
    chunk("\n第二段", "answer")
    chunk("", "end")
    chunk("附加过程", "other", "commentary")
    deliver({jsonrpc:"2.0",id:written.find(r=>r.method==="session/prompt")?.id,result:{stopReason:"end_turn"}})
    expect((await turn).text).toBe("第一段\n第二段")
  })

  it.each([
    ["write", "completed", "文件已写入"],
    ["other", "completed", ""],
    ["write", "pending", ""],
    ["write", "failed", ""],
  ])("ZCode 终稿后重放工具 %s %s 时区分旧回执和新操作", async (id, status, expected) => {
    const { conn, written, deliver } = memoryAgent("zcode")
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    const ask = async (replay: boolean) => {
      const turn = conn.prompt(sessionId, "report", NEVER, { finalOnly: true })
      const update = (update: Entry) => deliver({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })
      if (replay) {
        update({ sessionUpdate: "tool_call", toolCallId: "write", status: "pending" })
        update({ sessionUpdate: "tool_call_update", toolCallId: "write", status: "completed" })
      }
      update({ sessionUpdate: "agent_message_chunk", messageId: "last", content: { type: "text", text: "文件已写入" } })
      update({ sessionUpdate: "tool_call", toolCallId: id, status })
      deliver({ jsonrpc: "2.0", id: written.at(-1)?.id, result: { stopReason: "end_turn" } })
      return (await turn).text
    }
    expect(await ask(true)).toBe(expected)
    expect(await ask(false)).toBe("")
  })

  it("无消息编号也不把工具前的说明当最终回复", async () => {
    const { conn, written, deliver } = memoryAgent()
    await conn.initialize(NEVER)
    await conn.newSession(NEVER)
    const turn = conn.prompt("s-mem","report",NEVER,{ finalOnly:true })
    for (const update of [
      {sessionUpdate:"agent_message_chunk",content:{type:"text",text:"即将查找"}},
      {sessionUpdate:"tool_call",toolCallId:"t1",kind:"search"},
      {sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"思考"}},
    ]) deliver({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s-mem",update}})
    deliver({jsonrpc:"2.0",id:written.find(r=>r.method==="session/prompt")?.id,result:{stopReason:"end_turn"}})
    expect((await turn).text).toBe("")
  })

  it("Codex 工作区终端仅在当前轮次和有效的工作区模式下可用，降权立即失效", async () => {
    const { conn, deliver, written } = memoryAgent("codex")
    await conn.initialize(NEVER)
    const id = await conn.newSession(NEVER)
    function change(currentValue: string, sessionId = id) {
      const mode = { id: "mode", category: "mode", type: "select", currentValue,
        options: [{ group: "sandbox", options: [{ value: "workspace-write" }, { value: "read-only" }] }] }
      deliver({ jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: [mode] } } })
    }
    change("workspace-write")
    expect(conn.codexWorkspaceActive).toBe(false)
    const pending = conn.prompt(id, "test", NEVER)
    expect(conn.codexWorkspaceActive).toBe(true)
    change("read-only")
    expect(conn.codexWorkspaceActive).toBe(false)
    change("workspace-write", "other")
    expect(conn.codexWorkspaceActive).toBe(false)
    change("agent-full-access") // Not one of the offered options.
    expect(conn.codexWorkspaceActive).toBe(false)
    change("workspace-write")
    expect(conn.codexWorkspaceActive).toBe(true)
    deliver({ jsonrpc: "2.0", id: written.at(-1)!.id, result: { stopReason: "end_turn" } })
    await pending
    expect(conn.codexWorkspaceActive).toBe(false)
  })

  it("只保留当前会话明确标识的 Skill 名称，过滤普通命令、路径与重复值", async () => {
    const { conn, deliver } = memoryAgent()
    await conn.initialize(NEVER)
    const sessionId = await conn.newSession(NEVER)
    const skill = { name: "dsh-doc", input: { hint: "instructions for the skill" } }
    const publish = (id: string) => deliver({
      jsonrpc: "2.0", method: "session/update", params: { sessionId: id, update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [null, { name: "help" }, skill, skill, { ...skill, name: "/home/private" }],
      } },
    })
    publish("other")
    expect(conn.skillNames).toBeUndefined()
    publish(sessionId)
    expect(conn.skillNames).toEqual(["dsh-doc"])
    const pending = conn.newSession(NEVER)
    publish(sessionId)
    await pending
    expect(conn.skillNames).toEqual(["dsh-doc"])
  })

  it("本人会话仅转交匹配的原生权限选择，答复一次且不代为选中", async () => {
    const { conn, written, deliver } = memoryAgent()
    conn.enableFormElicitation()
    await conn.initialize(NEVER)
    await conn.newSession(NEVER)
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-mem","read",NEVER,{ ownerPermissions:true, onElicitation:ask=>asks.push(ask) })
    const request = (id:number,sessionId="s-mem") => deliver({jsonrpc:"2.0",id,method:"session/request_permission",
      params:{sessionId,toolCall:{title:"Read report"},options:[
        {kind:"allow_once",optionId:"one",name:"Allow"},{kind:"reject_once",optionId:"no",name:"Reject"}]}})
    request(801,"other")
    request(802)
    request(803)
    expect(asks).toHaveLength(1)
    expect(written.filter(r=>r.id===801 || r.id===803)).toMatchObject([801,803].map(id=>({id,result:{outcome:{outcome:"cancelled"}}})))
    expect(written.some(r=>r.id===802)).toBe(false)
    const answer = (permission:string) => conn.answerElicitation(asks[0]!.id,{action:"accept",content:{permission}})
    expect(answer("unknown")).toBe("invalid")
    expect(answer("one")).toBe("ok")
    expect(answer("one")).toBe("unknown")
    expect(written.find(r=>r.id===802)).toMatchObject({result:{outcome:{outcome:"selected",optionId:"one"}}})
    deliver({jsonrpc:"2.0",id:written.find(r=>r.method==="session/prompt")?.id,result:{stopReason:"end_turn"}})
    await turn
  })

  it("integer 的 minimum / maximum 允许负数，越界答复仍被拒绝", async () => {
    const { conn, written, deliver } = memoryAgent()
    conn.enableFormElicitation()
    await conn.initialize(NEVER)
    await expect(conn.newSession(NEVER)).resolves.toBe("s-mem")

    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-mem", "调整参数", NEVER, { onElicitation: (request) => asks.push(request) })
    deliver({
      jsonrpc: "2.0",
      id: 1000,
      method: "elicitation/create",
      params: {
        sessionId: "s-mem",
        mode: "form",
        message: "请填写偏移量",
        requestedSchema: {
          type: "object",
          properties: {
            offset: { type: "integer", title: "偏移量", minimum: -10, maximum: -1 },
            delta: { type: "integer", title: "增量", minimum: -5, maximum: -1, default: -2 },
          },
        },
      },
    })
    await waitFor(() => asks.length === 1)

    const ask = asks[0]!
    expect(ask).toMatchObject({ id: 1000, sessionId: "s-mem", message: "请填写偏移量" })
    const byName = new Map(ask.fields.map((field) => [field.name, field]))
    expect(byName.get("offset")).toMatchObject({ type: "integer", minimum: -10, maximum: -1 })
    expect(byName.get("delta")).toMatchObject({ type: "integer", minimum: -5, maximum: -1, default: -2 })

    // 低于下限、非整数、超过上限：schema 不变，ASK 不被消耗。
    expect(conn.answerElicitation(ask.id, { action: "accept", content: { offset: -11 } })).toBe("invalid")
    expect(conn.answerElicitation(ask.id, { action: "accept", content: { offset: -2.5 } })).toBe("invalid")
    expect(conn.answerElicitation(ask.id, { action: "accept", content: { offset: -1, delta: 0 } })).toBe("invalid")
    // 取到负值下限的答复有效，且只写回这一次 accept。
    expect(conn.answerElicitation(ask.id, { action: "accept", content: { offset: -10, delta: -5 } })).toBe("ok")
    expect(written.filter((entry) => entry.id === 1000)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "accept", content: { offset: -10, delta: -5 } } },
    ])

    const promptId = written.find((entry) => entry.method === "session/prompt")?.id
    expect(typeof promptId).toBe("number")
    deliver({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
    await expect(turn).resolves.toEqual({ text: "", stopReason: "end_turn" })
  })

  it("把多字段表单交给调用方；accept 后写回原 id 与 content，本轮继续完成", async () => {
    const { conn, logFile } = open("elicit")
    await handshake(conn, { elicitation: true })
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-fake", "报障", NEVER, { onElicitation: (request) => asks.push(request) })
    await waitFor(() => asks.length === 1)

    const ask = asks[0]!
    expect(ask).toMatchObject({ id: 1000, sessionId: "s-fake", message: "请补充工单信息", toolCallId: "tc-elicit" })
    expect(ask.fields.map((field) => [field.name, field.type, field.required])).toEqual([
      ["subject", "string", true],
      ["priority", "string", true],
      ["channel", "string", false],
      ["tags", "array", false],
      ["urgent", "boolean", false],
      ["count", "integer", false],
    ])
    const byName = new Map(ask.fields.map((field) => [field.name, field]))
    expect(byName.get("subject")).toMatchObject({ title: "主题", description: "一句话概括", minLength: 1, maxLength: 40 })
    expect(byName.get("priority")?.options).toEqual([{ value: "low", title: "low" }, { value: "high", title: "high" }])
    expect(byName.get("channel")?.options).toEqual([
      { value: "web", title: "网页" },
      { value: "phone", title: "电话", description: "电话接入" },
    ])
    expect(byName.get("tags")?.options).toEqual([{ value: "bug", title: "bug" }, { value: "question", title: "question" }])
    expect(byName.get("count")).toMatchObject({ minimum: 1, maximum: 5 })

    const content = { subject: "无法登录", priority: "high", channel: "web", tags: ["bug"], urgent: true, count: 2 }
    expect(conn.answerElicitation(ask.id, { action: "accept", content })).toBe("ok")
    await expect(turn).resolves.toEqual({ text: "补充:无法登录/high", stopReason: "end_turn" })
    expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "accept", content } },
    ])

    // 已结算的 ASK 不能再答，也不重复写回。
    expect(conn.answerElicitation(ask.id, { action: "cancel" })).toBe("unknown")
    expect(elicitationResponses(logFile)).toHaveLength(1)
  })

  it("decline / cancel 只写 action，不带 content；本轮继续完成", async () => {
    for (const action of ["decline", "cancel"] as const) {
      const { conn, logFile } = open("elicit")
      await handshake(conn, { elicitation: true })
      const asks: AcpElicitationRequest[] = []
      const turn = conn.prompt("s-fake", "x", NEVER, { onElicitation: (request) => asks.push(request) })
      await waitFor(() => asks.length === 1)

      expect(conn.answerElicitation(asks[0]!.id, { action })).toBe("ok")
      await expect(turn).resolves.toEqual({ text: "补充:/", stopReason: "end_turn" })
      expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
        { jsonrpc: "2.0", id: 1000, result: { action } },
      ])
    }
  })

  it("答复必须符合 schema 且绑定原 session；无效答复不写回，之后仍可正常应答", async () => {
    const { conn, logFile } = open("elicit")
    await handshake(conn, { elicitation: true })
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-fake", "x", NEVER, { onElicitation: (request) => asks.push(request) })
    await waitFor(() => asks.length === 1)
    const id = asks[0]!.id

    // 缺必填、单选值不在候选、未知字段、多选重复、整数越界、布尔类型不对。
    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x" } })).toBe("invalid")
    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x", priority: "urgent" } })).toBe("invalid")
    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x", priority: "low", extra: 1 } })).toBe("invalid")
    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x", priority: "low", tags: ["bug", "bug"] } })).toBe("invalid")
    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x", priority: "low", count: 9 } })).toBe("invalid")
    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x", priority: "low", urgent: "yes" } })).toBe("invalid")
    // session 不符视为未知 ASK，不消耗这次问答。
    expect(conn.answerElicitation(id, { action: "decline" }, "s-other")).toBe("unknown")
    expect(elicitationResponses(logFile)).toHaveLength(0)

    expect(conn.answerElicitation(id, { action: "accept", content: { subject: "x", priority: "low" } }, "s-fake")).toBe("ok")
    await expect(turn).resolves.toEqual({ text: "补充:x/low", stopReason: "end_turn" })
    expect(elicitationResponses(logFile)).toHaveLength(1)
  })

  it("prompt 未注册 onElicitation 时自动回 cancel，旧调用不受影响", async () => {
    const { conn, logFile } = open("elicit")
    await handshake(conn, { elicitation: true })
    await expect(conn.prompt("s-fake", "x", NEVER)).resolves.toEqual({ text: "补充:/", stopReason: "end_turn" })
    expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "cancel" } },
    ])
    expect(conn.alive).toBe(true)
  })

  it("回调抛异常时回 cancel，turn 继续完成", async () => {
    const { conn, logFile } = open("elicit")
    await handshake(conn, { elicitation: true })
    const turn = conn.prompt("s-fake", "x", NEVER, {
      onElicitation: () => {
        throw new Error("synthetic callback failure")
      },
    })
    await expect(turn).resolves.toEqual({ text: "补充:/", stopReason: "end_turn" })
    expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "cancel" } },
    ])
    expect(conn.alive).toBe(true)
  })

  it("无效 schema、超过字段上限、session 不符的 elicitation 一律回 cancel 且不投递", async () => {
    for (const scenario of ["elicit_invalid", "elicit_too_many", "elicit_wrong_session"]) {
      const { conn, logFile } = open(scenario)
      await handshake(conn, { elicitation: true })
      let calls = 0
      await expect(conn.prompt("s-fake", "x", NEVER, { onElicitation: () => { calls += 1 } }))
        .resolves.toEqual({ text: "cancel", stopReason: "end_turn" })
      expect(calls).toBe(0)
      expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
        { jsonrpc: "2.0", id: 1000, result: { action: "cancel" } },
      ])
    }
  })

  it("同一连接同时只保留一个 ASK：第二个直接回 cancel，第一个仍可正常应答", async () => {
    const { conn, logFile } = open("elicit_double")
    await handshake(conn, { elicitation: true })
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-fake", "x", NEVER, { onElicitation: (request) => asks.push(request) })
    await waitFor(() => asks.length === 1 && elicitationResponses(logFile).length >= 1)

    expect(asks).toHaveLength(1)
    expect(conn.answerElicitation(asks[0]!.id, { action: "accept", content: { subject: "a", priority: "low" } })).toBe("ok")
    await expect(turn).resolves.toEqual({ text: "first:accept;second:cancel", stopReason: "end_turn" })

    const responses = new Map(elicitationResponses(logFile).map((entry) => [entry.id, entry.response]))
    expect(responses.get(1001)).toEqual({ jsonrpc: "2.0", id: 1001, result: { action: "cancel" } })
    expect(responses.get(1000)).toEqual({
      jsonrpc: "2.0",
      id: 1000,
      result: { action: "accept", content: { subject: "a", priority: "low" } },
    })
  })

  it("ASK 超过时限：先回 cancel，本轮以 acp_elicitation_timeout 结束并清理进程", async () => {
    const { conn, logFile } = open("elicit_hang", { elicitationTimeoutMs: 120 })
    await handshake(conn, { elicitation: true })
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-fake", "x", NEVER, { onElicitation: (request) => asks.push(request) })
    await waitFor(() => asks.length === 1)

    expect(await failure(turn)).toMatchObject({ code: ACP_ERROR.ELICITATION_TIMEOUT, accepted: true })
    expect(conn.alive).toBe(false)
    expect(conn.answerElicitation(asks[0]!.id, { action: "decline" })).toBe("unknown")
    await ended(conn)
    expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "cancel" } },
    ])
  })

  it("prompt 被取消时未应答 ASK 一并作废，并尽力回 cancel", async () => {
    const { conn, logFile } = open("elicit_hang")
    await handshake(conn, { elicitation: true })
    const controller = new AbortController()
    const asks: AcpElicitationRequest[] = []
    const done = ended(conn)
    const turn = conn.prompt("s-fake", "x", controller.signal, { onElicitation: (request) => asks.push(request) })
    await waitFor(() => asks.length === 1)

    controller.abort()
    expect(await failure(turn)).toMatchObject({ code: ACP_ERROR.ABORTED, accepted: true })
    expect(conn.answerElicitation(asks[0]!.id, { action: "decline" })).toBe("unknown")
    await done
    expect(methods(logFile)).toEqual(["initialize", "session/new", "session/prompt", "elicitation/create", "session/cancel"])
    expect(elicitationResponses(logFile).map((entry) => entry.response)).toEqual([
      { jsonrpc: "2.0", id: 1000, result: { action: "cancel" } },
    ])
  })

  it("close() 使未应答 ASK 失效，迟到答复返回 unknown 且不写回", async () => {
    const { conn, logFile } = open("elicit_hang")
    await handshake(conn, { elicitation: true })
    const asks: AcpElicitationRequest[] = []
    const turn = conn.prompt("s-fake", "x", NEVER, { onElicitation: (request) => asks.push(request) })
    await waitFor(() => asks.length === 1)

    conn.close()
    expect(await failure(turn)).toMatchObject({ code: ACP_ERROR.CLOSED, accepted: true })
    expect(conn.answerElicitation(asks[0]!.id, { action: "decline" })).toBe("unknown")
    expect(elicitationResponses(logFile)).toHaveLength(0)
  })
})

describe("ACP stdio：错误映射", () => {
  it("Codex 建会话时没有附加 data 的认证失败仍引导登录", async () => {
    const { conn } = open("codex_login")
    await conn.initialize(NEVER)
    expect(await failure(conn.newSession(NEVER))).toMatchObject({ code: ACP_ERROR.AUTH_REQUIRED, accepted: false })
  })

  it("agent 要求登录时返回 acp_auth_required，错误信息不含 agent 原文", async () => {
    const { conn } = open("auth_required")
    const error = await failure(conn.initialize(NEVER))
    expect(error).toMatchObject({ code: ACP_ERROR.AUTH_REQUIRED, accepted: false })
    expect(error.message).not.toMatch(/Authentication required|FAKE-AUTH-TOKEN-XYZ|acp\.invalid/)
    expect(conn.alive).toBe(false)
  })

  it("agent 进程退出后返回 acp_transport_offline，之后的操作立即失败", async () => {
    const { conn } = open("offline")
    const error = await failure(conn.initialize(NEVER))
    expect(error).toMatchObject({ code: ACP_ERROR.TRANSPORT_OFFLINE, accepted: false })
    expect(await failure(conn.newSession(NEVER))).toMatchObject({ code: ACP_ERROR.TRANSPORT_OFFLINE, accepted: false })
    expect(conn.alive).toBe(false)
  })

  it("启动器无法启动时返回 acp_spawn_failed", async () => {
    const { conn } = open("ok", { command: path.join(dir, "missing-agent.exe") })
    expect(await failure(conn.initialize(NEVER))).toMatchObject({ code: ACP_ERROR.SPAWN_FAILED, accepted: false })
    expect(conn.alive).toBe(false)
  })

  it("prompt 期间进程崩溃：acp_transport_offline，且 accepted=true 表示不得重试", async () => {
    const { conn } = open("crash_on_prompt")
    await handshake(conn)
    expect(await failure(conn.prompt("s-fake", "x", NEVER))).toMatchObject({
      code: ACP_ERROR.TRANSPORT_OFFLINE,
      accepted: true,
    })
    expect(conn.alive).toBe(false)
  })

  it("握手后进程结束：之后的操作返回 acp_transport_offline", async () => {
    // 空闲期间进程结束：没有在途操作，连接被标记为不可用，之后的操作立即失败。
    const idle = open("eof_after_init")
    await expect(idle.conn.initialize(NEVER)).resolves.toBeUndefined()
    await ended(idle.conn)
    expect(idle.conn.alive).toBe(false)
    expect(await failure(idle.conn.newSession(NEVER))).toMatchObject({ code: ACP_ERROR.TRANSPORT_OFFLINE, accepted: false })

    // 进程恰好在上一个操作结束后退出：下一个操作无论在哪一步遇到进程退出，结果都相同。
    const racing = open("eof_after_init")
    await expect(racing.conn.initialize(NEVER)).resolves.toBeUndefined()
    expect(await failure(racing.conn.newSession(NEVER))).toMatchObject({ code: ACP_ERROR.TRANSPORT_OFFLINE, accepted: false })
  })

  it("agent 应答后立即退出：应答仍然送达，连接随后标记为不可用", async () => {
    const { conn } = open("reply_then_exit")
    await handshake(conn)
    await expect(conn.prompt("s-fake", "x", NEVER)).resolves.toEqual({ text: "bye", stopReason: "end_turn" })
    // stdout 结束与进程退出两个信号的先后不固定：首个信号只把连接标记为不可用，要等进程退出处理完才定案。
    // 所以等到进程结束再发下一个请求；只等「不可用」会恰好落在两者之间的宽限窗口里，拿到首个信号的原因码。
    await ended(conn)
    expect(conn.alive).toBe(false)
    expect(await failure(conn.newSession(NEVER))).toMatchObject({ code: ACP_ERROR.TRANSPORT_OFFLINE, accepted: false })
  })

  it("协议数据无效或版本不受支持时返回 acp_protocol_error", async () => {
    const garbage = open("bad_json")
    expect(await failure(garbage.conn.initialize(NEVER))).toMatchObject({ code: ACP_ERROR.PROTOCOL_ERROR, accepted: false })

    const version = open("bad_version")
    expect(await failure(version.conn.initialize(NEVER))).toMatchObject({ code: ACP_ERROR.PROTOCOL_ERROR, accepted: false })
    expect(version.conn.alive).toBe(false)
  })

  it("入站帧超过上限时返回 acp_frame_too_large", async () => {
    const { conn } = open("bad_frame")
    expect(await failure(conn.initialize(NEVER))).toMatchObject({ code: ACP_ERROR.FRAME_TOO_LARGE, accepted: false })
  })

  it("识别 DeepSeek 在首轮提示中返回的认证错误", async () => {
    const { conn } = open("login_required")
    await handshake(conn)
    expect(await failure(conn.prompt("s-fake", "x", NEVER))).toMatchObject({ code: ACP_ERROR.AUTH_REQUIRED, accepted: true })
  })

  it("agent 对 prompt 返回错误时返回 acp_agent_error，且 accepted=true", async () => {
    const { conn } = open("agent_error")
    await handshake(conn)
    const error = await failure(conn.prompt("s-fake", "x", NEVER))
    expect(error).toMatchObject({ code: ACP_ERROR.AGENT_ERROR, accepted: true })
    expect(error.message).not.toContain("FAKE-AGENT-ERROR-XYZ")
  })

  it("回复文本超过上限时中止 prompt 并返回 acp_reply_too_large", async () => {
    const { conn } = open("big_reply")
    await handshake(conn)
    expect(await failure(conn.prompt("s-fake", "x", NEVER))).toMatchObject({ code: ACP_ERROR.REPLY_TOO_LARGE, accepted: true })
    expect(conn.alive).toBe(false)
  })

  it("请求帧超过上限时不发送，返回 acp_request_too_large，连接仍可用", async () => {
    const { conn, logFile } = open("ok")
    await handshake(conn)
    const error = await failure(conn.prompt("s-fake", "x".repeat(ACP_MAX_FRAME_BYTES), NEVER))
    expect(error).toMatchObject({ code: ACP_ERROR.REQUEST_TOO_LARGE, accepted: false })
    expect(methods(logFile)).toEqual(["initialize", "session/new"])
    await expect(conn.prompt("s-fake", "small", NEVER)).resolves.toEqual({ text: "你好！", stopReason: "end_turn" })
  })

  it("prompt 参数无效时不发送", async () => {
    const { conn, logFile } = open("ok")
    await handshake(conn)
    const blank = await failure(conn.prompt("", "x", NEVER))
    expect(blank).toMatchObject({ code: ACP_ERROR.INVALID_PROMPT, accepted: false })
    const untyped = await failure(conn.prompt("s-fake", 42 as unknown as string, NEVER))
    expect(untyped).toMatchObject({ code: ACP_ERROR.INVALID_PROMPT, accepted: false })
    expect(methods(logFile)).toEqual(["initialize", "session/new"])
  })
})

describe("ACP stdio：取消、超时与关闭", () => {
  it("同一连接上的并发操作被拒绝，不影响在途操作", async () => {
    const { conn, logFile } = open("hang_prompt")
    await handshake(conn)
    const first = conn.prompt("s-fake", "first", NEVER)
    await waitFor(() => methods(logFile).includes("session/prompt"))

    const extra = await failure(conn.newSession(NEVER))
    expect(extra).toMatchObject({ code: ACP_ERROR.BUSY, accepted: false })
    const second = await failure(conn.prompt("s-fake", "second", NEVER))
    expect(second).toMatchObject({ code: ACP_ERROR.BUSY, accepted: false })

    conn.close()
    expect(await failure(first)).toMatchObject({ code: ACP_ERROR.CLOSED, accepted: true })
  })

  it("调用方的超时 signal 映射为 acp_timeout", async () => {
    const stalled = open("hang")
    const handshakeError = await failure(stalled.conn.initialize(AbortSignal.timeout(200)))
    expect(handshakeError).toMatchObject({ code: ACP_ERROR.TIMEOUT, accepted: false })
    expect(stalled.conn.alive).toBe(false)

    const turn = open("hang_prompt")
    await handshake(turn.conn)
    const turnError = await failure(turn.conn.prompt("s-fake", "x", AbortSignal.timeout(200)))
    expect(turnError).toMatchObject({ code: ACP_ERROR.TIMEOUT, accepted: true })
  })

  it("取消在途 prompt：尽力发送 session/cancel，随后清理进程", async () => {
    const { conn, logFile } = open("hang_prompt")
    await handshake(conn)
    const done = ended(conn)
    const controller = new AbortController()
    const turn = conn.prompt("s-fake", "x", controller.signal)
    await waitFor(() => methods(logFile).includes("session/prompt"))

    controller.abort()
    expect(await failure(turn)).toMatchObject({ code: ACP_ERROR.ABORTED, accepted: true })

    // 等 agent 进程结束后再核对记录：取消通知是在 stdin 上异步送达的。
    await done
    expect(methods(logFile)).toEqual(["initialize", "session/new", "session/prompt", "session/cancel"])
    expect(inbound(logFile).at(-1)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s-fake" } })
    expect(events(logFile, "exit")).toEqual([{ __event: "exit", code: 0 }])
  })

  it("signal 已取消时不发送任何请求，直接清理进程", async () => {
    const { conn, logFile } = open("ok")
    const done = ended(conn)
    const controller = new AbortController()
    controller.abort()

    const error = await failure(conn.prompt("s-fake", "x", controller.signal))
    expect(error).toMatchObject({ code: ACP_ERROR.ABORTED, accepted: false })
    expect(conn.alive).toBe(false)
    expect(inbound(logFile)).toEqual([])
    await done

    const early = open("ok")
    expect(await failure(early.conn.initialize(controller.signal))).toMatchObject({ code: ACP_ERROR.ABORTED, accepted: false })
    expect(early.conn.alive).toBe(false)
  })

  it("close() 幂等：agent 收到 stdin EOF 后自行退出，之后的操作返回 acp_closed", async () => {
    const { conn, logFile } = open("ok")
    await handshake(conn)
    const done = ended(conn)
    expect(conn.alive).toBe(true)

    conn.close()
    conn.close()
    expect(conn.alive).toBe(false)
    expect(await failure(conn.prompt("s-fake", "x", NEVER))).toMatchObject({ code: ACP_ERROR.CLOSED, accepted: false })

    await done
    expect(events(logFile, "stdin_eof")).toHaveLength(1)
    expect(events(logFile, "exit")).toEqual([{ __event: "exit", code: 0 }])
  })

  it("stdin EOF 后在宽限时间内仍未退出的进程会被终止", async () => {
    const { conn, logFile } = open("ignore_eof")
    await handshake(conn)
    const done = ended(conn)
    const started = Date.now()

    conn.close()
    await waitFor(() => events(logFile, "stdin_eof").length === 1)
    await done

    expect(Date.now() - started).toBeGreaterThanOrEqual(ACP_EXIT_GRACE_MS - 200)
    expect(events(logFile, "exit")).toEqual([])
  })

  it("prompt 结束之后才到达的取消不影响结果", async () => {
    const { conn } = open("ok")
    await handshake(conn)
    const controller = new AbortController()
    await expect(conn.prompt("s-fake", "x", controller.signal)).resolves.toEqual({ text: "你好！", stopReason: "end_turn" })

    controller.abort()
    expect(conn.alive).toBe(true)
  })
})

describe("ACP stdio：诊断不泄漏", () => {
  it("诊断只记录错误码、退出码与字节数，不含 stderr、agent 原文、提示词或认证信息", async () => {
    const noisy = open("stderr_noise")
    await handshake(noisy.conn)
    const noisyDone = ended(noisy.conn)
    const controller = new AbortController()
    const turn = noisy.conn.prompt("s-fake", "private prompt text", controller.signal)
    controller.abort()
    await failure(turn)
    await noisyDone

    const auth = open("auth_required")
    const authError = await failure(auth.conn.initialize(NEVER))

    const broken = open("agent_error")
    await handshake(broken.conn)
    const brokenError = await failure(broken.conn.prompt("s-fake", "private prompt text", NEVER))

    const text = [...logged, authError.message, brokenError.message].join("\n")
    expect(text).toMatch(/stderr=\d+B/)
    for (const secret of [
      "secret-token-XYZ",
      "Authentication required",
      "FAKE-AUTH-TOKEN-XYZ",
      "acp.invalid",
      "agent internal failure",
      "FAKE-AGENT-ERROR-XYZ",
      "private prompt text",
    ]) {
      expect(text).not.toContain(secret)
    }
  })
})

// Windows 上 Node 子进程关闭自身的 stdout/stdin 句柄后，父进程要到进程退出才能观察到，
// 这两种链路故障无法在 Windows 上稳定复现。
describe.skipIf(IS_WINDOWS)("ACP stdio：进程仍在运行时的链路故障", () => {
  it("响应流在应答到达前关闭：acp_response_eof", async () => {
    const { conn } = open("close_stdout")
    expect(await failure(conn.initialize(NEVER))).toMatchObject({ code: ACP_ERROR.RESPONSE_EOF, accepted: false })
    expect(conn.alive).toBe(false)
  })

  it("请求无法写入 agent 的 stdin：acp_write_failed", async () => {
    const { conn, logFile } = open("close_stdin")
    // 等 agent 先关闭 stdin，确保之后的写入必然失败。
    await waitFor(() => events(logFile, "stdin_closed").length === 1)
    expect(await failure(conn.initialize(NEVER))).toMatchObject({ code: ACP_ERROR.WRITE_FAILED, accepted: false })
    expect(conn.alive).toBe(false)
  })
})

it("切换模型后旧协议未上报档位时清除上个模型的思考深度", async () => {
  const { conn, logFile } = open("digital_employee", { model: "demo/fast" })
  await conn.initialize(NEVER)
  const sid = await conn.newSession(NEVER)
  expect(conn.initialThought?.current).toBe("medium")
  expect(conn.thought).toBeUndefined()
  await expect(conn.applyThought(sid, "high", NEVER)).rejects.toMatchObject({ code: "thought_unavailable" })
  expect(inbound(logFile).some(row => row.method === "session/set_config_option")).toBe(false)
})

it("数字员工仅应用已公布的思考深度并读取压缩后的实际用量", async () => {
  const { conn, logFile } = open("digital_employee")
  await conn.initialize(NEVER)
  const sid = await conn.newSession(NEVER)
  expect(conn.thought?.current).toBe("medium")
  await expect(conn.applyThought(sid, "invalid", NEVER)).rejects.toBeInstanceOf(AcpError)
  await conn.applyThought(sid, "high", NEVER)
  expect(conn.thought?.current).toBe("high")
  expect(inbound(logFile).filter(row => row.method === "session/set_config_option")).toMatchObject([
    { params: { sessionId: sid, configId: "effort", value: "high" } },
  ])
  await conn.requireCompact()
  await conn.prompt(sid, "/compact", NEVER)
  expect(conn.usage).toEqual({ used: 500, size: 10000 })
  const steps = vi.fn()
  await conn.prompt(sid, "演示步骤", NEVER, { onSteps: steps })
  expect(steps).toHaveBeenLastCalledWith([
    { kind: "read", status: "completed", files: ["报告.md"] },
    { kind: "edit", status: "completed", files: ["总结.md"], changes: [
      { name: "总结.md", patch: expect.stringContaining("+核对完成"), truncated: false },
    ] },
  ])
})
