/**
 * 外部集成的公共契约（首期只有小鲁班）：固定常量、对外类型、安全错误与输入校验。
 *
 * - 收件人是请求级的，服务端没有任何固定收件人：界面测试由登录者填写（缺省值是本人的用户名，由前端给出），
 *   MCP 不传时取密钥所属账号的本人用户名。测试正文与 MCP 路径仍由服务端固定。
 * - IntegrationError 的状态码、错误码与文案都是固定的：核心模块只从 INTEGRATION_ERRORS 取错误，
 *   任何运行期内容（Token、正文、收件人、文件路径、上游返回）都不会进入错误信息。
 * - 这里的校验函数既服务管理接口也服务 MCP：路由层的严格校验之外，核心在真正动作前再校验一次。
 */

import { PLATFORM_NAME } from "../branding.js"

/** 界面“发送测试”的固定正文；测试与 MCP 走同一个幂等账本。 */
export const XIAOLUBAN_TEST_MESSAGE = `【${PLATFORM_NAME}测试】这是一条小鲁班连接测试消息。`
/** 给异机 Agent 用的 MCP 入口路径（与现有 /mcp、/mcp/message-push 相互独立）。 */
export const XIAOLUBAN_MCP_PATH = "/mcp/integrations/xiaoluban"

/** 正文上限，按 Unicode 码点计（与现有派发的 6000 字对齐；代理对算一个字符）。 */
export const XIAOLUBAN_TEXT_MAX = 6000
/** 上游发送 Token 的长度上限（按字符计，只允许可见 ASCII）。 */
export const XIAOLUBAN_TOKEN_MAX = 4096
/** MCP 密钥名称的长度上限，按 Unicode 码点计。 */
export const XIAOLUBAN_KEY_NAME_MAX = 40
/** 每个账号同时有效的 MCP 密钥上限；超限拒绝签发，不静默挤掉旧密钥。 */
export const XIAOLUBAN_KEYS_PER_ACCOUNT = 5
/** MCP 密钥明文的识别前缀：32 字节随机数的 base64url，总长 48；明文只在签发时返回一次。 */
export const XIAOLUBAN_MCP_TOKEN_PREFIX = "smxb_"
/** 鉴权入口接受的密钥明文长度上限：超长输入不计算哈希，直接判无效。 */
export const XIAOLUBAN_MCP_TOKEN_MAX = 128
/**
 * 收件人（企业消息账号，通常是工号）的形态：去掉首尾空白后，3 到 32 位英文字母或数字，
 * 例如 h00914276、t00900001、WX1339991、00822680。不含空格、@、连字符、中文或其它符号。
 * 收件人是每次请求带来的，服务端不设固定值，也不做缺省兜底。
 */
export const XIAOLUBAN_RECIPIENT_PATTERN = /^[A-Za-z0-9]{3,32}$/

export type IntegrationOutcome = "accepted" | "rejected" | "unknown"

export interface IntegrationSendResult {
  /** accepted：上游明确受理（不代表已送达）；rejected：上游明确未受理；unknown：结果未确认，不得自动重发。 */
  outcome: IntegrationOutcome
  /** true 表示本次没有发出新请求，返回的是同一 request_id 此前的结果或“仍未确认”。 */
  replayed: boolean
}

/** 发起操作的后台账号及其凭据版本；核心每次动作前都用 getAccount 重查这一对值。 */
export interface IntegrationAccount {
  id: number
  credentialsVersion: number
}

/** MCP 密钥的对外视图：不含哈希、代次与凭据版本。 */
export interface IntegrationKey {
  id: string
  name: string
  createdAt: string
}

export interface XiaolubanStatus {
  connection: {
    /** 是否已保存发送 Token。只看密文记录是否存在，不解密。 */
    configured: boolean
    savedAt: string | null
    /** 当前连接代次内最近一次发送的结局；更换或断开后清空。 */
    lastResult: { outcome: IntegrationOutcome; at: string } | null
  }
  /** 当前仍然有效的 MCP 密钥；更换 Token、改密、停用后旧密钥不再出现在这里。 */
  keys: IntegrationKey[]
  /** 部署方是否配置了上游发送地址；为 false 时可以保存和签发，但不能发送。 */
  upstreamReady: boolean
}

/**
 * 固定错误：状态码、错误码与文案在这里登记，核心只按错误码取用。
 * 5xx 的文案面向排障，引导“保留文件、从备份恢复”，绝不建议删除密钥或密文文件。
 */
