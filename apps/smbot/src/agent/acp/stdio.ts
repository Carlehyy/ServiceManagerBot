/**
 * ACP（Agent Client Protocol）v1 的 JSONL 传输：一个连接对应一个 agent 进程。
 *
 * - 连接只负责 ACP 分帧、单在途请求、超时、取消与错误归类；agent 进程由 AcpTransport 承载。
 *   生产环境只有一种传输：目标机上的 Daemon 经平台接入层提供的双向流；本机子进程传输只存在于测试夹具。
 * - 客户端默认不声明任何能力：initialize 不带 fs/terminal/elicitation，session/new 只传 cwd 与空 mcpServers。
 *   只有显式调用 enableFormElicitation() 的连接（数字员工聊天）才声明表单 elicitation。
 * - 入站请求默认不放行：session/request_permission 回 cancelled，其余方法回 JSON-RPC -32601。
 *   本人原生会话可转交权限选择。elicitation/create：仅在连接显式启用、且 prompt 注册了 onElicitation、表单通过规范校验时交给调用方，
 *   由 answerElicitation 把答复写回；Codex 异步问题按请求编号排队，其他无法安全展示的表单回 cancel。
 *   请求里的标题、描述等文案只是数据，不作为任何授权依据。
 * - 出站请求不重试；连接一旦失败即清理进程（输入 EOF → 宽限 → 终止），之后不可复用。
 * - 诊断只记录错误码、退出码和字节数：不记录 agent 的 stderr 内容、协议原文或 env。
 *
 * 同一连接同一时刻只允许一个在途操作；调用方负责超时（经 AbortSignal 传入）。
 */
import { codexCommand, hasCodexAnswer, type FormNote } from "./codex-input.js"
import { employeeMode, resolveModelId, safeModelProvider } from "./presets.js"
import { sensitiveText, stepCollector, type EmployeeStep } from "./employee-steps.js"
import { createHash, randomUUID } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { log } from "../../logger.js"

export const ACP_PROTOCOL_VERSION = 1
/** 单帧上限（字节）：入站帧与出站请求帧共用。Daemon 按同一上限截断过长的行。 */
export const ACP_MAX_FRAME_BYTES = 1024 * 1024
/** 单次 prompt 收集到的回复文本上限（UTF-16 码元）。 */
export const ACP_MAX_REPLY_CHARS = 1024 * 1024
/** 输入 EOF 之后等待 agent 自行退出的时间，以及升级到强制终止前的时间。 */
export const ACP_EXIT_GRACE_MS = 2000
export const ACP_KILL_GRACE_MS = 2000

/** stdout EOF / 写失败之后，等待进程 exit 事件的时间窗口（见 linkDown）。 */
export const ACP_LINK_GRACE_MS = 200

/** elicitation ASK 的默认应答超时：到期回 cancel，并按既有终止逻辑结束本轮 prompt。 */
export const ACP_ELICITATION_TIMEOUT_MS = 5 * 60 * 1000
/** 单张表单最多容纳的问题数。 */
export const ACP_ELICITATION_MAX_FIELDS = 10
/** 单个字段最多候选数（单选与多选共用）。 */
export const ACP_ELICITATION_MAX_OPTIONS = 50
/** requestedSchema 序列化后的字节上限。 */
export const ACP_ELICITATION_MAX_SCHEMA_BYTES = 16 * 1024
/** 表单提示文案长度上限。 */
export const ACP_ELICITATION_MAX_MESSAGE_CHARS = 2000
/** 标题、描述、候选值与选项标题的长度上限。 */
export const ACP_ELICITATION_MAX_LABEL_CHARS = 200
/** accept 时 content 序列化后的字节上限。 */
export const ACP_ELICITATION_MAX_CONTENT_BYTES = 64 * 1024

const CLIENT_INFO = { name: "smbot", version: "1" }
const JSONRPC_METHOD_NOT_FOUND = -32601
const AUTH_REQUIRED_REASON = "authentication_required"
const MAX_SESSION_ID_CHARS = 4096
const MAX_STOP_REASON_CHARS = 128
const MAX_FIELD_NAME_CHARS = 100
const MAX_TOOL_CALL_ID_CHARS = 200
const MAX_SCHEMA_NUMBER = 1_000_000
/** 不可作为表单字段名的键：避免下游把 JSON 数据当作对象原型写入。 */
const RESERVED_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"])

const METHOD_INITIALIZE = "initialize"
const METHOD_NEW_SESSION = "session/new"
const METHOD_PROMPT = "session/prompt"
const METHOD_CANCEL = "session/cancel"
const METHOD_UPDATE = "session/update"
const METHOD_PERMISSION = "session/request_permission"
const METHOD_ELICITATION = "elicitation/create"
const AGENT_MESSAGE_CHUNK = "agent_message_chunk"


export const ACP_ERROR = {
  /** agent 要求登录授权（initialize 的 authentication_required）。 */
  AUTH_REQUIRED: "acp_auth_required",
  SESSION_BUSY: "acp_session_busy",
  SELECTION_MISMATCH: "acp_selection_mismatch",
  SELECTION_UNSUPPORTED: "acp_selection_unsupported",
  PROBE_UNSUPPORTED: "acp_probe_unsupported",
  MODEL_UNAVAILABLE: "acp_model_unavailable",
  /** agent 无法启动（找不到运行时、无权限等）。 */
  SPAWN_FAILED: "acp_spawn_failed",
  HOST_BUSY: "acp_host_busy",
  /** 远程主机上的 Daemon 未连接，agent 无从启动。 */
  HOST_OFFLINE: "acp_host_offline",
  /** 远程主机的连接已被撤销，需要重新配对。 */
  HOST_REVOKED: "acp_host_revoked",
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
  /** elicitation ASK 在默认时限内没有应答：已回 cancel，本轮按超时终止。 */
  ELICITATION_TIMEOUT: "acp_elicitation_timeout",
  /** 调用方取消了操作。 */
  ABORTED: "acp_aborted",
  /** 操作之前或进行中，连接被本地 close()。 */
  CLOSED: "acp_closed",
  /** 同一连接上已有在途操作。 */
  BUSY: "acp_busy",
} as const

