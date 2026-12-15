import type { FastifyRequest } from "fastify"

export function isSameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  if (typeof origin !== "string" || !req.headers.host) return false
  try {
    return origin === new URL(`${req.protocol}://${req.headers.host}`).origin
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
