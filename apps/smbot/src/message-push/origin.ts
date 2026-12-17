import type { FastifyRequest } from "fastify"

export function isSameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  if (typeof origin !== "string" || !req.headers.host) return false
  // 经 TLS 终止代理时按 x-forwarded-proto 还原协议（与 admin/auth 的同源判定一致），
  // 否则公网 HTTPS 部署下浏览器 Origin 为 https 而 req.protocol 为 http 会被误拒。
  const forwarded = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase()
  const protocol = forwarded === "https" || req.protocol === "https" ? "https" : "http"
  try {
    return origin === new URL(`${protocol}://${req.headers.host}`).origin
  } catch {
    return false
  }
}

export function isLoopbackHost(host: string): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host) || host === "::1"
}

export function isLocalRequest(req: FastifyRequest): boolean {
  const remote = req.socket.remoteAddress
  return (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1")
    && isLoopbackHost(req.headers.host ?? "")
}
