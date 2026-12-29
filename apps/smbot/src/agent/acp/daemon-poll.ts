import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import type { ServerResponse } from "node:http"
import { DAEMON_CLOSE } from "./daemon-protocol.js"
import { FrameBuffer, POLL_WAIT_MS, splitBatch } from "./poll-protocol.js"

// One authenticated node, one in-flight downstream poll and one ordered
// upstream sequence. A socket replacement invalidates both sequences.
export class PollSession extends EventEmitter {
  readonly id = randomUUID()
  readyState = 1
  private readonly buffer = new FrameBuffer()
  private pending?: ServerResponse
  private timer?: NodeJS.Timeout
  private incoming = 0
  private outgoing = 0
  private acknowledged?: string
  private marker?: string
  private closedCode?: number
  get bufferedAmount() { return this.buffer.bytes }

  send(data: string) {
    if (this.readyState !== 1) throw Error("closed")
    try { this.buffer.push(data) }
    catch (e) { this.terminate(); throw e }
    if (this.pending) queueMicrotask(() => this.flush())
  }
  ping(marker?: string) {
    // A new poll acknowledges all data in the preceding response, including
    // an update chunk. A timer firing or a completed local write is not an ACK.
    if (marker) this.marker = marker
    this.flush()
  }
  private flush() {
    const res = this.pending
    if (!res) return
    this.pending = undefined
    clearTimeout(this.timer)
    if (this.closedCode) return this.finish(res)
    const body = this.buffer.take()
    if (!this.buffer.bytes) {
      this.acknowledged = this.marker
      this.marker = undefined
    }
    res.writeHead(200, { "content-type": "application/x-ndjson", "x-smbot-session": this.id })
    res.end(body)
  }
  private finish(res: ServerResponse) {
    res.writeHead(410, { "x-smbot-close": String(this.closedCode) }).end()
  }
  close(code: number, _reason?: string) {
    if (this.readyState !== 1) return
    this.readyState = 3
    this.closedCode = code
    this.flush()
    this.emit("close", code)
  }
  terminate() { this.close(DAEMON_CLOSE.BAD_FRAME) }

  open(hello: string, res: ServerResponse) {
    if (!this.closedCode) this.emit("message", Buffer.from(hello), false)
    if (this.closedCode) return this.finish(res)
    this.pending = res
    this.flush()
  }
  exchange(phase: string, seq: unknown, body: string, res: ServerResponse) {
    if (this.closedCode) return this.finish(res)
    if (phase === "send" && seq === String(this.incoming + 1) && body) {
      const batch = splitBatch(body)
      this.incoming++
      for (const data of batch) {
        this.emit("message", Buffer.from(data), false)
        if (this.closedCode) return this.finish(res)
      }
      return res.writeHead(204).end()
    }
    if (phase !== "poll" || body || this.pending || seq !== String(this.outgoing + 1))
      return res.writeHead(409).end()
    this.outgoing++
    this.emit("pong", Buffer.from(this.acknowledged ?? ""))
    this.acknowledged = undefined
    this.pending = res
    res.once("close", () => { if (this.pending === res) this.terminate() })
    if (this.buffer.bytes) this.flush()
    else this.timer = setTimeout(() => this.flush(), POLL_WAIT_MS).unref()
  }
}
