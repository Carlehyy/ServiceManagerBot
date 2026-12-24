import WebSocket from "ws"
import { z } from "zod"

export const snowflake = z.string().regex(/^[1-9]\d{14,19}$/)
const ready = z.object({
  user: z.object({ id: snowflake, bot: z.literal(true) }),
  session_id: z.string().min(1).max(512),
  // Never forward credentials to an arbitrary resume URL.
  resume_gateway_url: z.string().regex(/^wss:\/\/gateway(?:-[a-z0-9-]+)?\.discord\.gg\/?$/),
})
const packet = z.object({ op: z.int(), t: z.string().nullish(), s: z.int().nonnegative().nullish(), d: z.unknown() })
const intents = (1 << 9) | (1 << 12) // GUILD_MESSAGES and DIRECT_MESSAGES
export type Session = { ready?: z.infer<typeof ready>; sequence?: number }

export interface Listener {
  connected(): void
  message(botId: string, data: unknown): void
}

// One socket per attempt. A probe ends at READY, without consuming any messages.
export function connectDiscord(secret: string, signal: AbortSignal, session: Session, listener?: Listener) {
  return new Promise<number>((resolve, reject) => {
    signal.throwIfAborted()
    const url = new URL(session.ready?.resume_gateway_url ?? "wss://gateway.discord.gg")
    url.search = "v=10&encoding=json"
    const socket = new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false })
    let heartbeat: NodeJS.Timeout | undefined
    let awaitingAck = false
    let online = false
    let done = false
    const timeout = setTimeout(() => finish(), 20_000)
    const stop = () => finish()
    function finish(code = 1006) {
      if (done) return
      done = true
      clearTimeout(timeout)
      clearTimeout(heartbeat)
      signal.removeEventListener("abort", stop)
      socket.terminate()
      if (!listener && !online) reject(new Error("Discord login failed"))
      else resolve(code)
    }
    function send(op: number, d: unknown) {
      if (done || socket.readyState !== WebSocket.OPEN) return
      socket.send(JSON.stringify({ op, d }))
    }
    function beat() {
      awaitingAck = true
      send(1, session.sequence ?? null)
    }
    function hello(interval: number) {
      if (heartbeat || !Number.isSafeInteger(interval) || interval < 1000 || interval > 120_000) return finish()
      const tick = () => {
        if (awaitingAck) return finish()
        beat()
        heartbeat = setTimeout(tick, interval)
      }
      heartbeat = setTimeout(tick, Math.random() * interval)
      if (session.ready) {
        send(6, { token: secret, session_id: session.ready.session_id, seq: session.sequence })
      } else {
        send(2, { token: secret, intents, properties: { os: process.platform, browser: "smbot", device: "smbot" } })
      }
    }
    signal.addEventListener("abort", stop, { once: true })
    socket.on("error", stop)
    socket.once("close", finish)
    socket.on("message", raw => {
      if (done) return
      try {
        const { op, t, s, d } = packet.parse(JSON.parse(raw.toString()))
        if (op === 10) return hello(z.object({ heartbeat_interval: z.number() }).parse(d).heartbeat_interval)
        if (op === 11) { awaitingAck = false; return }
        if (op === 1) return beat()
        if (op === 7) return finish()
        if (op === 9) return finish(d === true ? 1006 : 4009)
        if (op !== 0 || !heartbeat || s == null) return
        if (t === "READY") session.ready = ready.parse(d)
        if (!session.ready) return
        session.sequence = s
        if (t === "READY" || t === "RESUMED") {
          online = true
          clearTimeout(timeout)
          if (!listener) return finish(1000)
          listener.connected()
        }
        // A resume can replay missed messages before RESUMED.
        if (t === "MESSAGE_CREATE") listener?.message(session.ready.user.id, d)
      } catch { finish() }
    })
  })
}