const ERROR_TEXT: Record<string, string> = {
  [ACP_ERROR.AUTH_REQUIRED]: "ACP agent 要求登录授权",
  [ACP_ERROR.SESSION_BUSY]: "原生会话正被占用",
  [ACP_ERROR.SELECTION_MISMATCH]: "助手回读的模型或思考深度与选择不一致",
  [ACP_ERROR.SELECTION_UNSUPPORTED]: "请先升级目标电脑上的 Daemon 至 0.18.0 或更高版本",
  [ACP_ERROR.PROBE_UNSUPPORTED]: "请先升级目标电脑上的 Daemon",
  [ACP_ERROR.MODEL_UNAVAILABLE]: "ACP agent 未提供指定模型",
  [ACP_ERROR.SPAWN_FAILED]: "ACP agent 进程启动失败",
  [ACP_ERROR.HOST_BUSY]: "这台电脑正忙，请稍后重试",
  [ACP_ERROR.HOST_OFFLINE]: "远程主机未连接",
  [ACP_ERROR.HOST_REVOKED]: "远程主机的连接已撤销",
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
  [ACP_ERROR.ELICITATION_TIMEOUT]: "ACP 表单等待应答超时",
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

/**
 * 一个 agent 进程的双向字节通道。实现只搬运数据，不得解析或改写 ACP 帧。
 * 所有方法都不得抛出：同步失败由返回值表示，异步失败经 sink 报告。
 */
export interface AcpTransport {
  /** 写出一段 UTF-8 文本（含行尾）。返回 false 表示同步失败，之后连接不可用。 */
  write(data: string): boolean
  /** 关闭 agent 的输入（stdin EOF），agent 应自行退出。 */
  endInput(): void
  /** 请求 agent 退出；宽限之后调用方会升级到 kill。 */
  terminate(): void
  /** 立即强制结束 agent 及其子进程。幂等。 */
  kill(): void
  /** agent 的 stderr 累计字节数；内容一律不保留。 */
  readonly stderrBytes: number
}

/** 传输向连接报告的事件；每个事件至多表示一种迹象，定案顺序由连接决定。 */
export interface AcpTransportSink {
  modelProvider?(provider: string): void
  /** agent stdout 的一段数据，可能是半行。 */
  data(chunk: string): void
  /** stdout 结束，之后不会再有数据。 */
  end(): void
  /** agent 进程已退出。 */
  exit(code: number | null, signal: string | null): void
  /** 请求无法送达 agent。 */
  writeFailed(): void
  /** agent 无法启动。 */
  spawnFailed(code?: typeof ACP_ERROR.HOST_BUSY): void
  /** agent 输出了超过单帧上限的一行，传输已结束该进程。 */
  frameTooLarge(): void
}

export type AcpTransportFactory = (sink: AcpTransportSink) => AcpTransport

export interface AcpSessionOptions {
  preset?: string
  probe?: true
  isolatedZcodeProbe?: boolean
  /** session/new 使用的目录：按 agent 实际运行的主机解析，必须是该主机上的绝对路径。 */
  sessionCwd: string
  model?: string
  /** elicitation ASK 的应答超时（毫秒）。默认 ACP_ELICITATION_TIMEOUT_MS；仅供测试缩短。 */
  elicitationTimeoutMs?: number
}

/** 表单里的一个候选；value 是写回 content 的值，title 是展示文案。 */
export interface AcpElicitationOption {
  value: string
  title: string
  description?: string
}

/**
 * 规范校验后的表单字段。type 只保留 elicitation 允许的原始类型：
 * string（含单选 enum/oneOf）、number、integer、boolean、array（多选，元素为 string）。
 * 原始 JSON Schema 里的其余关键字（pattern 等）只透传，不在客户端执行。
 */
export interface AcpElicitationField {
  name: string
  type: "string" | "number" | "integer" | "boolean" | "array"
  title?: string
  description?: string
  required: boolean
  /** 单选的候选；多选（array）的候选。自由文本 string 没有候选。 */
  options?: AcpElicitationOption[]
  format?: "email" | "uri" | "date" | "date-time"
  minLength?: number
  maxLength?: number
  pattern?: string
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  default?: string | number | boolean | string[]
}

/** agent 发起的 elicitation（ACP elicitation/create，仅 form 模式、仅当前 prompt 所属 session）。 */
export interface AcpElicitationRequest {
  codexAsync?: true
  /** agent 的 JSON-RPC id；回答时原样传给 answerElicitation。 */
  id: number | string
  sessionId: string
  message: string
  toolCallId?: string
  /** Codex 的每道单选题可以另有一个自定义答案字段。 */
  fields: AcpElicitationField[]
}

/** answerElicitation 的答复；accept 的 content 必须是 string/number/boolean/string[]。 */
export type AcpElicitationAnswer =
  | { action: "accept"; content?: Record<string, string | number | boolean | string[]> }
  | { action: "decline" }
  | { action: "cancel" }

/** answerElicitation 的结果：ok=已写回；unknown=不存在/已回答/连接已关；invalid=答复不符合 schema。 */
export type AcpElicitationReply = "ok" | "unknown" | "invalid"

/** prompt 的可选交互回调：只投递 ASK，不等待；调用方稍后用 answerElicitation(id, answer) 发回。 */
export interface AcpPromptOptions {
  /** Current-session work only. Do not expose thought, tool or message contents. */
  onActivity?: () => void
  /** Collect the final assistant message only. Tool calls and business questions delimit earlier progress. */
  finalOnly?: boolean
  autonomous?: boolean
  ownerPermissions?: boolean
  onSteps?: (steps: EmployeeStep[]) => void
  onElicitation?: (request: AcpElicitationRequest) => void
  onDroppedAnswer?: () => void
  onFormClosed?: (note: FormNote) => void
  /** 每收到一段正文分块就回调一次，参数是到目前为止的完整正文；用于把回复边生成边展示。 */
  onText?: (text: string) => void
  /**
   * 助手请求执行需要授权的操作（读写文件、运行命令等）时回调，参数是操作标题。
   * 未转交本人处理时通知调用方，不改变拒绝结果。
   */
  onPermissionDenied?: (title: string) => void
}

// A plan review is a request to switch to execution. Decline it and retain
// only the proposed deliverable, never the tool transcript or raw input.
function proposedPlan(preset: string | undefined, params: Record<string, unknown>) {
  const { toolCall, options } = params
  if (!isRecord(toolCall) || !isRecord(toolCall.rawInput) || !Array.isArray(options) || options.length !== 2) return
  const codex = preset === "codex" && toolCall.kind === "switch_mode"
  if (!codex && !(preset === "zcode" && toolCall.name === "ExitPlanMode")) return
  const { plan } = toolCall.rawInput
  if (typeof plan !== "string" || !plan.trim() || plan.length > ACP_MAX_REPLY_CHARS) return
  if (options.some(o => isRecord(o) && o.kind === "allow_once" && o.optionId === (codex ? "implement_plan" : "approve")) &&
      options.some(o => isRecord(o) && o.kind === "reject_once" && o.optionId === (codex ? "revise_plan" : "reject"))) return plan
}

interface CompactProgress {
  id?: string
  completed?: boolean
  invalid?: boolean
}

interface ActivePrompt {
  compact?: CompactProgress
  waiting?: AcpElicitationRequest[]
  onActivity?: () => void
  toolActivity?: Map<string, { stamp: string; execute: boolean; status?: string }>
  plan?: string
  final?: { messageId?: string; received: number; explicit: boolean; completed?: Set<string> }
  autonomous?: boolean
  ownerPermissions?: boolean
  onTool?: (update: Record<string, unknown>) => void
  sessionId: string
  text: string
  onElicitation?: (request: AcpElicitationRequest) => void
  onDroppedAnswer?: () => void
  onFormClosed?: (note: FormNote) => void
  onText?: (text: string) => void
  onPermissionDenied?: (title: string) => void
}

// Do not retain raw tool output. A repeated snapshot (including a poll of a
// stalled command) must not reset the idle timer. Bound memory on long turns.
function toolProgress(active: ActivePrompt, update: Record<string, unknown>) {
  const id = update.toolCallId
  if (!active.onActivity || typeof id !== "string" || !id || id.length > 256) return
  if (update.sessionUpdate !== "tool_call" && !update.status && !update.content && !update.rawOutput) return
  const tools = active.toolActivity ??= new Map()
  let stamp: string
  try {
    stamp = createHash("sha256").update(JSON.stringify([update.status, update.content, update.rawOutput])).digest("hex")
  } catch { return } // Excessively nested JSON is not evidence of progress.
  const previous = tools.get(id)
  if (previous && ["completed","failed","cancelled","canceled"].includes(previous.status ?? "")) return
  const execute = update.kind === undefined ? previous?.execute === true : update.kind === "execute"
  const status = update.status === undefined ? previous?.status : typeof update.status === "string" ? update.status : "invalid"
  if (previous?.stamp === stamp && previous.execute === execute) return
  if (tools.size >= 512 && !tools.has(id)) tools.delete(tools.keys().next().value!)
  tools.set(id, {stamp, execute, status})
  active.onActivity()
}

interface ElicitationAsk {
  codexAsync?: true
  permission?: { wireId: string | number; cancel: string }
  id: number | string
  sessionId: string
  fields: AcpElicitationField[]
  timer: NodeJS.Timeout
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

// Codex ACP v1 exposes the session index via the negotiated AIR extension.
// Without it an archived session and a missing session are indistinguishable.
function codexIndex(value: unknown) {
  const meta = isRecord(value) ? value._meta : undefined
  const air = isRecord(meta) && isRecord(meta.jetbrains) ? meta.jetbrains.air : undefined
  return isRecord(air) && air.version === 1 ? air : undefined
}

interface CodexArchiveRecovery {
  sessionId: string
  authorize: () => void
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

function sessionModeOption(result: unknown) {
  if (!isRecord(result) || !Array.isArray(result.configOptions)) return
  const modes = result.configOptions.filter(o => isRecord(o) && o.id === "mode")
  const mode: unknown = modes[0]
  if (modes.length !== 1 || !isRecord(mode) || mode.type !== "select" || mode.category !== "mode" || !Array.isArray(mode.options)) return
  const options: unknown[] = mode.options.flatMap((o: unknown) => isRecord(o) && Array.isArray(o.options) ? o.options : [o])
  return { mode, options }
}

// OpenMA does not categorize this selector. Codex uses the same id and
// reports a category. Distinguish an unsupported option from a broken one.
function collaboration(result: unknown) {
  if (!isRecord(result) || !Array.isArray(result.configOptions)) return
  const items = result.configOptions.filter(o => isRecord(o) && o.id === "collaboration_mode")
  if (!items.length) return
  const item = items[0]
  if (items.length !== 1 || !isRecord(item) || item.type !== "select" || !Array.isArray(item.options) ||
      (item.currentValue !== "default" && item.currentValue !== "plan")) return null
  const values = item.options.filter(isRecord).map(o => o.value)
  if (values.filter(v => v === item.currentValue).length !== 1) return null
  return { current: item.currentValue, values }
}

function offersMode(result: unknown, value: string, current = true) {
  const parsed = sessionModeOption(result)
  return !!parsed && (!current || parsed.mode.currentValue === value) &&
    parsed.options.filter(o => isRecord(o) && o.value === value).length === 1
}

// Some bridges send an effort/speed delta without a session catalog.
// A snapshot containing a model or permission selector is never a delta.
function preferenceDelta(result: Record<string, unknown>) {
  return Array.isArray(result.configOptions) && result.configOptions.length > 0 &&
    result.configOptions.every(o => isRecord(o) &&
      typeof o.id === "string" && ["effort", "thought", "reasoning_effort", "fast-mode"].includes(o.id) &&
      (o.category === undefined || o.category === "thought_level" || o.category === "speed"))
}

function codexFullAccessOption(result: unknown) {
  const parsed = sessionModeOption(result)
  return parsed?.options.some(o => isRecord(o) && o.value === "agent-full-access") ? parsed.mode : undefined
}

// Harness' built-in ACP uses JSON tuples on the wire. Keep the same stable
// provider::model identity used by saved web choices and the desktop plugin.
function harnessModel(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return
  try {
    const pair = JSON.parse(value)
    if (Array.isArray(pair) && pair.length === 2 && JSON.stringify(pair) === value &&
        pair.every(v => typeof v === "string" && v.length && !v.includes("::")) &&
        !pair[0].endsWith(":") && !pair[1].startsWith(":")) return pair.join("::")
  } catch { /* Unknown model encodings are not selectable. */ }
}

export function thoughtOption(result: unknown, harness = false) {
  if (!isRecord(result) || !Array.isArray(result.configOptions)) return
  const item = result.configOptions.find(o => isRecord(o) && o.type === "select" && o.category === "thought_level")
  const valid = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(v)
  const normalize = (v: unknown) => harness && v === "" ? "default" : v
  const current = normalize(item?.currentValue)
  if (!item || !valid(item.id) || /^(mode|permission|approval_policy|model)$/i.test(item.id) || !valid(current) || !Array.isArray(item.options)) return
  const options: unknown[] = item.options.flatMap((o: unknown) => isRecord(o) && Array.isArray(o.options) ? o.options : [o])
  const values = [...new Set(options.filter(isRecord).map(o => normalize(o.value)).filter(valid))].slice(0,32)
  if (values.includes(current)) return { id: String(item.id), current, values }
}

// Keep wire IDs for writes. Only the two known ID formats carry a provider;
// in particular, "vendor/model" can just be a model slug in a Codex catalog.
function modelChoices(entries: unknown[], configId: string, preset: string | undefined, harness: boolean) {
  const directory = preset === "codex" || preset === "zcode" || preset === "deepseek"
  const delimiter = preset === "deepseek" ? "::" : preset === "zcode" ? "\\" : undefined
  const sources = new Map<string, unknown>()
  const providers = new Map<string, string>()
  const ambiguous = new Set<string>()
  function add(item: unknown, group?: unknown) {
    if (!isRecord(item)) return
    const value = configId ? item.value : item.modelId
    const id = harness ? harnessModel(value) : value
    if (typeof id !== "string" || !id || id.length > 200 || /[\x00-\x1f\x7f]/.test(id)) return
    const split = delimiter ? id.indexOf(delimiter) : -1
    const encoded = split > 0 ? id.slice(0, split) : undefined
    const source = item.providerId ?? item.provider ?? group ?? encoded
    // A provider label can't disambiguate identical selection values on the wire.
    if (sources.has(id)) {
      if (directory && (!source || sources.get(id) !== source)) {
        ambiguous.add(id)
        providers.delete(id)
      }
      return
    }
    sources.set(id, source)
    const label = encoded ?? source
    if (directory && safeModelProvider(label))
      providers.set(id, label)
  }
  for (const item of entries) {
    if (configId && isRecord(item) && Array.isArray(item.options)) {
      for (const choice of item.options) add(choice, item.providerId ?? item.provider ?? item.group)
    } else add(item)
  }
  const ids = [...sources.keys()].filter(id => !ambiguous.has(id))
  return { ids, providers: providers.size ? Object.fromEntries(providers) : undefined, ambiguous }
}

function validateSession(result: unknown, guarded: boolean, harness: boolean, preset: string | undefined) {
  if (!isRecord(result)) return null
  const { sessionId, configOptions, models } = result
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > MAX_SESSION_ID_CHARS) return null
  // ACP 新版按 category 而非固定 configId 识别模型。兼容旧版 models 列表。
  const options = Array.isArray(configOptions) ? configOptions.filter(isRecord) : []
  const modelOptions = options.filter(o => o.category === "model" && o.type === "select")
  const option = modelOptions[0]
  const configId = typeof option?.id === "string" ? option.id : ""
  if (guarded) {
    // Do not let a malformed selector redirect model or effort writes to another setting.
    const levels = options.filter(o => o.category === "thought_level" && o.type === "select")
    if (modelOptions.length > 1 || levels.length > 1) return null
    for (const item of [...modelOptions, ...levels]) {
      const id = item.id
      if (typeof id !== "string" || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(id) ||
          /^(mode|permission|approval_policy)$/i.test(id) || options.filter(o => o.id === id).length !== 1)
        return null
    }
  }
  const normalize = (value: unknown) => harness ? harnessModel(value) : value
  const current = configId ? normalize(option?.currentValue) : isRecord(models) ? models.currentModelId : undefined
  const entries: unknown[] | undefined = configId && Array.isArray(option?.options)
    ? option.options
    : isRecord(models) && Array.isArray(models.availableModels) ? models.availableModels : undefined
  const catalog = modelChoices(entries ?? [], configId, preset, harness)
  if (harness && (typeof current !== "string" || !catalog.ids.includes(current))) return null
  return { sessionId, configId, current, hasCatalog: !!entries, ...catalog }
}

/** stopReason 原样交给调用方判断，这里只要求是非空短字符串。 */
function validateStopReason(result: unknown): string | null {
  if (!isRecord(result)) return null
  const { stopReason } = result
  return typeof stopReason === "string" && stopReason.length > 0 && stopReason.length <= MAX_STOP_REASON_CHARS
    ? stopReason
    : null
}

/** 可选文本：null 与缺省等价；类型不对或超长返回 null（调用方据此判定 schema 无效）。 */
function optionalText(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || value.length > max) return null
  return value
}

/** 可选非负整数（长度与数量类边界用）。 */
function optionalCount(value: unknown, max = MAX_SCHEMA_NUMBER): number | undefined | null {
  if (value === undefined || value === null) return undefined
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null
}

/** 可选安全整数（integer 字段的 minimum / maximum）：与答复的取值口径一致，允许负数。 */
function optionalInteger(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null
}

/** 可选有限数字（number 字段的边界）。 */
function optionalFinite(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/** enum：无标题的单选候选，值本身作为标题。 */
function parseStringEnumOptions(raw: unknown): AcpElicitationOption[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ACP_ELICITATION_MAX_OPTIONS) return null
  const options: AcpElicitationOption[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.length > ACP_ELICITATION_MAX_LABEL_CHARS || seen.has(item)) return null
    seen.add(item)
    options.push({ value: item, title: item })
  }
  return options
}