export const INTEGRATION_ERRORS = {
  integration_account_invalid: { status: 401, message: "账号状态已变化（可能已改密、停用或退出登录），请重新登录后再试" },
  integration_account_unavailable: { status: 503, message: "账号存储暂时不可用，未完成本次操作，请稍后重试" },
  integration_unauthorized: { status: 401, message: "MCP 密钥无效或已失效，请在平台重新签发" },
  integration_not_configured: { status: 409, message: "尚未保存小鲁班发送 Token，请先保存" },
  integration_not_ready: { status: 503, message: "小鲁班发送通道尚未由部署方配置，暂时无法发送" },
  integration_token_invalid: {
    status: 400,
    message: `发送 Token 格式无效：只能包含可见 ASCII 字符，且不超过 ${XIAOLUBAN_TOKEN_MAX} 位`,
  },
  integration_text_invalid: {
    status: 400,
    message: `消息正文须为 1 到 ${XIAOLUBAN_TEXT_MAX} 个字符，不能全是空白，且不含换行、回车、制表以外的控制字符`,
  },
  integration_recipient_invalid: { status: 400, message: "收件人格式无效：须为 3 到 32 位英文字母或数字（工号）" },
  integration_request_id_invalid: { status: 400, message: "request_id 必须是随机生成的 UUID（第 4 版）" },
  integration_key_name_invalid: {
    status: 400,
    message: `密钥名称须为 1 到 ${XIAOLUBAN_KEY_NAME_MAX} 个字符，且不含换行或控制字符`,
  },
  integration_key_limit: {
    status: 400,
    message: `每个账号最多保留 ${XIAOLUBAN_KEYS_PER_ACCOUNT} 把 MCP 密钥，请先撤销不用的密钥`,
  },
  integration_key_not_found: { status: 404, message: "密钥不存在或已被删除" },
  integration_request_conflict: { status: 409, message: "同一 request_id 已用于不同的消息内容，请生成新的 request_id" },
  integration_rate_limited: { status: 429, message: "发送过于频繁，请稍后再试" },
  integration_busy: { status: 429, message: "平台正在处理的发送请求较多，尚未发出本次请求，请稍后用同一 request_id 重试" },
  integration_capacity: { status: 429, message: "发送记录已达保存上限，尚未发出本次请求，请稍后用同一 request_id 重试" },
  integration_store_unavailable: {
    status: 503,
    message: "小鲁班集成的本地存储无法读取、已损坏或无法写入，未完成本次操作。请保留配置目录中 xiaoluban- 开头的文件，联系管理员检查目录权限或从备份恢复，不要删除它们",
  },
  integration_master_key_unavailable: {
    status: 503,
    message: "小鲁班凭据主密钥无法解开，未完成本次操作。请确认服务仍以保存 Token 时的同一系统账号运行，或联系管理员从备份恢复密钥文件；不要删除密钥文件或密文文件，系统不会自动生成替代密钥",
  },
  integration_secret_undecryptable: {
    status: 503,
    message: "已保存的发送 Token 无法解开，未发出本次消息。请重新保存 Token；如仍失败，请联系管理员检查密钥文件，不要删除密文文件",
  },
  integration_upstream_endpoint_invalid: {
    status: 500,
    message: "小鲁班发送地址配置无效：必须是部署方核验过的 HTTPS 地址，且不含用户信息或片段",
  },
} as const satisfies Record<string, { status: number; message: string }>

export type IntegrationErrorCode = keyof typeof INTEGRATION_ERRORS

/** 核心模块对外抛出的唯一错误类型：文案固定且安全，路由直接按 status 与 code 回给调用方。 */
export class IntegrationError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message: string) {
    // 这三个断言只防编程错误（把运行期内容当错误码或文案传入），不面向使用者。
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(code)) throw new TypeError("IntegrationError：错误码不合法")
    if (!Number.isInteger(status) || status < 400 || status > 599) throw new TypeError("IntegrationError：状态码不合法")
    if (typeof message !== "string" || !message.trim() || message.length > 300) throw new TypeError("IntegrationError：文案不合法")
    super(message)
    this.name = "IntegrationError"
    this.code = code
    this.status = status
  }
}

/** 按登记的错误码生成固定错误；核心模块一律用这个入口。 */
export function integrationError(code: IntegrationErrorCode): IntegrationError {
  const fixed = INTEGRATION_ERRORS[code]
  return new IntegrationError(code, fixed.status, fixed.message)
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
/** 控制字符：C0（保留换行、回车、制表）、DEL 与 C1。 */
const TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/
/** 孤立代理项：无法无损编码成 UTF-8，上游收到的内容会与用户确认的不一致。 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
/** 密钥名称不允许的字符：控制字符与行/段分隔符（与后台显示名称同一条规则）。 */
const NAME_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u

/**
 * request_id 必须是随机 UUID（第 4 版），大小写不敏感，统一按小写落盘。
 * 版本与变体位都校验：不接受顺序号、时间戳 UUID 或任意字符串，避免不同调用方“撞”出同一个编号。
 */
export function normalizeIntegrationRequestId(value: unknown): string {
  if (typeof value !== "string" || value.length !== 36 || !UUID_V4.test(value)) throw integrationError("integration_request_id_invalid")
  return value.toLowerCase()
}

/** 是否已是落盘形态的 request_id（小写 UUID v4）；持久数据读回时用它把关。 */
export function isIntegrationRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID_V4.test(value)
}

/** 正文原样返回（不做裁剪或改写）：1 到 XIAOLUBAN_TEXT_MAX 个码点、非纯空白、无控制字符与孤立代理项。 */
export function validateIntegrationText(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value).length > XIAOLUBAN_TEXT_MAX
    || TEXT_CONTROL.test(value) || LONE_SURROGATE.test(value)) {
    throw integrationError("integration_text_invalid")
  }
  return value
}

/**
 * 收件人去掉首尾空白后返回，须匹配 XIAOLUBAN_RECIPIENT_PATTERN；不是字符串或不合规时返回 null。
 * 不抛出：管理接口与 MCP 入口对非法收件人一律回 invalid_request，核心在发送前再按固定错误拒绝一次。
 */
export function normalizeXiaolubanRecipient(value: unknown): string | null {
  if (typeof value !== "string") return null
  const recipient = value.trim()
  return XIAOLUBAN_RECIPIENT_PATTERN.test(recipient) ? recipient : null
}

/** 密钥名称去首尾空白后返回：1 到 XIAOLUBAN_KEY_NAME_MAX 个码点，不含换行与控制字符。 */
export function normalizeIntegrationKeyName(value: unknown): string {
  if (typeof value !== "string") throw integrationError("integration_key_name_invalid")
  const name = value.trim()
  if (!name || Array.from(name).length > XIAOLUBAN_KEY_NAME_MAX || NAME_FORBIDDEN.test(name)) throw integrationError("integration_key_name_invalid")
  return name
}

export function isIntegrationOutcome(value: unknown): value is IntegrationOutcome {
  return value === "accepted" || value === "rejected" || value === "unknown"
}
