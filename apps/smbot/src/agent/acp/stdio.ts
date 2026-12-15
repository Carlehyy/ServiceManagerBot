/**
 * ACP（Agent Client Protocol）v1 的 stdio JSONL 传输：一个连接对应一个 agent 子进程。
 *
 * - 构造即启动：`shell:false`、固定 args/cwd、原样私有 env（不合并 process.env），stdio 全管道。
 * - 客户端不声明任何能力：initialize 不带 fs/terminal，session/new 只传 cwd 与空 mcpServers。
 * - 入站请求一律不放行：session/request_permission 回 cancelled，其余方法回 JSON-RPC -32601。
 *   请求里的标题、描述等文案只是数据，不作为任何授权依据。
 * - 出站请求不重试；连接一旦失败即清理进程（stdin EOF → 宽限 → 终止），之后不可复用。
 * - 诊断只记录错误码、退出码和字节数：不记录 agent 的 stderr 内容、协议原文或 env。
 *
 * 同一连接同一时刻只允许一个在途操作；调用方负责超时（经 AbortSignal 传入）。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { log } from "../../logger.js"

export const ACP_PROTOCOL_VERSION = 1
/** 单帧上限（字节）：入站帧与出站请求帧共用。 */
export const ACP_MAX_FRAME_BYTES = 1024 * 1024
/** 单次 prompt 收集到的回复文本上限（UTF-16 码元）。 */
export const ACP_MAX_REPLY_CHARS = 1024 * 1024
/** stdin EOF 之后等待 agent 自行退出的时间，以及升级到强制终止前的时间。 */
export const ACP_EXIT_GRACE_MS = 2000
export const ACP_KILL_GRACE_MS = 2000

/** stdout EOF / stdin 写失败之后，等待进程 exit 事件的时间窗口（见 linkDown）。 */
export const ACP_LINK_GRACE_MS = 200

const CLIENT_INFO = { name: "smbot", version: "1" }
const JSONRPC_METHOD_NOT_FOUND = -32601
const AUTH_REQUIRED_REASON = "authentication_required"
const MAX_SESSION_ID_CHARS = 4096
const MAX_STOP_REASON_CHARS = 128

const METHOD_INITIALIZE = "initialize"
const METHOD_NEW_SESSION = "session/new"
const METHOD_PROMPT = "session/prompt"
const METHOD_CANCEL = "session/cancel"
const METHOD_UPDATE = "session/update"
const METHOD_PERMISSION = "session/request_permission"
const AGENT_MESSAGE_CHUNK = "agent_message_chunk"

export const ACP_ERROR = {
  /** agent 要求登录授权（initialize 的 authentication_required）。 */
  AUTH_REQUIRED: "acp_auth_required",
  MODEL_UNAVAILABLE: "acp_model_unavailable",
  /** 启动器无法启动（找不到命令、无权限等）。 */
  SPAWN_FAILED: "acp_spawn_failed",
  /** agent 进程已退出或不可用。 */
  TRANSPORT_OFFLINE: "acp_transport_offline",
  /** 响应流在应答到达前关闭，而进程仍在运行。 */
  RESPONSE_EOF: "acp_response_eof",
  /** 请求无法写入 agent 的 stdin。 */
  WRITE_FAILED: "acp_write_failed",
  /** 协议数据无效：非 JSON、id 不匹配、结果形状不对、协议版本不受支持。 */
  PROTOCOL_ERROR: "acp_protocol_error",
  /** agent 对请求返回了 JSON-RPC 错误（授权要求除外）。 */
  AGENT_ERROR: "acp_agent_error",
  /** 入站帧超过上限。 */
  FRAME_TOO_LARGE: "acp_frame_too_large",
  /** 回复文本超过上限。 */
  REPLY_TOO_LARGE: "acp_reply_too_large",
  /** 请求帧超过上限，未发送。 */
  REQUEST_TOO_LARGE: "acp_request_too_large",
  /** prompt 参数无效，未发送。 */
  INVALID_PROMPT: "acp_invalid_prompt",
  /** 调用方的 signal 以 TimeoutError 超时。 */
  TIMEOUT: "acp_timeout",
  /** 调用方取消了操作。 */
  ABORTED: "acp_aborted",
  /** 操作之前或进行中，连接被本地 close()。 */
  CLOSED: "acp_closed",
  /** 同一连接上已有在途操作。 */
  BUSY: "acp_busy",
} as const