/** oneOf / anyOf：带标题的候选。 */
function parseTitledOptions(raw: unknown, limit = ACP_ELICITATION_MAX_LABEL_CHARS): AcpElicitationOption[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ACP_ELICITATION_MAX_OPTIONS) return null
  const options: AcpElicitationOption[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) return null
    const { const: value, title } = item
    if (typeof value !== "string" || value.length > limit || seen.has(value)) return null
    if (typeof title !== "string" || title.length === 0 || title.length > limit) return null
    const description = optionalText(item.description, ACP_ELICITATION_MAX_LABEL_CHARS)
    if (description === null) return null
    seen.add(value)
    options.push(description === undefined ? { value, title } : { value, title, description })
  }
  return options
}

/**
 * 校验单个字段的 JSON Schema 子集。只支持 ACP elicitation 明确允许的原始类型：
 * string（自由文本 / enum / oneOf 单选）、number、integer、boolean、array（string 多选）。
 * 其他 type（object、_custom 等）一律判为无效表单，避免把无法渲染的结构交给上层。
 */
function parseElicitationField(name: string, raw: unknown, required: boolean, titleLimit: number, optionLimit?: number): AcpElicitationField | null {
  if (!name || name.length > MAX_FIELD_NAME_CHARS || /[\x00-\x1f\x7f]/.test(name) || RESERVED_FIELD_NAMES.has(name)) return null
  if (!isRecord(raw)) return null
  const type = raw.type
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean" && type !== "array") return null
  const title = optionalText(raw.title, titleLimit)
  if (title === null) return null
  const description = optionalText(raw.description, ACP_ELICITATION_MAX_LABEL_CHARS)
  if (description === null) return null
  const field: AcpElicitationField = { name, type, required }
  if (title !== undefined) field.title = title
  if (description !== undefined) field.description = description

  if (type === "string") {
    const format = raw.format
    if (format !== undefined && format !== null) {
      if (format !== "email" && format !== "uri" && format !== "date" && format !== "date-time") return null
      field.format = format
    }
    const minLength = optionalCount(raw.minLength)
    if (minLength === null) return null
    const maxLength = optionalCount(raw.maxLength)
    if (maxLength === null) return null
    if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) return null
    if (minLength !== undefined) field.minLength = minLength
    if (maxLength !== undefined) field.maxLength = maxLength
    // pattern 只作为展示/前端提示透传，不在客户端执行：agent 提供的正则不可信，避免 ReDoS。
    const pattern = optionalText(raw.pattern, ACP_ELICITATION_MAX_LABEL_CHARS)
    if (pattern === null) return null
    if (pattern !== undefined) field.pattern = pattern
    const hasEnum = raw.enum !== undefined && raw.enum !== null
    const hasOneOf = raw.oneOf !== undefined && raw.oneOf !== null
    if (hasEnum && hasOneOf) return null
    const options = hasEnum ? parseStringEnumOptions(raw.enum) : hasOneOf ? parseTitledOptions(raw.oneOf, optionLimit) : undefined
    if (options === null) return null
    if (options !== undefined) field.options = options
    if (raw.default !== undefined && raw.default !== null) {
      const value = raw.default
      if (typeof value !== "string" || value.length > ACP_ELICITATION_MAX_MESSAGE_CHARS) return null
      if (minLength !== undefined && value.length < minLength) return null
      if (maxLength !== undefined && value.length > maxLength) return null
      if (options && !options.some(option => option.value === value)) return null
      field.default = value
    }
    return field
  }

  if (type === "number" || type === "integer") {
    const minimum = type === "integer" ? optionalInteger(raw.minimum) : optionalFinite(raw.minimum)
    if (minimum === null) return null
    const maximum = type === "integer" ? optionalInteger(raw.maximum) : optionalFinite(raw.maximum)
    if (maximum === null) return null
    if (minimum !== undefined && maximum !== undefined && minimum > maximum) return null
    if (minimum !== undefined) field.minimum = minimum
    if (maximum !== undefined) field.maximum = maximum
    if (raw.default !== undefined && raw.default !== null) {
      const value = raw.default
      if (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== "number" || !Number.isFinite(value)) return null
      if (typeof value !== "number") return null
      if (minimum !== undefined && value < minimum) return null
      if (maximum !== undefined && value > maximum) return null
      field.default = value
    }
    return field
  }

  if (type === "boolean") {
    if (raw.default !== undefined && raw.default !== null) {
      if (typeof raw.default !== "boolean") return null
      field.default = raw.default
    }
    return field
  }

  // array：多选，items 必须是 string 的 enum 或带标题的 anyOf。
  const items = raw.items
  if (!isRecord(items)) return null
  const options = items.type === "string" ? parseStringEnumOptions(items.enum) : parseTitledOptions(items.anyOf)
  if (!options) return null
  field.options = options
  const minItems = optionalCount(raw.minItems, ACP_ELICITATION_MAX_OPTIONS)
  if (minItems === null) return null
  const maxItems = optionalCount(raw.maxItems, ACP_ELICITATION_MAX_OPTIONS)
  if (maxItems === null) return null
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) return null
  if (minItems !== undefined) field.minItems = minItems
  if (maxItems !== undefined) field.maxItems = maxItems
  if (raw.default !== undefined && raw.default !== null) {
    const value = raw.default
    if (!Array.isArray(value) || value.length > ACP_ELICITATION_MAX_OPTIONS) return null
    const seen = new Set<string>()
    for (const item of value) {
      if (typeof item !== "string" || seen.has(item) || !options.some(option => option.value === item)) return null
      seen.add(item)
    }
    if (minItems !== undefined && value.length < minItems) return null
    if (maxItems !== undefined && value.length > maxItems) return null
    field.default = value as string[]
  }
  return field
}

/** 校验整张表单：object、properties 数量不超限、required 只能引用已有字段。 */
function parseElicitationSchema(raw: unknown, titleLimit = ACP_ELICITATION_MAX_LABEL_CHARS, asyncQuestions = false): AcpElicitationField[] | null {
  if (!isRecord(raw)) return null
  if (raw.type !== undefined && raw.type !== null && raw.type !== "object") return null
  const properties = raw.properties === undefined || raw.properties === null ? {} : raw.properties
  if (!isRecord(properties)) return null
  const entries = Object.entries(properties)
  if (entries.length > ACP_ELICITATION_MAX_FIELDS * (asyncQuestions ? 2 : 1)) return null
  let questions = 0
  for (const [name, value] of entries) {
    const meta = isRecord(value) && isRecord(value._meta) && isRecord(value._meta.codex) ? value._meta.codex : undefined
    const parent = name.slice(0, -5)
    const main = properties[parent]
    const companion = asyncQuestions && /^question_[0-9]+_note$/.test(name) && meta?.role === "user_note" &&
      meta.questionId === parent && isRecord(value) && value.type === "string" && isRecord(main) && Array.isArray(main.oneOf)
    if (!companion && ++questions > ACP_ELICITATION_MAX_FIELDS) return null
  }
  const required: string[] = []
  if (raw.required !== undefined && raw.required !== null) {
    if (!Array.isArray(raw.required) || raw.required.length > entries.length) return null
    for (const name of raw.required) {
      if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(properties, name)) return null
      required.push(name)
    }
  }
  const requiredNames = new Set(required)
  const fields: AcpElicitationField[] = []
  for (const [name, value] of entries) {
    const nativeChoice = asyncQuestions && /^question_[0-9]+$/.test(name)
    const field = parseElicitationField(name, value, requiredNames.has(name), titleLimit, nativeChoice ? 512 : undefined)
    if (!field) return null
    fields.push(field)
  }
  return fields
}

function numberInRange(value: number, field: AcpElicitationField): boolean {
  if (field.minimum !== undefined && value < field.minimum) return false
  if (field.maximum !== undefined && value > field.maximum) return false
  return true
}

