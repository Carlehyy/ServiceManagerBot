import { DAEMON_MAX_FRAME_BYTES } from "./daemon-protocol.js"

export const DAEMON_POLL_PATH = "/api/daemon/poll"
export const POLL_WAIT_MS = 15_000
export const MAX_BATCH_FRAMES = 64

// Wire format is newline-delimited JSON, including the original escaping.
// Transport failures discard the entire link. Only the turn journal replays.
export class FrameBuffer {
  private readonly frames: { data: string; bytes: number; priority: boolean }[] = []
  private burst = 0
  bytes = 0
  push(data: string) {
    const bytes = Buffer.byteLength(data)
    if (!bytes || bytes > DAEMON_MAX_FRAME_BYTES || data.includes("\n") ||
        this.frames.length >= 512 || this.bytes + bytes > 2 * DAEMON_MAX_FRAME_BYTES)
      throw Error("frame buffer full")
    // Classify only our own serialized outbound envelopes. All turn commands
    // share one FIFO: sync/cancel must never overtake the corresponding start.
    // Keep RPC, stream and upgrade ordering intact. A bounded burst lets a
    // large data frame progress even under continuous control traffic.
    const priority = /^\{"t":"(?:welcome|hello|paired|turn\.(?:start|cancel|sync|ack|answer)|rpc\.(?:query|status))"/.test(data)
    this.frames.push({ data, bytes, priority })
    this.bytes += bytes
  }
  take() {
    const batch: string[] = []
    let size = 0
    while (this.frames.length && batch.length < MAX_BATCH_FRAMES) {
      const urgent = this.burst < 8 ? this.frames.findIndex(frame => frame.priority) : -1
      const index = Math.max(0, urgent)
      const { data, bytes, priority } = this.frames[index]!
      if (size + bytes > DAEMON_MAX_FRAME_BYTES) break
      this.frames.splice(index, 1)
      this.burst = priority ? this.burst + 1 : 0
      size += bytes + 1
      this.bytes -= bytes
      batch.push(data)
    }
    if (!this.frames.length) this.burst = 0
    return batch.join("\n")
  }
}

export function splitBatch(body: string) {
  const frames = body.split("\n", MAX_BATCH_FRAMES + 1)
  if (frames.length > MAX_BATCH_FRAMES || frames.includes("")) throw Error("bad batch")
  return frames
}