const ERROR_TEXT: Record<string, string> = {
  [ACP_ERROR.AUTH_REQUIRED]: "ACP agent 要求登录授权",
  [ACP_ERROR.MODEL_UNAVAILABLE]: "ACP agent 未提供指定模型",
  [ACP_ERROR.SPAWN_FAILED]: "ACP agent 进程启动失败",
  [ACP_ERROR.TRANSPORT_OFFLINE]: "ACP agent 进程已退出或不可用",
  [ACP_ERROR.RESPONSE_EOF]: "ACP 响应流在应答到达前关闭",
  [ACP_ERROR.WRITE_FAILED]: "ACP 请求写入失败",
  [ACP_ERROR.PROTOCOL_ERROR]: "ACP 协议数据无效",
  [ACP_ERROR.AGENT_ERROR]: "ACP agent 返回错误",
  [ACP_ERROR.FRAME_TOO_LARGE]: "ACP 入站帧超过上限",
  [ACP_ERROR.REPLY_TOO_LARGE]: "ACP 回复超过上限",
  [ACP_ERROR.REQUEST_TOO_LARGE]: "ACP 请求帧超过上限",
  [ACP_ERROR.INVALID_PROMPT]: "ACP prompt 参数无效",
  [ACP_ERROR.TIMEOUT]: "ACP 操作超时",
  [ACP_ERROR.ABORTED]: "ACP 操作已取消",
  [ACP_ERROR.CLOSED]: "ACP 连接已关闭",
  [ACP_ERROR.BUSY]: "ACP 连接正忙",
}

/**
 * 传输层错误。message 只由 code 决定，不含 agent 返回的原文、env 或 stderr 内容。
 * accepted 表示该次 prompt 已经尝试写出（agent 可能已收到并开始执行），为 true 时不得自动重试。
 */
export class AcpError extends Error {
  readonly code: string
  readonly accepted: boolean

  constructor(code: string, accepted = false) {
    super(ERROR_TEXT[code] ? `${code}: ${ERROR_TEXT[code]}` : code)
    this.name = "AcpError"
    this.code = code
    this.accepted = accepted
  }
}

export interface AcpConnectionOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  /** SSH 和 WSL 的启动进程在本机，session/new 使用目标主机上的目录。 */
  sessionCwd?: string
  model?: string
}

interface Pending {
  id: number
  method: string
  validate: (result: unknown) => unknown
  signal: AbortSignal
  resolve: (value: { value: unknown; text: string }) => void
  reject: (error: AcpError) => void
  onAbort: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 调用方用 AbortSignal.timeout() 触发的取消归为超时，其余归为取消。 */
function abortCode(signal: AbortSignal): string {
  const reason: unknown = signal.reason
  return isRecord(reason) && reason.name === "TimeoutError" ? ACP_ERROR.TIMEOUT : ACP_ERROR.ABORTED
}

function validateInitialize(result: unknown): true | null {
  if (!isRecord(result)) return null
  const version = result.protocolVersion
  return version === undefined || version === ACP_PROTOCOL_VERSION ? true : null
}

function validateSession(result: unknown) {
  if (!isRecord(result)) return null
  const { sessionId, configOptions, models } = result
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > MAX_SESSION_ID_CHARS) return null
  // ACP 新版按 category 而非固定 configId 识别模型。兼容旧版 models 列表。
  const option = Array.isArray(configOptions) && configOptions.find(o => isRecord(o) && o.category === "model" && o.type === "select")
  const configId = option && typeof option.id === "string" ? option.id : ""
  const current = configId ? option.currentValue : isRecord(models) ? models.currentModelId : undefined
  const choices: unknown[] = configId && Array.isArray(option.options)
    ? option.options.flatMap((o: unknown) => isRecord(o) && Array.isArray(o.options) ? o.options : [o])
    : isRecord(models) && Array.isArray(models.availableModels) ? models.availableModels : []
  const ids = choices.filter(isRecord).map(o => configId ? o.value : o.modelId)
    .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200 && !/[\x00-\x1f\x7f]/.test(id))
  return { sessionId, configId, current, ids }
}