function valueMatchesField(field: AcpElicitationField, value: unknown): boolean {
  if (field.type === "string") {
    if (typeof value !== "string") return false
    if (field.options && !field.options.some(option => option.value === value)) return false
    if (field.minLength !== undefined && value.length < field.minLength) return false
    if (field.maxLength !== undefined && value.length > field.maxLength) return false
    return true
  }
  if (field.type === "number") {
    return typeof value === "number" && Number.isFinite(value) && numberInRange(value, field)
  }
  if (field.type === "integer") {
    return typeof value === "number" && Number.isSafeInteger(value) && numberInRange(value, field)
  }
  if (field.type === "boolean") return typeof value === "boolean"
  if (!Array.isArray(value) || value.length > ACP_ELICITATION_MAX_OPTIONS) return false
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== "string" || seen.has(item)) return false
    if (field.options && !field.options.some(option => option.value === item)) return false
    seen.add(item)
  }
  if (field.minItems !== undefined && value.length < field.minItems) return false
  if (field.maxItems !== undefined && value.length > field.maxItems) return false
  return true
}

/**
 * 把调用方的答复转成 ACP 的 result。accept 时 content 必须与表单严格对应：
 * 未知字段、缺失必填、类型/范围/候选不符都判为无效；decline / cancel 不带 content。
 */
function validateElicitationAnswer(fields: AcpElicitationField[], answer: unknown): Record<string, unknown> | null {
  if (!isRecord(answer)) return null
  if (answer.action === "decline" || answer.action === "cancel") return { action: answer.action }
  if (answer.action !== "accept") return null
  const content = answer.content === undefined || answer.content === null ? {} : answer.content
  if (!isRecord(content)) return null
  const byName = new Map(fields.map(field => [field.name, field]))
  for (const key of Object.keys(content)) {
    if (!byName.has(key)) return null
  }
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(content, field.name)) {
      if (field.required) return null
      continue
    }
    if (!valueMatchesField(field, content[field.name])) return null
  }
  let bytes = 0
  try {
    bytes = Buffer.byteLength(JSON.stringify(content), "utf8")
  } catch {
    return null
  }
  return bytes <= ACP_ELICITATION_MAX_CONTENT_BYTES ? { action: "accept", content } : null
}

// Length-independent rolling commitment. The empty string denotes zero users.
export function appendUserDigest(prefix: string, digest: string) {
  return createHash("sha256").update(prefix + ":" + digest).digest("hex")
}

export class AcpConnection {
  private readonly sessionCwd: string
  private readonly model?: string
  private readonly preset?: string
  private expectedModel?: string
  private expectedThought?: string
  private reportedModel?: string
  private readonly isolatedZcodeProbe: boolean
  private nativeHarness = false
  private get guarded() { return this.preset === "zcode" || this.preset === "deepseek" }

  private codexWorkspace = false

  // A loaded thread may be more restrictive than the local configuration.
  // Never authorize the local tool from the existence of the process alone.
  get codexWorkspaceActive(): boolean {
    return this.codexWorkspace && !!this.active && this.active.sessionId === this.commandSession
  }

  private readSelection(result: unknown, initial?: ReturnType<typeof validateSession>) {
    if (this.preset === "codex") {
      const selection = sessionModeOption(result)
      const value = selection?.mode.currentValue
      this.codexWorkspace = (value === "workspace-write" || value === "agent" || value === "agent-full-access") &&
        selection?.options.filter(o => isRecord(o) && o.value === value).length === 1
    }
    this.thought = thoughtOption(result, this.nativeHarness)
    const session = initial ?? validateSession({ ...result as object, sessionId: this.commandSession },
      this.guarded || this.preset === "codex", this.nativeHarness, this.preset)
    // Model and effort writes can refresh the available collaboration modes.
    // Keep an advertised selector mandatory even if a later response omits it.
    if (!this.confirmedMode) {
      const next = collaboration(result)
      if (next !== undefined) this.collaborationOption = next
    }
    // Effort-only updates omit the catalog. An explicit empty list revokes all choices.
    if (session && (initial || session.hasCatalog)) {
      this.availableModels = session.ids
      this.providers = session.providers
      this.ambiguousModels = session.ambiguous
    }
    if (!this.guarded && this.preset !== "codex") return
    this.reportedModel = typeof session?.current === "string" && session.ids.includes(session.current) ? session.current : undefined
    if (!session) this.thought = undefined
  }

  private checkModel(strict: boolean) {
    if (this.expectedModel && (this.ambiguousModels.has(this.expectedModel) ||
        (this.preset === "codex" && !this.availableModels.includes(this.expectedModel))))
      throw new AcpError(ACP_ERROR.MODEL_UNAVAILABLE)
    if (!strict) return
    if (this.expectedModel && (!this.reportedModel || resolveModelId(this.preset, this.availableModels, this.expectedModel) !== this.reportedModel))
      throw new AcpError(ACP_ERROR.SELECTION_MISMATCH)
  }

  checkSelection(strict = this.guarded) {
    this.checkModel(strict)
    if (strict && this.expectedThought && this.thought?.current !== this.expectedThought)
      throw new AcpError("thought_unavailable")
  }

  private readonly elicitationTimeoutMs: number
  private startupModel?: string
  // Capture before applying a conversation override, including on reused connections.
  get initialModel(): string | undefined { return this.startupModel }
  get sessionSelection() {
    if (!this.reportedModel || this.ambiguousModels.has(this.reportedModel)) return
    return { model: this.reportedModel, thought: this.thought?.current }
  }
  private availableModels: string[] = []
  private providers?: Readonly<Record<string, string>>
  private ambiguousModels = new Set<string>()
  private configuredProvider?: string
  get modelProviders() {
    const provider = this.configuredProvider
    if (this.providers || !provider) return this.providers
    return Object.fromEntries(this.availableModels.map(id => [id, provider]))
  }
  private fullAccessOption = false
  private employeeOption?: string
  private canPlan = false
  private collaborationOption?: ReturnType<typeof collaboration>
  private employeePlan = false
  private confirmedMode?: string
  private zcodeModeRefresh?: (confirmed: boolean) => void
  private commandSession?: string
  private loadingSession?: string
  private replayUser?: ReturnType<typeof createHash>
  private replayEnded = false
  private replayPrefix = ""
  private replayMessage?: string
  get replayedHistory() {
    const last = this.replayedPromptDigest
    return last ? appendUserDigest(this.replayPrefix, last) : this.replayPrefix
  }
  get replayedPromptDigest() { return this.replayUser?.copy().digest("hex") }
  private earlySkills?: { sessionId: string; names: string[]; compact: boolean }
  initialThought?: ReturnType<typeof thoughtOption>
  thought?: ReturnType<typeof thoughtOption>
  compact = false
  usage?: { used: number; size: number }

  async applyThought(sessionId: string, value: string, signal: AbortSignal, force = false) {
    const option = this.thought
    if (this.commandSession !== sessionId || !option?.values.includes(value)) throw new AcpError("thought_unavailable")
    if (this.guarded && !this.reportedModel) throw new AcpError(ACP_ERROR.SELECTION_MISMATCH)
    this.expectedThought = value
    if (force || option.current !== value) {
      await this.request("session/set_config_option", { sessionId, configId: option.id, value: this.nativeHarness && value === "default" ? "" : value }, signal, result => {
        this.readSelection(result)
        return this.thought?.id === option.id && this.thought.current === value ? true : null
      })
    }
    this.checkSelection()
  }

  async verifySelection(sessionId: string, signal: AbortSignal) {
    if (!this.guarded || !this.reportedModel || !this.thought) return false
    await this.applyThought(sessionId, this.thought.current, signal, true)
    return true
  }

