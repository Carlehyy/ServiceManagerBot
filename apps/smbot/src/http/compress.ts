import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { brotliCompress, constants, gzip } from "node:zlib"
import { promisify } from "node:util"

const brotli = promisify(brotliCompress)
const zip = promisify(gzip)

// 低于这个字节数的响应不压缩：省不下一个 TCP 段，还要多付一次线程池调度。
const MIN_BYTES = 1024
// 只压缩接口 JSON 与文本。二进制下载、流式响应、已预压缩的静态文件和事件流一律原样发送。
const COMPRESSIBLE = /^\s*(?:application\/(?:[\w.+-]+\+)?json\b|text\/(?!event-stream\b))/i

/** 从 Accept-Encoding 里按 q 值挑客户端最想要的编码；同分取 br（体积更小）。 */
export function pickEncoding(header: string | string[] | undefined): "br" | "gzip" | undefined {
  if (header === undefined) return undefined
  const quality = { br: -1, gzip: -1 }
  let wildcard = -1
  for (const part of (Array.isArray(header) ? header.join(",") : header).split(",")) {
    const [token, ...params] = part.split(";")
    const name = (token ?? "").trim().toLowerCase()
    const qParam = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith("q="))
    const q = qParam === undefined ? 1 : Number(qParam.slice(2))
    if (!Number.isFinite(q) || q < 0) continue
    if (name === "br" || name === "gzip") quality[name] = q
    else if (name === "*") wildcard = q
  }
  const score = (name: "br" | "gzip") => (quality[name] >= 0 ? quality[name] : wildcard)
  const gzipFirst = score("gzip") > score("br")
  const best = gzipFirst ? "gzip" : "br"
  return score(best) > 0 ? best : undefined
}

function appendVary(reply: FastifyReply, value: string): void {
  const current = reply.getHeader("vary")
  const values = current === undefined ? [] : Array.isArray(current) ? current.map(String) : String(current).split(",")
  if (!values.some((v) => v.trim().toLowerCase() === value)) reply.header("vary", [...values.map((v) => v.trim()).filter(Boolean), value].join(", "))
}

/**
 * 接口响应压缩。只处理已缓冲的 JSON / 文本：按客户端声明压成 br 或 gzip，其余一律不碰。
 * 压缩在 zlib 线程池里做，不占事件循环；失败或压不小就按原样发送，不因压缩让请求出错。
 */
export function registerResponseCompression(app: FastifyInstance): void {
  app.addHook("onSend", async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload
    if (req.raw.method === "HEAD" || reply.statusCode === 206 || reply.getHeader("content-range") !== undefined) return payload
    if (reply.getHeader("content-encoding") !== undefined) return payload
    if (!COMPRESSIBLE.test(String(reply.getHeader("content-type") ?? ""))) return payload
    const encoding = pickEncoding(req.headers["accept-encoding"])
    if (encoding === undefined) return payload
    const body = typeof payload === "string" ? Buffer.from(payload) : payload
    if (body.length < MIN_BYTES) return payload
    const compressed = await (encoding === "br"
      ? brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
      : zip(body)).catch(() => undefined)
    if (compressed === undefined || compressed.length >= body.length) return payload
    // Fastify 会按新负载重算 content-length，这里只需要改编码声明。
    appendVary(reply, "accept-encoding")
    reply.header("content-encoding", encoding)
    return compressed
  })
}