/** stopReason 原样交给调用方判断，这里只要求是非空短字符串。 */
function validateStopReason(result: unknown): string | null {
  if (!isRecord(result)) return null
  const { stopReason } = result
  return typeof stopReason === "string" && stopReason.length > 0 && stopReason.length <= MAX_STOP_REASON_CHARS
    ? stopReason
    : null
}

export class AcpConnection {
  private readonly sessionCwd: string
  private readonly model?: string
  private availableModels: string[] = []

  get models(): readonly string[] { return this.availableModels }
  private child: ChildProcess | null = null
  private spawned = false
  private exited = false
  private stdoutEnded = false
  /** 连接不可用后的错误码；null 表示仍可用。 */
  private down: string | null = null
  private final = false
  private nextId = 1
  private pending = new Map<number, Pending>()
  /** 在途 prompt：只收集该 session 的文本块。 */
  private active: { sessionId: string; text: string } | null = null
  private linkTimer: NodeJS.Timeout | null = null
  private killTimer: NodeJS.Timeout | null = null
  private decoder = new StringDecoder("utf8")
  private line = ""
  private stderrBytes = 0
  private closeListeners = new Set<() => void>()

  constructor(options: AcpConnectionOptions) {
    this.sessionCwd = options.sessionCwd ?? options.cwd
    this.model = options.model
    let child: ChildProcess
    try {
      child = spawn(options.command, [...options.args], {
        cwd: options.cwd,
        env: { ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      })
    } catch {
      // 参数非法等同步失败：与启动失败同等处理，由首个操作报告。
      this.fail(ACP_ERROR.SPAWN_FAILED)
      return
    }
    this.child = child
    child.stdin?.on("error", () => this.linkDown(ACP_ERROR.WRITE_FAILED))
    child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk))
    child.stdout?.on("end", () => this.onStdoutEnd())
    child.stdout?.on("error", () => this.onStdoutEnd())
    // stderr 只用于排障且可能含敏感内容：必须消费（否则 agent 会阻塞），但不保留内容。
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrBytes += chunk.length
    })
    child.stderr?.on("error", () => {
      /* 诊断流读取失败不影响协议 */
    })
    child.on("spawn", () => {
      this.spawned = true
    })
    child.on("error", (error: NodeJS.ErrnoException) => this.onChildError(error))
    child.on("exit", (code, signal) => this.onExit(code, signal))
  }

  /** 进程已启动、未退出、未发生致命错误且未 close()。 */
  get alive(): boolean {
    return this.child !== null && !this.exited && this.down === null
  }

  /** 注册连接结束回调：agent 进程已结束（或无法启动）后触发一次；若已结束则异步立即触发。返回取消函数。 */
  onClose(listener: () => void): () => void {
    if (this.ended()) {
      queueMicrotask(() => {
        try {
          listener()
        } catch {
          /* 监听器的异常不影响连接 */
        }
      })
      return () => {}
    }
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  /** ACP v1 握手：不声明 fs / terminal 能力。 */
  async initialize(signal: AbortSignal): Promise<void> {
    await this.request(
      METHOD_INITIALIZE,
      { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: CLIENT_INFO },
      signal,
      validateInitialize,
    )
  }

  /** 会话目录按运行位置解析。指定模型时只选 Agent 声明的选项，不静默回落到其他模型。 */
  async newSession(signal: AbortSignal): Promise<string> {
    const { value } = await this.request(METHOD_NEW_SESSION, { cwd: this.sessionCwd, mcpServers: [] }, signal, validateSession)
    const { sessionId, configId, current, ids } = value
    this.availableModels = ids
    if (this.model && this.model !== current) {
      if (!ids.includes(this.model)) throw new AcpError(ACP_ERROR.MODEL_UNAVAILABLE)
      const method = configId ? "session/set_config_option" : "session/set_model"
      const params = configId ? { sessionId, configId, value: this.model } : { sessionId, modelId: this.model }
      await this.request(method, params, signal, result => {
        if (!isRecord(result)) return null
        if (!configId) return true // 旧版 set_model 只返回空对象，没有模型回读字段。
        const selected = Array.isArray(result.configOptions) && result.configOptions.find(o => isRecord(o) && o.id === configId)
        return selected && selected.currentValue === this.model ? true : null
      })
    }
    return sessionId
  }

  /**
   * 发送一条文本 prompt，收集本次 prompt 期间该 session 的 agent_message_chunk 文本。
   * stopReason（end_turn / max_tokens / cancelled …）原样返回，由调用方决定如何处理。
   */
  async prompt(sessionId: string, text: string, signal: AbortSignal): Promise<{ text: string; stopReason: string }> {
    if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_CHARS || typeof text !== "string") {
      throw new AcpError(ACP_ERROR.INVALID_PROMPT)
    }
    const { value, text: collected } = await this.request(
      METHOD_PROMPT,
      { sessionId, prompt: [{ type: "text", text }] },
      signal,
      validateStopReason,
      sessionId,
    )
    return { text: collected, stopReason: value }
  }

  /** 幂等。在途操作以 acp_closed 结束；agent 进程在宽限时间内未自行退出则被终止。 */
  close(): void {
    this.fail(ACP_ERROR.CLOSED)
  }

  private request<T>(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    validate: (result: unknown) => T | null,
    collectSessionId?: string,
  ): Promise<{ value: T; text: string }> {
    return new Promise((resolve, reject) => {
      const down = this.down
      if (down !== null) return reject(new AcpError(down))
      if (signal.aborted) {
        // 已取消：不发送任何请求，直接清理进程。
        const code = abortCode(signal)
        this.fail(code)
        return reject(new AcpError(code))
      }
      if (this.pending.size > 0) return reject(new AcpError(ACP_ERROR.BUSY))
      const id = this.nextId++
      const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
      if (Buffer.byteLength(frame) > ACP_MAX_FRAME_BYTES) return reject(new AcpError(ACP_ERROR.REQUEST_TOO_LARGE))
      const entry: Pending = {
        id,
        method,
        validate,
        signal,
        resolve: (outcome) => resolve(outcome as { value: T; text: string }),
        reject,
        onAbort: () => this.onAbort(entry),
      }
      this.pending.set(id, entry)
      signal.addEventListener("abort", entry.onAbort, { once: true })
      if (collectSessionId !== undefined) this.active = { sessionId: collectSessionId, text: "" }
      // 写到这一步即视为 prompt 已尝试送达（accepted），之后的失败一律不重试。
      if (!this.writeLine(frame)) this.fail(ACP_ERROR.WRITE_FAILED)
    })
  }

  private onAbort(entry: Pending): void {
    if (this.pending.get(entry.id) !== entry) return
    // 尽力而为：先通知 agent 取消当前 turn，随后清理进程。
    if (entry.method === METHOD_PROMPT) {
      this.send({ jsonrpc: "2.0", method: METHOD_CANCEL, params: { sessionId: this.active?.sessionId } })
    }
    this.fail(abortCode(entry.signal))
  }

  /** 连接进入终态：首个原因生效，在途操作全部失败，并开始清理进程。 */
  private fail(code: string): void {
    if (this.final) {
      this.notifyClosed()
      return
    }
    this.final = true
    this.down = code
    this.clearLinkTimer()
    for (const entry of this.pending.values()) {
      entry.signal.removeEventListener("abort", entry.onAbort)
      entry.reject(new AcpError(code, entry.method === METHOD_PROMPT))
    }
    this.pending.clear()
    this.active = null
    this.line = ""
    if (code !== ACP_ERROR.ABORTED && code !== ACP_ERROR.TIMEOUT && code !== ACP_ERROR.CLOSED) {
      log("acp", `连接断开: ${code}`)
    }
    this.teardown()
    this.notifyClosed()
  }

  /** 响应流结束或读取失败：之后不会再有应答。 */
  private onStdoutEnd(): void {
    this.stdoutEnded = true
    this.linkDown(ACP_ERROR.RESPONSE_EOF)
  }

  /**
   * 链路出现断开迹象（stdout 结束、stdin 写失败、进程退出）。这些迹象的到来顺序因平台而异：
   * 进程退出时 stdout EOF 可能先于或后于 exit 事件，exit 事件也可能早于 stdout 中尚未读出的数据。
   * 因此首个迹象只把连接标记为不可用并开启一个短窗口：窗口内进程退出则归为 transport_offline，
   * 响应流结束则按首个原因定案，两者都没有时到期后按首个原因定案。
   * 在定案之前仍然读取 stdout，所以「应答后立即退出」的 agent 不会丢失最后的应答。
   */
  private linkDown(code: string): void {
    if (this.final) return
    if (this.down === null) {
      this.down = code
      this.linkTimer = setTimeout(() => {
        this.linkTimer = null
        this.fail(this.down ?? code)
      }, ACP_LINK_GRACE_MS)
      this.linkTimer.unref()
      return
    }
    if (this.exited || this.stdoutEnded) {
      this.clearLinkTimer()
      this.fail(this.exited ? ACP_ERROR.TRANSPORT_OFFLINE : (this.down ?? code))
    }
  }

  /** 清理启动器及其 agent：先关 stdin（ACP agent 收到 EOF 应自行退出），宽限后逐级终止。 */
  private teardown(): void {
    const child = this.child
    if (!child || this.exited) return
    const stdin = child.stdin
    try {
      if (stdin && !stdin.destroyed && !stdin.writableEnded) stdin.end()
    } catch {
      /* 尽力而为 */
    }
    this.killTimer = setTimeout(() => this.kill(child), ACP_EXIT_GRACE_MS)
    this.killTimer.unref()
  }

  private kill(child: ChildProcess): void {
    this.killTimer = null
    if (this.exited) return
    try {
      child.kill("SIGTERM")
    } catch {
      /* 尽力而为 */
    }
    this.killTimer = setTimeout(() => {
      this.killTimer = null
      if (this.exited) return
      try {
        child.kill("SIGKILL")
      } catch {
        /* 尽力而为 */
      }
    }, ACP_KILL_GRACE_MS)
    this.killTimer.unref()
  }

  private onChildError(error: NodeJS.ErrnoException): void {
    if (this.spawned) {
      // 进程已启动：只可能是终止失败，不影响已开始的清理。
      log("acp", `agent 进程操作失败 code=${typeof error.code === "string" ? error.code : "ERR"}`)
      return
    }
    if (this.exited) return
    this.exited = true
    log("acp", `agent 启动失败 code=${typeof error.code === "string" ? error.code : "ERR"}`)
    this.fail(ACP_ERROR.SPAWN_FAILED)
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    this.clearLinkTimer()
    this.clearKillTimer()
    // 正常 close() 引起的退出不需要记录；其余退出（崩溃、超时、取消）保留退出码与 stderr 字节数。
    if (this.down !== ACP_ERROR.CLOSED) log("acp", `agent 进程退出 code=${code ?? "-"} signal=${signal ?? "-"} stderr=${this.stderrBytes}B`)
    this.linkDown(ACP_ERROR.TRANSPORT_OFFLINE)
    // 连接此前已定案（例如正常 close()）时 linkDown 直接返回，这里必须单独通知进程已结束。
    this.notifyClosed()
  }

  private ended(): boolean {
    return this.exited || this.child === null
  }

  private notifyClosed(): void {
    if (!this.ended()) return
    const listeners = Array.from(this.closeListeners)
    this.closeListeners.clear()
    for (const listener of listeners) {
      queueMicrotask(() => {
        try {
          listener()
        } catch {
          /* 监听器的异常不影响连接 */
        }
      })
    }
  }

  private clearLinkTimer(): void {
    if (this.linkTimer) clearTimeout(this.linkTimer)
    this.linkTimer = null
  }

  private clearKillTimer(): void {
    if (this.killTimer) clearTimeout(this.killTimer)
    this.killTimer = null
  }

  /** 写出一行 JSON-RPC。同步失败返回 false；异步失败经 stdin error / 写回调进入 linkDown。 */
  private writeLine(frame: string): boolean {
    const stdin = this.child?.stdin
    if (this.down !== null || !stdin || stdin.destroyed || stdin.writableEnded) return false
    try {
      stdin.write(frame, (error) => {
        if (error) this.linkDown(ACP_ERROR.WRITE_FAILED)
      })
      return true
    } catch {
      return false
    }
  }

  private send(message: Record<string, unknown>): void {
    if (!this.writeLine(`${JSON.stringify(message)}\n`)) this.linkDown(ACP_ERROR.WRITE_FAILED)
  }

  private onData(chunk: Buffer): void {
    if (this.final) return
    this.line += this.decoder.write(chunk)
    for (let nl = this.line.indexOf("\n"); nl !== -1; nl = this.line.indexOf("\n")) {
      const frame = this.line.slice(0, nl)
      this.line = this.line.slice(nl + 1)
      this.onFrame(frame)
      if (this.final) {
        this.line = ""
        return
      }
    }
    // 没有换行的数据不得无限缓冲。
    if (Buffer.byteLength(this.line) > ACP_MAX_FRAME_BYTES) {
      this.line = ""
      this.fail(ACP_ERROR.FRAME_TOO_LARGE)
    }
  }

  private onFrame(frame: string): void {
    if (frame.endsWith("\r")) frame = frame.slice(0, -1)
    if (frame.trim() === "") return
    if (Buffer.byteLength(frame) > ACP_MAX_FRAME_BYTES) {
      this.fail(ACP_ERROR.FRAME_TOO_LARGE)
      return
    }
    let message: unknown
    try {
      message = JSON.parse(frame)
    } catch {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    if (!isRecord(message)) {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    if (typeof message.method === "string") {
      if (!("id" in message)) {
        // 通知：只有 session/update 需要处理，其余一律忽略。
        if (message.method === METHOD_UPDATE) this.onUpdate(message.params)
        return
      }
      this.answer(message.id, message.method)
      return
    }
    if (!("id" in message)) {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    this.onResponse(message.id, message)
  }

  /** agent 发来的请求一律拒绝：权限请求回 cancelled，其余方法（文件、终端、工具等）回 method not found。 */
  private answer(id: unknown, method: string): void {
    // 请求内容（标题、描述、选项）不参与判断：无论写什么都按拒绝处理。
    const requestId = typeof id === "string" || typeof id === "number" ? id : null
    const reply = { jsonrpc: "2.0", id: requestId }
    if (method === METHOD_PERMISSION) this.send({ ...reply, result: { outcome: { outcome: "cancelled" } } })
    else this.send({ ...reply, error: { code: JSONRPC_METHOD_NOT_FOUND, message: "Method not found" } })
  }

  private onResponse(id: unknown, message: Record<string, unknown>): void {
    // 只接受我们发出过的请求 id；对不上的响应说明连接已失步。
    const entry = typeof id === "number" ? this.pending.get(id) : undefined
    if (!entry) {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    if ("error" in message) {
      const error = message.error
      if (!isRecord(error)) {
        this.fail(ACP_ERROR.PROTOCOL_ERROR)
        return
      }
      const data = error.data
      if (isRecord(data) && data.reason === AUTH_REQUIRED_REASON) {
        this.fail(ACP_ERROR.AUTH_REQUIRED)
        return
      }
      this.fail(ACP_ERROR.AGENT_ERROR)
      return
    }
    if (!("result" in message)) {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    const value = entry.validate(message.result)
    if (value === null) {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    // 先取已收集的文本，再结束在途状态（detach 会清空 active）。
    const text = entry.method === METHOD_PROMPT ? (this.active?.text ?? "") : ""
    this.detach(entry)
    entry.resolve({ value, text })
  }

  /** 只收集在途 prompt 所属 session 的文本块；思考、工具调用、其他 session 的更新全部忽略。 */
  private onUpdate(params: unknown): void {
    const active = this.active
    if (!active || !isRecord(params) || params.sessionId !== active.sessionId) return
    const update = params.update
    if (!isRecord(update) || update.sessionUpdate !== AGENT_MESSAGE_CHUNK) return
    const content = update.content
    if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string") return
    if (active.text.length + content.text.length > ACP_MAX_REPLY_CHARS) {
      this.active = null
      this.fail(ACP_ERROR.REPLY_TOO_LARGE)
      return
    }
    active.text += content.text
  }

  private detach(entry: Pending): void {
    entry.signal.removeEventListener("abort", entry.onAbort)
    this.pending.delete(entry.id)
    if (entry.method === METHOD_PROMPT) this.active = null
  }
}
