import { EventEmitter } from "node:events"
import { request as httpRequest } from "node:http"
import { request as httpsRequest, type RequestOptions } from "node:https"
import { DAEMON_MAX_FRAME_BYTES } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { DAEMON_POLL_PATH, FrameBuffer, POLL_WAIT_MS, splitBatch } from "../../smbot/src/agent/acp/poll-protocol.js"
import { agentFor } from "./http-update.js"
import type { ServerEndpoint, OpenSocketOptions } from "./transport.js"

// Preserve the paired authority, including a freshly pinned certificate.
// No redirects, plaintext outside loopback, or silent changes of trust mode.
export class PollClient extends EventEmitter {
  private readonly abort = new AbortController()
  private readonly buffer = new FrameBuffer()
  private readonly url: URL
  private readonly tls: RequestOptions = {}
  private sid?: string
  private sending = false
  private upstream = 0
  private downstream = 0
  readyState = 0
  get bufferedAmount() { return this.buffer.bytes }
  constructor(endpoint: ServerEndpoint, private options: OpenSocketOptions) {
    super()
    this.url = new URL(DAEMON_POLL_PATH, endpoint.url.replace(/^ws/, "http"))
    if (options.publicTls) {
      if (!endpoint.secure || options.pinnedCertPem) throw Error("invalid endpoint")
      this.tls = { rejectUnauthorized: true, minVersion: "TLSv1.2" }
    } else if (endpoint.secure) {
      if (!options.pinnedCertPem) throw Error("missing pin")
      this.tls = { ca: [options.pinnedCertPem], checkServerIdentity: () => undefined, rejectUnauthorized: true }
    } else if (!endpoint.loopback) throw Error("insecure endpoint")
    queueMicrotask(() => void this.start(endpoint).catch(() => this.terminate()))
  }

  private async start(endpoint: ServerEndpoint) {
    if (this.options.publicTls && !endpoint.loopback) this.tls.agent = await agentFor(this.url)
    if (this.abort.signal.aborted) return
    this.readyState = 1
    this.emit("open")
    // Consume only the hello here. Welcome handlers may synchronously enqueue
    // task snapshots and model hints while processing this response.
    await this.post("open", this.buffer.take(), 0)
    if (!this.sid || this.options.headers.Authorization?.startsWith("Pair ")) return this.terminate()
    this.pump()
    while (!this.abort.signal.aborted) await this.post("poll", "", ++this.downstream)
  }

  send(frame: string) {
    if (this.readyState !== 1) return
    try { this.buffer.push(frame) } catch { return this.terminate() }
    if (this.sid) this.pump()
  }
  private pump() {
    if (this.sending || !this.buffer.bytes || this.abort.signal.aborted) return
    this.sending = true
    void this.post("send", this.buffer.take(), ++this.upstream).then(() => {
      this.sending = false
      this.pump()
    }, () => this.terminate())
  }
  ping() { /* Successful polls are the heartbeat. */ }
  terminate(code = 1006) {
    if (this.abort.signal.aborted) return
    this.readyState = 3
    this.abort.abort()
    this.emit("close", code, Buffer.alloc(0))
  }

  private async post(phase: "open" | "send" | "poll", body: string, seq: number) {
    const request = this.url.protocol === "https:" ? httpsRequest : httpRequest
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(POLL_WAIT_MS + 10_000)])
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request(this.url, {
        ...this.tls, signal, method: "POST", headers: {
          ...this.options.headers, "content-type": "application/x-ndjson", "content-length": Buffer.byteLength(body),
          "x-smbot-phase": phase, "x-smbot-seq": seq, ...(this.sid ? { "x-smbot-session": this.sid } : {}),
        },
      }, resolve)
      req.on("error", reject)
      req.end(body)
    })
    if (res.statusCode === 410) {
      res.destroy()
      return this.terminate(Number(res.headers["x-smbot-close"]) || 1006)
    }
    if (res.statusCode !== (phase === "send" ? 204 : 200) ||
        (phase !== "send" && res.headers["content-type"] !== "application/x-ndjson")) {
      res.destroy()
      throw Error("poll rejected")
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of res) {
      size += chunk.length
      if (size > DAEMON_MAX_FRAME_BYTES) throw Error("response too large")
      chunks.push(chunk)
    }
    signal.throwIfAborted()
    if (phase === "send") return
    const sid = res.headers["x-smbot-session"]
    if (typeof sid !== "string" || !/^[a-f0-9-]{36}$/.test(sid) || (this.sid && sid !== this.sid))
      throw Error("wrong session")
    this.sid = sid
    this.emit("pong")
    if (!size && phase === "poll") return
    const data = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
    for (const line of splitBatch(data)) {
      if (this.abort.signal.aborted) return
      this.emit("message", Buffer.from(line))
    }
  }
}