  async requireCompact() {
    await this.waitForSkills(500)
    if (!this.compact) throw new AcpError("compact_unavailable")
  }
  private notifySkills?: () => void
  async waitForSkills(ms: number): Promise<void> {
    if (this.reportedSkills) return
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.notifySkills = undefined; resolve() }
      const timer = setTimeout(done, ms)
      this.notifySkills = done
    })
  }
  private reportedSkills?: string[]
  get skillNames(): readonly string[] | undefined { return this.reportedSkills }

  get models(): readonly string[] { return this.availableModels }
  private transport: AcpTransport | null = null
  private exited = false
  private stdoutEnded = false
  /** 连接不可用后的错误码；null 表示仍可用。 */
  private down: string | null = null
  private final = false
  private nextId = 1
  private pending = new Map<number, Pending>()
  /** 在途 prompt：只收集该 session 的文本块，并承载本轮 elicitation 回调。 */
  private active: ActivePrompt | null = null
  private steeringSupported = false
  private steering?: { id: number; finish: (accepted?: boolean) => void }
  get canGuide() {
    return this.steeringSupported && !!this.active && !this.final && !this.ask && !this.steering
  }
  // The ZCode ACP extension is the only permitted concurrent request. Its
  // response never consumes the main prompt's output or detaches that prompt.
  guide(sessionId: string, text: string): Promise<boolean | undefined> {
    if (!this.canGuide || sessionId !== this.active?.sessionId || !text.trim() || text.length > 13000)
      return Promise.resolve(false)
    return new Promise((resolve) => {
      const id = this.nextId++
      const timer = setTimeout(() => resolve(undefined), 5500).unref()
      this.steering = {
        id,
        finish: (accepted) => {
          clearTimeout(timer)
          this.steering = undefined
          resolve(accepted)
        },
      }
      this.send({
        jsonrpc: "2.0",
        id,
        method: "_session/steering",
        params: {
          sessionId,
          prompt: [{ type: "text", text }],
          _meta: { steering: { priority: "now", idleBehavior: "promptRequired" } },
        },
      })
    })
  }
  /** 本条连接是否显式启用了表单 elicitation；默认关闭，避免共享连接被动接收表单。 */
  private formElicitation = false
  /** 仅当前显示的表单可提交。排队项随 prompt 一起释放。 */
  private ask: ElicitationAsk | null = null
  private linkTimer: NodeJS.Timeout | null = null
  private killTimer: NodeJS.Timeout | null = null
  private decoder = new StringDecoder("utf8")
  private line = ""
  private closeListeners = new Set<() => void>()

  constructor(open: AcpTransportFactory, options: AcpSessionOptions) {
    this.sessionCwd = options.sessionCwd
    this.model = options.model
    this.preset = options.preset
    this.isolatedZcodeProbe = options.preset === "zcode" && !!options.probe && !!options.isolatedZcodeProbe
    const timeout = options.elicitationTimeoutMs
    this.elicitationTimeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? Math.min(timeout, ACP_ELICITATION_TIMEOUT_MS)
      : ACP_ELICITATION_TIMEOUT_MS
    try {
      this.transport = open({
        modelProvider: provider => {
          if (this.preset === "codex" && options.probe && safeModelProvider(provider)) this.configuredProvider = provider
        },
        data: chunk => this.onData(chunk),
        end: () => this.onStdoutEnd(),
        exit: (code, signal) => this.onExit(code, signal),
        writeFailed: () => this.linkDown(ACP_ERROR.WRITE_FAILED),
        spawnFailed: code => this.onSpawnFailed(code),
        frameTooLarge: () => this.fail(ACP_ERROR.FRAME_TOO_LARGE),
      })
    } catch {
      // 传输无法建立：与启动失败同等处理，由首个操作报告。
      this.fail(ACP_ERROR.SPAWN_FAILED)
    }
  }

  /** 进程已启动、未退出、未发生致命错误且未 close()。 */
  get alive(): boolean {
    return this.transport !== null && !this.exited && this.down === null
  }

  /** Only a matching, unfinished execute call can justify a local process check. */
  get executingCommand(): boolean {
    if (!this.alive || !this.active?.toolActivity) return false
    for (const call of this.active.toolActivity.values()) {
      if (call.execute && call.status === "in_progress") return true
    }
    return false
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

  /**
   * 为本条连接启用表单 elicitation。必须在 initialize() 之前调用；未启用时 initialize 的
   * clientCapabilities 保持 {}，且入站的 elicitation/create 一律回 cancel。
   */
  enableFormElicitation(): void {
    this.formElicitation = true
  }

  supportsLoad = false
  private archiveRecovery?: CodexArchiveRecovery

  /** Only a verified Codex owner resume opts into the session index. Never advertise fs or terminal. */
  async initialize(signal: AbortSignal, recovery?: CodexArchiveRecovery): Promise<void> {
    this.archiveRecovery = undefined
    const index = this.preset === "codex" && recovery
    await this.request(
      METHOD_INITIALIZE,
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          ...(this.formElicitation && this.preset === "codex" ? { session: { notices: {} } } : {}),
          ...(this.formElicitation ? { elicitation: { form: {} } } : {}),
          ...(index ? { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionIndex"] } } } } : {}),
        },
        clientInfo: CLIENT_INFO,
      },
      signal,
      result => {
        const caps = isRecord(result) && isRecord(result.agentCapabilities) ? result.agentCapabilities : undefined
        const steering = isRecord(result) && isRecord(result._meta) ? result._meta.steering : undefined
        this.steeringSupported =
          this.preset === "zcode" &&
          isRecord(steering) &&
          steering.supported === true &&
          Array.isArray(steering.timings) &&
          steering.timings.includes("now")
        this.nativeHarness = this.preset === "deepseek" && isRecord(result) && isRecord(result.agentInfo) &&
          result.agentInfo.name === "deepseek-harness-acp" && caps?.loadSession !== true &&
          isRecord(caps?.sessionCapabilities) && isRecord(caps.sessionCapabilities.resume)
        this.supportsLoad = this.nativeHarness || caps?.loadSession === true
        const supported = codexIndex(result)?.capabilities
        if (index && this.supportsLoad && Array.isArray(supported) &&
            ["sessionIndex", "sessionBatchGet", "sessionArchive"].every(key => supported.includes(key)))
          this.archiveRecovery = index
        return validateInitialize(result)
      },
    )
  }

  /** 会话目录按运行位置解析。指定模型时只选 Agent 声明的选项，不静默回落到其他模型。 */
  async newSession(signal: AbortSignal, ephemeral = false, bind?: (id: string) => void): Promise<string> {
    // The first ZCode menu can omit installed providers. Only materialize
    // a catalog session when the Daemon guarantees a disposable data tree.
    if (this.isolatedZcodeProbe && this.supportsLoad && !bind)
      return this.loadSession(await this.newPlaceholder(signal), signal)
    return this.openSession(signal, undefined, ephemeral, bind)
  }

  // ZCode session/new only projects local defaults. Apply overrides on the
  // subsequent session/load, when the actual provider registry is available.
  async newPlaceholder(signal: AbortSignal) {
    return this.openSession(signal, undefined, false, undefined, true)
  }

  async loadSession(id: string, signal: AbortSignal): Promise<string> {
    if (!this.supportsLoad || !id) throw new AcpError("session_restore_failed")
    try {
      return await this.openSession(signal, id, false)
    } catch (err) {
      const recovery = this.archiveRecovery
      if (!recovery || id !== recovery.sessionId || !(err instanceof AcpError) ||
          err.accepted || err.code !== "codex_session_archived") throw err
      // Consume this permission before changing anything. Never retry a
      // mutation after a lost acknowledgement or a second archive.
      this.archiveRecovery = undefined
      const check = (archived: boolean) => this.request("_session/batch_get", { sessionIds: [id] }, signal, result => {
        const rows = isRecord(result) ? result.sessions : undefined
        const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined
        return isRecord(row) && row.sessionId === id && row.cwd === this.sessionCwd &&
          codexIndex(row)?.archived === archived ? true : null
      })
      await check(true)
      recovery.authorize()
      await this.request("_session/unarchive", { sessionId: id }, signal, result => isRecord(result) ? true : null)
      await check(false)
      recovery.authorize()
    }
    return this.openSession(signal, id, false)
  }

  private async openSession(signal: AbortSignal, resume: string | undefined, ephemeral: boolean, bind?: (id: string) => void, placeholder = false): Promise<string> {
    this.expectedModel = undefined
    this.expectedThought = undefined
    this.fullAccessOption = false
    this.employeeOption = this.confirmedMode = undefined
    this.employeePlan = this.canPlan = false
    this.collaborationOption = undefined
    this.codexWorkspace = false
    this.compact = false
    this.usage = undefined
    this.commandSession = undefined
    this.loadingSession = resume
    this.replayUser = undefined
    this.replayPrefix = ""
    this.replayMessage = undefined
    this.replayEnded = false
    this.earlySkills = undefined
    this.reportedSkills = undefined
    const { value } = await this.request(resume ? (this.nativeHarness ? "session/resume" : "session/load") : METHOD_NEW_SESSION, {
      cwd: this.sessionCwd, mcpServers: [], ...(resume ? { sessionId: resume } : {}),
      ...(ephemeral ? { _meta: { codex: { ephemeral: true } } } : {}),
    }, signal, result => {
      if (resume && (!isRecord(result) || (result.sessionId !== undefined && result.sessionId !== resume))) return null
      const session = validateSession(resume ? { ...result as object, sessionId: resume } : result, this.guarded, this.nativeHarness, this.preset)
      // 同一个输入块内可能紧跟命令通知，在处理下一帧之前绑定会话。
      this.loadingSession = undefined
      this.commandSession = session?.sessionId
      this.fullAccessOption = codexFullAccessOption(result) !== undefined
      const mode = employeeMode(this.preset)
      if (mode && offersMode(result, mode, false)) this.employeeOption = mode
      this.canPlan = this.preset === "zcode" && offersMode(result, "plan", false)
      this.readSelection(result, session)
      if (this.earlySkills && this.earlySkills.sessionId === session?.sessionId) {
        this.reportedSkills = this.earlySkills.names
        this.compact = this.earlySkills.compact
      }
      this.earlySkills = undefined
      return session
    })
    const { sessionId, configId, current } = value
    const ids = this.availableModels
    bind?.(sessionId)
    this.initialThought = this.thought
    this.startupModel = typeof current === "string" && ids.includes(current) ? current : undefined
    if (placeholder) return sessionId
    this.expectedModel = this.model || this.startupModel
    if (this.model && this.ambiguousModels.has(this.model)) throw new AcpError(ACP_ERROR.MODEL_UNAVAILABLE)
    if (this.model && this.model !== current) {
      const target = resolveModelId(this.preset, ids, this.model)
      if (!target) throw new AcpError(ACP_ERROR.MODEL_UNAVAILABLE)
      const method = configId ? "session/set_config_option" : "session/set_model"
      const params = configId ? { sessionId, configId, value: this.nativeHarness ? JSON.stringify(target.split("::")) : target } : { sessionId, modelId: target }
      await this.request(method, params, signal, result => {
        if (!isRecord(result)) return null
        // A legacy set_model can return {}. Never reuse the previous model's levels.
        this.readSelection(result)
        if (this.guarded || !configId) return true
        const selected = Array.isArray(result.configOptions) && result.configOptions.find(o => isRecord(o) && o.id === configId)
        return selected && selected.currentValue === target ? true : null
      })
    }
    this.checkSelection()
    return sessionId
  }

  // Codex persists a new, empty thread on rename. Apply settings afterwards so they survive reopening.
  async persistCodexSession(sessionId: string, title: string, signal: AbortSignal): Promise<void> {
    if (this.commandSession !== sessionId || !this.fullAccessOption) throw new AcpError("codex_mode_unavailable")
    await this.request("session/set_title", { sessionId, title }, signal,
      result => isRecord(result) && result.title === title ? true : null)
  }

  private checkEmployeeSelection() {
    if (!this.confirmedMode) throw new AcpError("employee_mode_unavailable")
    this.checkSelection(true)
  }

  /** Verify a fresh or resumed session only after all dependent settings have settled. */
  async prepareEmployeeTurn(sessionId: string, signal: AbortSignal, verifiedHarness?: (id: string) => boolean, planOnly = false): Promise<void> {
    this.confirmedMode = undefined
    this.employeePlan = planOnly
    signal.throwIfAborted()
    if (this.commandSession !== sessionId) throw new AcpError("employee_mode_unavailable")
    this.expectedModel ??= this.reportedModel
    this.expectedThought ??= this.thought?.current
    const target = planOnly ? "plan" : "default"
    const value = this.preset === "zcode" && planOnly ? (this.canPlan ? "plan" : undefined) : this.employeeOption
    if (!value) {
      // Native Harness exposes model and effort only. Its per-launch receipt
      // already verifies both permission knobs for this exact session.
      if (!this.nativeHarness || !verifiedHarness?.(sessionId)) throw new AcpError("employee_mode_unavailable")
      this.checkSelection(true)
      this.confirmedMode = employeeMode("deepseek")
      return
    }
    const plan = this.collaborationOption
    if (plan === null) throw new AcpError("employee_plan_unavailable")
    if (plan && plan.current !== target) {
      if (plan.values.filter(v => v === target).length !== 1) throw new AcpError("employee_plan_unavailable")
      try {
        await this.request("session/set_config_option", { sessionId, configId:"collaboration_mode", value:target }, signal,
          result => collaboration(result)?.current === target && offersMode(result, value, false) ? true : null)
      } catch {
        signal.throwIfAborted()
        throw new AcpError("employee_plan_unavailable")
      }
    }
    let refresh: Promise<boolean> | undefined
    const confirm = async (configId: "mode" | "thought", selection: string) => {
      this.confirmedMode = undefined
      let error = configId === "mode" ? "employee_mode_unavailable" : "thought_unavailable"
      try {
        await this.request("session/set_config_option", { sessionId, configId, value: selection }, signal, result => {
          if (!offersMode(result, value)) {
            error = "employee_mode_unavailable"
            return null
          }
          const actual = collaboration(result)
          if ((plan || this.collaborationOption || actual !== undefined) && actual?.current !== target) {
            error = "employee_plan_unavailable"
            return null
          }
          const prior = this.thought
          this.readSelection(result)
          this.confirmedMode = value
          // ZCode can acknowledge a mode change with its static fallback
          // catalog, then publish the actual model options in session/update.
          // Subscribe inside the response handler so a coalesced frame counts.
          if (configId === "mode" && this.preset === "zcode" && this.expectedThought &&
              prior?.current === this.expectedThought && this.thought?.id === "thought" &&
              this.thought.current === "max" && this.thought.values.join(",") === "low,high,max" &&
              !this.thought.values.includes(this.expectedThought)) {
            refresh = new Promise<boolean>(resolve => { this.zcodeModeRefresh = resolve })
          }
          return true
        })
      } catch {
        signal.throwIfAborted()
        throw new AcpError(error)
      }
    }
    let timer: NodeJS.Timeout | undefined
    const cancel = () => this.zcodeModeRefresh?.(false)
    try {
      await confirm("mode", value)
      if (refresh) {
        this.checkModel(true)
        signal.throwIfAborted()
        timer = setTimeout(cancel, 1500)
        signal.addEventListener("abort", cancel, { once: true })
        const verified = await refresh
        signal.throwIfAborted()
        if (!verified || this.down || this.commandSession !== sessionId) throw new AcpError("thought_unavailable")
        this.checkEmployeeSelection()
        return
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      this.zcodeModeRefresh = undefined
    }
    // ZCode can reset the effort to the model default when switching Plan.
    // Repair only an advertised level on the same model, before any prompt.
    if (this.preset === "zcode" && this.confirmedMode === value && this.expectedThought &&
        this.thought?.id === "thought" && this.thought.current !== this.expectedThought &&
        this.thought.values.includes(this.expectedThought)) {
      this.checkModel(true)
      await confirm("thought", this.expectedThought)
    }
    this.checkEmployeeSelection()
  }

  /** Only the local Daemon may request this, after checking the owner grant for this scope. */
  async setCodexFullAccess(sessionId: string, signal: AbortSignal): Promise<void> {
    if (!this.fullAccessOption || this.commandSession !== sessionId) throw new AcpError("codex_mode_unavailable")
    try {
      await this.request("session/set_config_option", {
        sessionId, configId: "mode", value: "agent-full-access",
      }, signal, result => codexFullAccessOption(result)?.currentValue === "agent-full-access" ? true : null)
    } catch {
      throw new AcpError("codex_mode_unavailable")
    }
  }

  /**
   * 发送一条文本 prompt，收集本次 prompt 期间该 session 的 agent_message_chunk 文本。
   * stopReason（end_turn / max_tokens / cancelled …）原样返回，由调用方决定如何处理。
   * onElicitation 只把 ASK 交给调用方；本轮等调用方用 answerElicitation 写回答复后继续。
   */
  async prompt(
    sessionId: string,
    text: string,
    signal: AbortSignal,
    options?: AcpPromptOptions,
  ): Promise<{ text: string; stopReason: string; unchangedInput?: true }> {
    if (typeof sessionId !== "string" || sessionId === "" || sessionId.length > MAX_SESSION_ID_CHARS || typeof text !== "string") {
      throw new AcpError(ACP_ERROR.INVALID_PROMPT)
    }
    const onActivity = options?.onActivity
    const onElicitation = options?.onElicitation
    const onDroppedAnswer = options?.onDroppedAnswer
    const onFormClosed = options?.onFormClosed
    const onSteps = options?.onSteps
    const onText = options?.onText
    const onPermissionDenied = options?.onPermissionDenied
    if (options !== undefined && (!isRecord(options)
      || (onActivity !== undefined && typeof onActivity !== "function")
      || (onFormClosed !== undefined && typeof onFormClosed !== "function")
      || (onDroppedAnswer !== undefined && typeof onDroppedAnswer !== "function")
      || (onElicitation !== undefined && typeof onElicitation !== "function")
      || (onSteps !== undefined && typeof onSteps !== "function")
      || (onText !== undefined && typeof onText !== "function")
      || (onPermissionDenied !== undefined && typeof onPermissionDenied !== "function"))) {
      throw new AcpError(ACP_ERROR.INVALID_PROMPT)
    }
    if (options?.autonomous) {
      if (this.commandSession !== sessionId) throw new AcpError("employee_mode_unavailable")
      this.checkEmployeeSelection()
    } else this.checkSelection()
    this.usage = undefined
    // Match CodexCommands.parseCommand on our single text block. Only these
    // commands leave the native user-input chain unchanged.
    const command = this.preset === "codex" ? codexCommand(text) : undefined
    const compact: CompactProgress | undefined = command === "compact" ? {} : undefined
    const { value, text: collected } = await this.request(
      METHOD_PROMPT,
      { sessionId, prompt: [{ type: "text", text }] },
      signal,
      validateStopReason,
      {
        sessionId, compact, ownerPermissions: options?.ownerPermissions === true, autonomous: options?.autonomous === true,
        final: options?.finalOnly ? { received: 0, explicit: false } : undefined,
        onActivity, onElicitation, onDroppedAnswer, onFormClosed, onText, onPermissionDenied, onTool: onSteps && stepCollector(this.sessionCwd, onSteps),
      },
    )
    if (compact && value !== "cancelled") {
      if (value !== "end_turn" || !compact.completed || compact.invalid) throw new AcpError("incomplete")
      return { text: collected.trim() || "上下文已压缩。", stopReason: value, unchangedInput: true }
    }
    if (command === "status" && value === "end_turn" && collected.trim())
      return { text: collected, stopReason: value, unchangedInput: true }
    return { text: collected, stopReason: value }
  }

  /**
   * 写回 elicitation 的答复。content 会按收到的 schema 严格校验；
   * 返回 unknown 表示该 ASK 不存在、已回答或连接已结束，调用方不应重试。
   */
  answerElicitation(id: number | string, answer: AcpElicitationAnswer, sessionId?: string): AcpElicitationReply {
    if (this.down !== null) return "unknown"
    const ask = this.ask
    if (!ask || ask.id !== id) return "unknown"
    if (sessionId !== undefined && sessionId !== ask.sessionId) return "unknown"
    let result: Record<string, unknown> | null = null
    try {
      result = validateElicitationAnswer(ask.fields, answer)
    } catch {
      return "invalid"
    }
    if (!result || (ask.codexAsync && answer.action === "accept" && !hasCodexAnswer(answer.content ?? {}))) return "invalid"
    this.clearAsk()
    this.replyAsk(ask, result)
    this.advanceForm()
    return this.down === null ? "ok" : "unknown"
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
    promptTurn?: Omit<ActivePrompt, "text">,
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
      if (promptTurn !== undefined) this.active = { ...promptTurn, text: "" }
      // 写到这一步即视为 prompt 已尝试送达（accepted），之后的失败一律不重试。
      if (!this.writeLine(frame)) this.fail(ACP_ERROR.WRITE_FAILED)
    })
  }

  /** Give a managed prompt time to return the ACP cancelled stop reason.
   * The owner still enforces an independent abort deadline. */
  requestTurnStop(): boolean {
    if (!this.active || this.final) return false
    if (this.ask) this.replyAsk(this.ask, { action: "cancel" })
    this.send({ jsonrpc: "2.0", method: METHOD_CANCEL, params: { sessionId: this.active.sessionId } })
    return true
  }

  private onAbort(entry: Pending): void {
    if (this.pending.get(entry.id) !== entry) return
    // 尽力而为：先结束未应答的 ASK，再通知 agent 取消当前 turn，随后清理进程。
    if (this.ask) this.replyAsk(this.ask, { action: "cancel" })
    if (entry.method === METHOD_PROMPT) {
      this.send({ jsonrpc: "2.0", method: METHOD_CANCEL, params: { sessionId: this.active?.sessionId } })
    }
    this.fail(abortCode(entry.signal))
  }

  /** 连接进入终态：首个原因生效，在途操作与未应答 ASK 全部失败，并开始清理进程。 */
  private fail(code: string): void {
    if (this.final) {
      this.notifyClosed()
      return
    }
    this.final = true
    this.down = code
    this.clearLinkTimer()
    this.clearAsk()
    for (const request of this.active?.waiting ?? []) this.expireForm(request)
    for (const entry of this.pending.values()) {
      entry.signal.removeEventListener("abort", entry.onAbort)
      entry.reject(new AcpError(code, entry.method === METHOD_PROMPT))
    }
    this.pending.clear()
    this.steering?.finish()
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
   * 链路出现断开迹象（stdout 结束、写入失败、进程退出）。这些迹象的到来顺序因传输而异：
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

  /** 清理 agent：先关输入（ACP agent 收到 EOF 应自行退出），宽限后逐级终止。 */
  private teardown(): void {
    const transport = this.transport
    if (!transport || this.exited) return
    try {
      transport.endInput()
    } catch {
      /* 尽力而为 */
    }
    this.killTimer = setTimeout(() => this.terminate(transport), ACP_EXIT_GRACE_MS)
    this.killTimer.unref()
  }

  private terminate(transport: AcpTransport): void {
    this.killTimer = null
    if (this.exited) return
    try {
      transport.terminate()
    } catch {
      /* 尽力而为 */
    }
    this.killTimer = setTimeout(() => {
      this.killTimer = null
      if (this.exited) return
      try {
        transport.kill()
      } catch {
        /* 尽力而为 */
      }
    }, ACP_KILL_GRACE_MS)
    this.killTimer.unref()
  }

  private onSpawnFailed(code?: typeof ACP_ERROR.HOST_BUSY): void {
    if (this.exited) return
    this.exited = true
    log("acp", code ? "电脑正忙" : "agent 启动失败")
    this.fail(code ?? ACP_ERROR.SPAWN_FAILED)
  }

  private onExit(code: number | null, signal: string | null): void {
    if (this.exited) return
    this.exited = true
    this.clearLinkTimer()
    this.clearKillTimer()
    // 正常 close() 引起的退出不需要记录；其余退出（崩溃、超时、取消）保留退出码与 stderr 字节数。
    const stderr = this.transport?.stderrBytes ?? 0
    if (this.down !== ACP_ERROR.CLOSED) log("acp", `agent 进程退出 code=${code ?? "-"} signal=${signal ?? "-"} stderr=${stderr}B`)
    this.linkDown(ACP_ERROR.TRANSPORT_OFFLINE)
    // 连接此前已定案（例如正常 close()）时 linkDown 直接返回，这里必须单独通知进程已结束。
    this.notifyClosed()
  }

  private ended(): boolean {
    return this.exited || this.transport === null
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

  /** 写出一行 JSON-RPC。同步失败返回 false；异步失败经 writeFailed 进入 linkDown。 */
  private writeLine(frame: string): boolean {
    if (this.down !== null) return false
    try {
      return this.transport?.write(frame) ?? false
    } catch {
      return false
    }
  }

  private send(message: Record<string, unknown>): void {
    if (!this.writeLine(`${JSON.stringify(message)}\n`)) this.linkDown(ACP_ERROR.WRITE_FAILED)
  }

  private onData(chunk: string): void {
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
        if (message.method === METHOD_UPDATE) this.onUpdate(message.params)
        else if (message.method === "$/cancel_request" && isRecord(message.params)) this.cancelForm(message.params.requestId)
        return
      }
      this.answer(message.id, message.method, message.params)
      return
    }
    if (!("id" in message)) {
      this.fail(ACP_ERROR.PROTOCOL_ERROR)
      return
    }
    this.onResponse(message.id, message)
  }

  /**
   * agent 发来的请求：elicitation/create 交给当前 prompt 的 onElicitation（仅 form、仅当前 session），
   * 仅本人的当前会话可向用户询问权限，其余方法（文件、终端等）回 method not found。
   */
  private answer(id: unknown, method: string, params: unknown): void {
    if (method === METHOD_ELICITATION) {
      this.onElicitationRequest(id, params)
      return
    }
    const requestId = typeof id === "string" || typeof id === "number" ? id : null
    const reply = { jsonrpc: "2.0", id: requestId }
    if (method === METHOD_PERMISSION) {
      // An unexpected permission gate is a failed execution, never a business form or a blanket approval.
      if (this.active?.autonomous && isRecord(params) && params.sessionId === this.active.sessionId) {
        const plan = this.employeePlan && proposedPlan(this.preset, params)
        if (plan) this.active.plan = plan
        this.send({ ...reply, result: { outcome: { outcome: "cancelled" } } })
        if (!plan) this.fail("employee_permission_required")
        return
      }
      if (this.offerPermission(requestId, params)) return
      this.send({ ...reply, result: { outcome: { outcome: "cancelled" } } })
      // 记一条日志并通知调用方：用户看到的不能只有“正在思考”，要知道助手卡在授权上。
      const params_ = isRecord(params) ? params : null
      const toolCall = params_ && isRecord(params_.toolCall) ? params_.toolCall : null
      const title = toolCall && typeof toolCall.title === "string" ? toolCall.title.replace(/\s+/g, " ").slice(0, 80) : ""
      log("ACP", "已按安全设置拒绝助手的授权请求")
      try { this.active?.onPermissionDenied?.(title) } catch { /* 提示回调不影响协议处理 */ }
    } else this.send({ ...reply, error: { code: JSONRPC_METHOD_NOT_FOUND, message: "Method not found" } })
  }

  private offerPermission(wireId: number | string | null, params: unknown) {
    const active = this.active
    if (!active?.ownerPermissions || !active.onElicitation || !this.formElicitation || this.ask ||
        wireId === null || !isRecord(params) || params.sessionId !== active.sessionId ||
        !isRecord(params.toolCall) || !Array.isArray(params.options) ||
        !params.options.length || params.options.length > ACP_ELICITATION_MAX_OPTIONS) return false
    const title = params.toolCall.title
    if (typeof title !== "string" || !title.trim() || title.length > 1800 || sensitiveText.test(title) || /[\x00-\x08\x0b-\x1f\x7f]/.test(title)) return false
    const labels = new Map([["allow_once","允许一次"],["allow_always","始终允许"],["reject_once","拒绝一次"],["reject_always","始终拒绝"]])
    const options: AcpElicitationOption[] = []
    for (const item of params.options) {
      if (!isRecord(item) || typeof item.kind !== "string" || typeof item.optionId !== "string" ||
          !item.optionId.trim() || sensitiveText.test(item.optionId) || item.optionId.length > ACP_ELICITATION_MAX_LABEL_CHARS ||
          /[\x00-\x1f\x7f]/.test(item.optionId) || options.some(o => o.value === item.optionId)) return false
      const label = labels.get(item.kind)
      if (!label) return false
      const name = typeof item.name === "string" && !sensitiveText.test(item.name) ? item.name.replace(/\s+/g," ").trim() : ""
      options.push({ value:item.optionId, title:name && name !== label ? label + "（" + name.slice(0,160) + "）" : label })
    }
    // A fresh local id prevents reusing an earlier answer when an adapter reuses JSON-RPC ids.
    const cancel = randomUUID()
    if (!params.options.some(o => o.kind.startsWith("reject_"))) {
      if (options.length >= ACP_ELICITATION_MAX_OPTIONS) return false
      options.push({ value:cancel, title:"取消" })
    }
    this.publishAsk({ id:randomUUID(), sessionId:active.sessionId, message:"助手请求授权\n" + title,
      fields:[{ name:"permission", type:"string", title:"操作权限", required:true, options }] },
      active.onElicitation, { wireId, cancel })
    return true
  }

  private replyAsk(ask: ElicitationAsk, result: Record<string, unknown>) {
    if (!ask.permission) return this.replyElicitation(ask.id,result)
    const optionId = isRecord(result.content) && result.content.permission
    const outcome = typeof optionId === "string" && optionId !== ask.permission.cancel
      ? { outcome:"selected", optionId } : { outcome:"cancelled" }
    this.replyElicitation(ask.permission.wireId,{ outcome })
  }

  private onElicitationRequest(id: unknown, params: unknown): void {
    const requestId = typeof id === "string" || typeof id === "number" ? id : null
    const active = this.active
    const codex = this.preset === "codex"
    const reject = (kind?: FormNote["kind"]): void => {
      this.replyElicitation(requestId, { action: "cancel" })
      if (kind && codex && requestId !== null) {
        try { active?.onFormClosed?.({ kind, id: requestId }) } catch { /* Optional notification. */ }
      }
    }
    if (requestId === null || !this.formElicitation || !active?.onElicitation ||
        !isRecord(params) || params.mode !== "form" || params.sessionId !== active.sessionId) return reject()
    if (typeof requestId === "string" ? requestId.length > 1024 : !Number.isSafeInteger(requestId)) return reject()
    const asyncQuestions = codex && isRecord(params._meta) && isRecord(params._meta.codex) && params._meta.codex.delivery === "async"
    const waiting = active.waiting ??= []
    if (this.ask || waiting.length) {
      if (codex && (this.ask?.id === requestId || waiting.some(item => item.id === requestId))) return this.fail(ACP_ERROR.PROTOCOL_ERROR)
      if (!asyncQuestions || this.ask?.permission || waiting.length >= 7) return reject("capacity")
    }
    if (typeof params.message !== "string") return reject("limits")
    let message = params.message
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(message)) return reject("limits")
    if (asyncQuestions && message.length > ACP_ELICITATION_MAX_MESSAGE_CHARS)
      message = message.replace(/ \(\+[1-9] more\)$/, "")
    if (message.length > ACP_ELICITATION_MAX_MESSAGE_CHARS) return reject("limits")
    const toolCallId = params.toolCallId ?? undefined
    if (toolCallId !== undefined && (typeof toolCallId !== "string" || toolCallId.length === 0 ||
        toolCallId.length > MAX_TOOL_CALL_ID_CHARS || /[\x00-\x1f\x7f]/.test(toolCallId))) return reject("limits")
    const schema = params.requestedSchema
    if (!isRecord(schema)) return reject("limits")
    try {
      if (Buffer.byteLength(JSON.stringify(schema), "utf8") > ACP_ELICITATION_MAX_SCHEMA_BYTES) return reject("limits")
    } catch { return reject("limits") }
    if (isRecord(schema.properties) && Object.values(schema.properties).some(value =>
      isRecord(value) && isRecord(value._meta) && isRecord(value._meta.codex) && value._meta.codex.isSecret === true))
      return reject("secret")
    const fields = parseElicitationSchema(schema, codex ? ACP_ELICITATION_MAX_MESSAGE_CHARS : undefined, asyncQuestions)
    if (!fields || (asyncQuestions && !fields.length)) return reject("limits")
    const request: AcpElicitationRequest = { id: requestId, sessionId: active.sessionId, message, fields }
    if (asyncQuestions) request.codexAsync = true
    if (toolCallId !== undefined) request.toolCallId = toolCallId
    if (active.final) this.resetAnswer(active)
    if (this.ask || waiting.length) waiting.push(request)
    else this.publishAsk(request, active.onElicitation)
  }

  // Defer until the caller has persisted the preceding answer. Do not
  // publish an old form after the prompt ends or another session starts.
  private advanceForm() {
    const active = this.active
    if (!active?.waiting?.length) return
    queueMicrotask(() => {
      if (this.down !== null || this.active !== active || this.ask || !active.onElicitation) return
      const next = active.waiting?.shift()
      if (next) this.publishAsk(next, active.onElicitation)
    })
  }

  private expireForm(request: Pick<AcpElicitationRequest, "id" | "fields">) {
    const questions = request.fields.filter(f => !f.name.endsWith("_note")).map(f => f.title ?? f.name)
    try { this.active?.onFormClosed?.({ kind: "expired", id: request.id, questions }) }
    catch { /* A presentation callback cannot prevent transport cleanup. */ }
  }

  private cancelForm(id: unknown) {
    if (this.preset !== "codex") return
    const queue = this.active?.waiting
    const queued = queue?.findIndex(request => request.id === id) ?? -1
    if (queue && queued >= 0) this.expireForm(queue.splice(queued, 1)[0]!)
    else if (this.ask && !this.ask.permission && this.ask.id === id) this.expireForm(this.clearAsk()!)
    else return
    this.send({ jsonrpc: "2.0", id, error: { code: -32800, message: "Request cancelled" } })
    this.advanceForm()
  }

  private publishAsk(request: AcpElicitationRequest, notify: (request: AcpElicitationRequest) => void, permission?: ElicitationAsk["permission"]) {
    const ask: ElicitationAsk = {
      id: request.id, sessionId: request.sessionId, fields: request.fields, codexAsync: request.codexAsync, permission,
      timer: setTimeout(() => this.onElicitationTimeout(ask), this.elicitationTimeoutMs),
    }
    ask.timer.unref()
    this.ask = ask
    try {
      notify(request)
    } catch {
      // 回调自身的异常不改变 turn 的走向：只要 ASK 还没被应答，就按取消处理。
      if (this.ask === ask) {
        this.clearAsk()
        this.replyAsk(ask, { action: "cancel" })
        this.advanceForm()
      }
    }
  }

  /** 异步问题到期只关闭该表单。阻塞式提问仍按原超时策略终止本轮。 */
  private onElicitationTimeout(ask: ElicitationAsk): void {
    if (this.ask !== ask) return
    this.clearAsk()
    this.replyAsk(ask, { action: "cancel" })
    if (ask.codexAsync) {
      this.expireForm(ask)
      return this.advanceForm()
    }
    this.fail(ACP_ERROR.ELICITATION_TIMEOUT)
  }

  private replyElicitation(id: string | number | null, result: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", id, result })
  }

  private clearAsk(): ElicitationAsk | null {
    const ask = this.ask
    if (!ask) return null
    clearTimeout(ask.timer)
    this.ask = null
    return ask
  }

  private onResponse(id: unknown, message: Record<string, unknown>): void {
    // 只接受我们发出过的请求 id；对不上的响应说明连接已失步。
    if (this.steering && this.steering.id === id) {
      const outcome = isRecord(message.result) && !("error" in message) ? message.result.outcome : undefined
      this.steering.finish(
        outcome === "injected" || outcome === "queued" ? true : outcome === "promptRequired" ? false : undefined,
      )
      return
    }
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
      // Codex ACP 的 session/new 可只返回标准认证错误码，省略 data。
      if (error.code === -32000 || (isRecord(data) && data.reason === AUTH_REQUIRED_REASON)) {
        this.fail(ACP_ERROR.AUTH_REQUIRED)
        return
      }
      if (entry.method === "session/load" && this.archiveRecovery && error.code === -32600 &&
          isRecord(data) && data.reason === "archived" && data.sessionId === this.archiveRecovery.sessionId) {
        this.detach(entry)
        entry.reject(new AcpError("codex_session_archived"))
        return
      }
      if ((entry.method === "session/load" || (this.nativeHarness && entry.method === "session/resume")) && (
        (isRecord(data) && data.reason === "thread_active_writer") ||
        (typeof error.message === "string" && /already owned by an active write handle|This Codex session is in use by another Codex client/i.test(error.message))
      )) {
        // A rejected load has not started a turn. Leave the transport usable for a bounded retry.
        this.detach(entry)
        entry.reject(new AcpError(ACP_ERROR.SESSION_BUSY))
        return
      }
      if (this.preset === "codex") {
        if (error.code === -32003) return this.fail("acp_codex_quota")
        if (error.code === -32603 && isRecord(data)) {
          switch (data.codexErrorInfo) {
            case "usageLimitExceeded": return this.fail("acp_codex_quota")
            case "contextWindowExceeded": return this.fail("acp_codex_context")
            case "rateLimitExceeded": return this.fail("acp_codex_rate")
            case "serverOverloaded": return this.fail("acp_codex_busy")
          }
        }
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
    const text = entry.method === METHOD_PROMPT ? (this.active?.plan ?? this.active?.text ?? "") : ""
    this.detach(entry)
    entry.resolve({ value, text })
  }

  private resetAnswer(active: ActivePrompt) {
    active.text = ""
    if (active.final) {
      active.final.messageId = undefined
      active.final.explicit = false
    }
  }

  private updateEmployeeSelection(update: Record<string, unknown>) {
    const confirmed = this.confirmedMode
    const invalidate = (code: string) => {
      this.confirmedMode = undefined
      return code
    }
    if (update.sessionUpdate === "current_mode_update") {
      if (confirmed && update.currentModeId !== confirmed) return invalidate("employee_permission_required")
      return
    }
    if (confirmed && preferenceDelta(update)) {
      if (Array.isArray(update.configOptions)) {
        const levels = update.configOptions.filter(o => o.id !== "fast-mode")
        if (levels.length > 1) return invalidate("employee_configuration_changed")
        if (levels.length) this.thought = thoughtOption(update, this.nativeHarness)
      }
    } else {
      this.readSelection(update)
      if (!confirmed) return
      const native = this.nativeHarness && !this.employeeOption
      if ((!native || !Array.isArray(update.configOptions) || update.configOptions.some(o => isRecord(o) && o.id === "mode")) &&
          !offersMode(update, confirmed)) return invalidate("employee_permission_required")
      const plan = collaboration(update)
      if ((this.collaborationOption || plan !== undefined) && plan?.current !== (this.employeePlan ? "plan" : "default"))
        return invalidate("employee_configuration_changed")
      this.collaborationOption = plan
    }
    try { this.checkSelection(true) } catch { return invalidate("employee_configuration_changed") }
  }

  private onUpdate(params: unknown): void {
    if (!isRecord(params) || !isRecord(params.update)) return
    const { update } = params
    // ACP load replays history before its response. Keep only a rolling
    // fingerprint of the ordered user turns, never the desktop conversation.
    if (this.loadingSession && params.sessionId === this.loadingSession) {
      if (update.sessionUpdate === "user_message_chunk") {
        const id = typeof update.messageId === "string" ? update.messageId : undefined
        if (!this.replayUser || this.replayEnded || (id && this.replayMessage && id !== this.replayMessage)) {
          this.replayPrefix = this.replayedHistory
          this.replayUser = createHash("sha256")
          this.replayMessage = id
        } else this.replayMessage ??= id
        this.replayEnded = false
        const content = update.content
        this.replayUser.update(isRecord(content) && content.type === "text" && typeof content.text === "string" ? content.text : "\0")
      } else if (update.sessionUpdate === AGENT_MESSAGE_CHUNK || update.sessionUpdate === "tool_call" || update.sessionUpdate === "agent_thought_chunk") this.replayEnded = true
    }
    if (this.commandSession && params.sessionId === this.commandSession) {
      if (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update") {
        const error = this.updateEmployeeSelection(update)
        if (this.zcodeModeRefresh && (error || update.sessionUpdate === "config_option_update"))
          this.zcodeModeRefresh(!error && !preferenceDelta(update) && !!this.confirmedMode && this.thought?.id === "thought")
        if (error && this.active?.autonomous) return this.fail(error)
      }
      if (update.sessionUpdate === "current_mode_update" && update.currentModeId !== "workspace-write" &&
          update.currentModeId !== "agent" && update.currentModeId !== "agent-full-access") this.codexWorkspace = false
      if (update.sessionUpdate === "usage_update") {
        const { used, size } = update
        if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0 &&
            typeof size === "number" && Number.isSafeInteger(size) && size > 0)
          this.usage = { used, size }
      }
    }
    if (update.sessionUpdate === "available_commands_update") {
      if (typeof params.sessionId !== "string" || params.sessionId.length > MAX_SESSION_ID_CHARS ||
          (this.commandSession && params.sessionId !== this.commandSession) || !Array.isArray(update.availableCommands)) return
      // DeepSeek Harness ACP 0.4.44 用固定 input.hint 区分可调用 Skill 与普通命令。
      const names = new Set<string>()
      for (const command of update.availableCommands.slice(0, 512)) {
        if (isRecord(command) && isRecord(command.input) && command.input.hint === "instructions for the skill" &&
            typeof command.name === "string" && /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,99}$/u.test(command.name))
          names.add(command.name)
      }
      // Harness 可能先发布命令再答复 session/new。只暂存一份，待会话 ID 匹配后才可见。
      const compact = update.availableCommands.some(c => isRecord(c) && c.name === "compact" &&
        !(isRecord(c.input) && c.input.hint === "instructions for the skill"))
      if (!this.commandSession) this.earlySkills = { sessionId: params.sessionId, names: [...names], compact }
      else {
        this.compact = compact
        this.reportedSkills = [...names]
        this.notifySkills?.()
      }
      return
    }
    const active = this.active
    if (!active || params.sessionId !== active.sessionId) return
    if (this.preset === "codex" && update.sessionUpdate === "notice" &&
        update.severity === "warning" && update.title === "Answer not sent") {
      try { active.onDroppedAnswer?.() } catch { /* Optional notification. */ }
      return
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      // A completed replay alone is not evidence. Non-Air clients do not
      // receive the contextCompaction metadata, but see the same tool name.
      const progress = active.compact
      if (progress && typeof update.toolCallId === "string" && update.toolCallId) {
        if (update.sessionUpdate === "tool_call" && update.kind === "think" &&
            update.title === "Compact conversation" && update.status === "in_progress") {
          if (progress.id && progress.id !== update.toolCallId) progress.invalid = true
          progress.id = update.toolCallId
        } else if (update.sessionUpdate === "tool_call_update" && progress.id === update.toolCallId) {
          if (update.status === "completed") progress.completed = true
          if (update.status === "failed") progress.invalid = true
        }
      }
      // ZCode repeats completed calls when it reconciles session/messages
      // after the final answer. An unseen call still starts a new boundary.
      const final = active.final
      let replay = false
      const id = update.toolCallId
      if (final && this.preset === "zcode" && typeof id === "string" && id.length > 0 && id.length <= 256) {
        if (update.status === "completed") {
          const completed = final.completed ??= new Set<string>()
          replay = completed.has(id)
          if (completed.size < 512) completed.add(id)
        } else if (update.sessionUpdate === "tool_call" || update.status !== undefined) final.completed?.delete(id)
      }
      if (final && !final.explicit && !replay && update.sessionUpdate === "tool_call") this.resetAnswer(active)
      if (!replay) toolProgress(active, update)
      try { active.onTool?.(update) } catch { /* Optional progress cannot interrupt the prompt. */ }
      return
    }
    if (update.sessionUpdate !== AGENT_MESSAGE_CHUNK && update.sessionUpdate !== "agent_thought_chunk") return
    const content = update.content
    if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string") return
    if (content.text.trim()) active.onActivity?.()
    if (update.sessionUpdate === "agent_thought_chunk") return
    const final = active.final
    if ((final?.received ?? active.text.length) + content.text.length > ACP_MAX_REPLY_CHARS) {
      this.active = null
      this.fail(ACP_ERROR.REPLY_TOO_LARGE)
      return
    }
    if (final) {
      // Enforce the aggregate limit even when a tool or message boundary discards earlier text.
      final.received += content.text.length
      if (!content.text) return
      const meta = isRecord(update._meta) ? update._meta : undefined
      const jetbrains = isRecord(meta?.jetbrains) ? meta.jetbrains : undefined
      const phase = isRecord(jetbrains?.air) ? jetbrains.air.phase : meta?.phase ?? update.phase
      if (phase === "commentary") return
      const id = typeof update.messageId === "string" && update.messageId ? update.messageId : undefined
      if (phase === "final_answer" && !final.explicit) {
        this.resetAnswer(active)
      } else if (id && final.messageId && id !== final.messageId) {
        if (final.explicit && phase !== "final_answer") return
        this.resetAnswer(active)
      }
      if (phase === "final_answer") final.explicit = true
      if (id) final.messageId = id
    }
    active.text += content.text
    // 展示回调不能影响协议处理：调用方抛错时忽略这一段通知。
    try { active.onText?.(active.text) } catch { /* 忽略展示回调的异常 */ }
  }

  private detach(entry: Pending): void {
    entry.signal.removeEventListener("abort", entry.onAbort)
    this.pending.delete(entry.id)
    if (entry.method === METHOD_PROMPT) {
      this.clearAsk()
      for (const request of this.active?.waiting ?? []) this.expireForm(request)
      this.active = null
    }
  }
}
