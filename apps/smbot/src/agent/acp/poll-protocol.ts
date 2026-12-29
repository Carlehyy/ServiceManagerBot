import { DAEMON_MAX_FRAME_BYTES } from "./daemon-protocol.js"

export const DAEMON_POLL_PATH = "/api/daemon/poll"
export const POLL_WAIT_MS = 15_000
export const MAX_BATCH_FRAMES = 64

// Wire format is newline-delimited JSON, including the original escaping.
// Transport failures discard the entire link. Only the turn journal replays.
export class FrameBuffer {
  private readonly frames: { data: string; bytes: number }[] = []
  bytes = 0
  push(data: string) {
    const bytes = Buffer.byteLength(data)
    if (!bytes || bytes > DAEMON_MAX_FRAME_BYTES || data.includes("\n") ||
        this.frames.length >= 512 || this.bytes + bytes > 2 * DAEMON_MAX_FRAME_BYTES)
      throw Error("frame buffer full")
    this.frames.push({ data, bytes })
    this.bytes += bytes
  }
  take() {
    const batch: string[] = []
    let size = 0
    while (this.frames.length && batch.length < MAX_BATCH_FRAMES) {
      const { data, bytes } = this.frames[0]!
      if (size + bytes > DAEMON_MAX_FRAME_BYTES) break
      this.frames.shift()
      size += bytes + 1
      this.bytes -= bytes
      batch.push(data)
    }
    return batch.join("\n")
  }
}

export function splitBatch(body: string) {
  const frames = body.split("\n", MAX_BATCH_FRAMES + 1)
  if (frames.length > MAX_BATCH_FRAMES || frames.includes("")) throw Error("bad batch")
  return frames
}
