/**
 * 小鲁班上游发送：只向部署方配置并核验过的固定 HTTPS 地址提交，返回三种结局之一。
 *
 * 地址口径：
 * - 没有配置就返回 null（没有通道），不猜测、不补全任何官方域名；地址只能由部署方注入，
 *   管理接口与 MCP 的请求都无法影响它，调用方只传 Token 与正文。
 * - 只接受 https，且不含用户信息与片段；配置不合规在构造时抛固定错误（文案不含地址本身）。
 *
 * 传输口径（生产传输是 Node 内置的 node:https，不依赖全局 fetch）：
 * - 每次请求显式要求校验证书与主机名（rejectUnauthorized: true）。进程级的 NODE_TLS_REJECT_UNAUTHORIZED=0
 *   只会改变缺省值，覆盖不了这里的显式设置，所以证书校验始终开启。
 * - 不跟随跳转（3xx 原样返回，按结果未确认处理）；每次请求独立连接，不读取代理环境变量；最低 TLS 1.2。
 * - 整次请求（含读取返回）有时间上限；返回正文有界读取，超出上限即停止。
 *
 * 结局口径（服务受理不等于对方收到）：
 * - accepted：HTTP 200 且返回 JSON 的 status 为 "ok"。只有这一种情况算受理。
 * - rejected：上游明确没有受理。408 以外的 4xx，或 200 但 status 是别的非空字符串。
 * - unknown：结果未确认。超时、连接或证书校验失败等任何异常（请求可能已经到达上游）、3xx、5xx、
 *   408、其它 2xx、返回不是 JSON、读不出 status、返回过大。3xx 与 408 不算“未受理”：处理完 POST
 *   之后再跳转（例如 303）、或处理到一半才超时（408）的上游是存在的，说“未受理”会诱导调用方
 *   换编号重发。unknown 不得自动重发。
 *
 * 任何情况下都不把返回正文、异常信息、Token 或正文写进日志或错误。
 *
 * 接口契约提醒：请求体字段名、Authorization 的形式与返回的 status 字段，是按现有接入说明作出的约定，
 * 首次对接官方指南时须逐项核对；需要调整时只改 xiaolubanRequestBody、请求头与 classify 三处。
 */
import https from "node:https"
import { Readable } from "node:stream"
import { XIAOLUBAN_RECIPIENT, XIAOLUBAN_TEXT_MAX, XIAOLUBAN_TOKEN_MAX, integrationError, type IntegrationOutcome } from "./contracts.js"

export type XiaolubanUpstream = (token: string, text: string) => Promise<IntegrationOutcome>

export interface XiaolubanUpstreamOptions {
  /** 整次请求（含读取返回）的时间上限；超时按“结果未确认”处理。 */
  timeoutMs?: number
  /** 测试注入：替身 fetch；注入后不会访问网络，也不会走生产传输。 */
  fetch?: typeof globalThis.fetch
}

export const XIAOLUBAN_UPSTREAM_TIMEOUT_MS = 10_000
/** 返回正文最多读这么多字节；超出即停止读取并按“结果未确认”处理。 */
const RESPONSE_MAX_BYTES = 64 * 1024
const TOKEN_CHARS = /^[\x21-\x7e]+$/
const TIMEOUT_MAX_MS = 2 ** 31 - 1

/** 提交给上游的请求体：收件人由服务端固定；不设置自定义 sender，消息以 Token 所属账号的身份发出。 */
export function xiaolubanRequestBody(text: string): string {
  return JSON.stringify({ recipient: XIAOLUBAN_RECIPIENT, text })
}

/** 两条传输路径共用的最小返回视图：状态码、声明的正文长度、有界读取与丢弃正文。 */
interface RawResponse {
  status: number
  contentLength: number | null
  text(): Promise<string | null>
  discard(): void
}

function contentLengthOf(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return null
  const length = Number(value)
  return Number.isSafeInteger(length) && length >= 0 ? length : null
}

/** 有界读取正文：超过上限就停止读取并返回 null；读取出错也返回 null。内容不记录、不返回给调用方。 */
async function readBounded(stream: Readable | null): Promise<string | null> {
  if (!stream) return ""
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of stream) {
      const data = chunk as Buffer
      size += data.length
      if (size > RESPONSE_MAX_BYTES) {
        stream.destroy()
        return null
      }
      chunks.push(data)
    }
  } catch {
    return null
  }
  return Buffer.concat(chunks).toString("utf8")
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
      resolve({
        status: response.statusCode ?? 0,
        contentLength: contentLengthOf(response.headers["content-length"]),
        text: () => readBounded(response),
        discard: () => { response.destroy() },
      })
    })
    request.on("error", reject)
    request.end(body, "utf8")
  })
}

/** 测试替身路径：把 fetch 的返回转成共用的最小返回视图。 */
function fromFetch(response: Response): RawResponse {
  const stream = response.body ? Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>) : null
  return {
    status: response.status,
    contentLength: contentLengthOf(response.headers.get("content-length")),
    text: () => readBounded(stream),
    discard: () => { void stream?.destroy() },
  }
}

async function classify(response: RawResponse): Promise<IntegrationOutcome> {
  if (response.status !== 200) {
    // 408 以外的 4xx 是上游明确没有受理。3xx（上游可能已经处理完 POST 再跳转）、408（请求超时，
    // 上游可能已经收到并处理）、5xx、其它 2xx 与拿不到状态码都说不清是否受理，一律按结果未确认处理。
    response.discard()
    return response.status >= 400 && response.status < 500 && response.status !== 408 ? "rejected" : "unknown"
  }
  if (response.contentLength !== null && response.contentLength > RESPONSE_MAX_BYTES) {
    response.discard()
    return "unknown"
  }
  const body = await response.text()
  if (body === null) return "unknown"
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return "unknown"
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unknown"
  const state = (parsed as Record<string, unknown>).status
  // 只有“HTTP 200 且 status 为 ok”才算受理；返回里写明其它状态算未受理；说不清的一律按结果未确认。
  if (state === "ok") return "accepted"
  return typeof state === "string" && state.length > 0 ? "rejected" : "unknown"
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

  return async (token, text) => {
    // 调用方不控地址：地址在上面固定；这里只接收 Token 与正文，发送前再做一次形态校验。
    if (typeof token !== "string" || token.length === 0 || token.length > XIAOLUBAN_TOKEN_MAX || !TOKEN_CHARS.test(token)) return "rejected"
    if (typeof text !== "string" || text.trim().length === 0 || Array.from(text).length > XIAOLUBAN_TEXT_MAX) return "rejected"
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" }
    const body = xiaolubanRequestBody(text)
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
