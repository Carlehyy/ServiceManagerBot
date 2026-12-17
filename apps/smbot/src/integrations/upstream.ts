/**
 * 小鲁班上游发送：只向部署方配置并核验过的固定 HTTPS 地址提交，返回三种结局之一。
 *
 * 地址口径：
 * - 没有配置就返回 null（没有通道），不猜测、不补全任何官方域名；地址只能由部署方通过
 *   SMBOT_XIAOLUBAN_SEND_URL 注入（本模块不读取环境变量），管理接口与 MCP 的请求都无法影响它，
 *   调用方只传 Token、正文与收件人。
 * - 只接受 https，且不含用户信息与片段；配置不合规在构造时抛固定错误（文案不含地址本身）。
 *
 * 接口契约（已按官方发送接口落实）：
 * - 请求体是 JSON {content, receiver, auth}：content 是正文，receiver 是本次请求的收件人（请求级，服务端没有
 *   固定收件人），auth 是发送 Token。Token 只放在请求体的 auth 字段里，请求头不带 Authorization。
 * - 结局只按 HTTP 状态判定，返回正文不读取、不解析（见下面的结局口径）。
 *
 * 传输口径（生产传输是 Node 内置的 node:https，不依赖全局 fetch）：
 * - 每次请求显式要求校验证书与主机名（rejectUnauthorized: true）。进程级的 NODE_TLS_REJECT_UNAUTHORIZED=0
 *   只会改变缺省值，覆盖不了这里的显式设置，所以证书校验始终开启。证书信任依赖运行期的
 *   --use-system-ca（由部署配置的 NODE_OPTIONS 提供）；代码里没有任何关闭或放宽校验的开关。
 * - 不跟随跳转（3xx 原样返回，按结果未确认处理）；每次请求独立连接，不读取代理环境变量；最低 TLS 1.2。
 * - 从发起到拿到状态码有时间上限；返回正文不读取，拿到状态码后立即丢弃。
 *
 * 结局口径（服务受理不等于对方收到）：
 * - accepted：2xx。只有这一种情况算受理。
 * - rejected：408 以外的 4xx，上游明确没有受理。
 * - unknown：结果未确认。超时、连接或证书校验失败等任何异常（请求可能已经到达上游）、3xx、408、5xx、
 *   拿不到状态码。3xx 与 408 不算“未受理”：处理完 POST 之后再跳转（例如 303）、或处理到一半才超时
 *   （408）的上游是存在的，说“未受理”会诱导调用方换编号重发。unknown 不得自动重发。
 *
 * 任何情况下都不把返回正文、异常信息、Token 或正文写进日志或错误。
 */
import https from "node:https"
import { XIAOLUBAN_TEXT_MAX, XIAOLUBAN_TOKEN_MAX, integrationError, normalizeXiaolubanRecipient, type IntegrationOutcome } from "./contracts.js"

/** 一次发送：发送 Token、正文与请求级的收件人（收件人由调用方校验过，这里发送前再校验一次）。 */
export type XiaolubanUpstream = (token: string, text: string, recipient: string) => Promise<IntegrationOutcome>

export interface XiaolubanUpstreamOptions {
  /** 从发起到拿到状态码的时间上限；超时按“结果未确认”处理。 */
  timeoutMs?: number
  /** 测试注入：替身 fetch；注入后不会访问网络，也不会走生产传输。 */
  fetch?: typeof globalThis.fetch
}

export const XIAOLUBAN_UPSTREAM_TIMEOUT_MS = 10_000
const TOKEN_CHARS = /^[\x21-\x7e]+$/
const TIMEOUT_MAX_MS = 2 ** 31 - 1

/**
 * 提交给上游的请求体（官方契约）：正文、本次请求的收件人与发送 Token 都在请求体里，Token 不进请求头。
 * 不设置自定义 sender，消息以 Token 所属账号的身份发出。这里只做序列化，收件人的校验在发送函数里。
 */
export function xiaolubanRequestBody(text: string, token: string, recipient: string): string {
  return JSON.stringify({ content: text, receiver: recipient, auth: token })
}

/** 两条传输路径共用的最小返回视图：只有状态码。返回正文不读取、不解析，判定完就丢弃。 */
interface RawResponse {
  status: number
  discard(): void
}

/**
 * 生产传输：node:https，显式要求证书与主机名校验。
 * rejectUnauthorized 必须显式写 true：它只靠缺省值时会被进程环境里的 NODE_TLS_REJECT_UNAUTHORIZED=0 关掉。
 */
function strictHttpsPost(url: URL, headers: Record<string, string>, body: string, timeoutMs: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: "POST",
      headers: { ...headers, "content-length": String(Buffer.byteLength(body, "utf8")) },
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      // 每次请求独立连接，用完即关；不复用连接池，也不经过任何代理配置。
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => {
      // 只取状态码；连接上的剩余数据直接丢弃，不读取返回正文。
      resolve({ status: response.statusCode ?? 0, discard: () => { response.destroy() } })
    })
    request.on("error", reject)
    request.end(body, "utf8")
  })
}

/** 测试替身路径：把 fetch 的返回转成共用的最小返回视图。 */
function fromFetch(response: Response): RawResponse {
  return {
    status: response.status,
    discard: () => { void response.body?.cancel().catch(() => {}) },
  }
}

/** 只按 HTTP 状态判定结局；返回正文一概不读取、不解析。 */
function classify(response: RawResponse): IntegrationOutcome {
  response.discard()
  const { status } = response
  if (status >= 200 && status < 300) return "accepted"
  // 408 以外的 4xx 是上游明确没有受理。3xx（上游可能已经处理完 POST 再跳转）、408（请求超时，
  // 上游可能已经收到并处理）、5xx 与拿不到状态码都说不清是否受理，一律按结果未确认处理。
  return status >= 400 && status < 500 && status !== 408 ? "rejected" : "unknown"
}

export function createXiaolubanUpstream(endpoint: string | undefined, options: XiaolubanUpstreamOptions = {}): XiaolubanUpstream | null {
  const setting = typeof endpoint === "string" ? endpoint.trim() : ""
  // 没有配置就是没有通道：由界面如实显示“未就绪”。
  if (!setting) return null
  let target: URL
  try {
    target = new URL(setting)
  } catch {
    throw integrationError("integration_upstream_endpoint_invalid")
  }
  if (target.protocol !== "https:" || target.username !== "" || target.password !== "" || target.hash !== "" || target.hostname === "") {
    throw integrationError("integration_upstream_endpoint_invalid")
  }
  const url = target.href
  const requested = options.timeoutMs ?? XIAOLUBAN_UPSTREAM_TIMEOUT_MS
  const timeoutMs = Number.isInteger(requested) && requested > 0 && requested <= TIMEOUT_MAX_MS ? requested : XIAOLUBAN_UPSTREAM_TIMEOUT_MS
  const fetchImpl = options.fetch

  return async (token, text, recipient) => {
    // 调用方不控地址：地址在上面固定；这里接收 Token、正文与收件人，发送前再做一次形态校验。
    if (typeof token !== "string" || token.length === 0 || token.length > XIAOLUBAN_TOKEN_MAX || !TOKEN_CHARS.test(token)) return "rejected"
    if (typeof text !== "string" || text.trim().length === 0 || Array.from(text).length > XIAOLUBAN_TEXT_MAX) return "rejected"
    // 收件人不符合约定形态时不发请求：上游按什么账号处理这种输入无法预期，不能替调用方猜。
    const to = normalizeXiaolubanRecipient(recipient)
    if (to === null) return "rejected"
    // 官方契约：Token 只放在请求体的 auth 字段里，请求头不带 Authorization。
    const headers = { "content-type": "application/json", accept: "application/json" }
    const body = xiaolubanRequestBody(text, token, to)
    let response: RawResponse
    try {
      response = fetchImpl
        ? fromFetch(await fetchImpl(url, {
          method: "POST",
          // 替身路径同样声明不跟随跳转，保证两条路径的行为一致。
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          headers,
          body,
        }))
        : await strictHttpsPost(target, headers, body, timeoutMs)
    } catch {
      // 超时、连接失败、证书校验失败等一律不区分原因：请求可能已经到达上游，只能按“结果未确认”处理。
      return "unknown"
    }
    return classify(response)
  }
}
