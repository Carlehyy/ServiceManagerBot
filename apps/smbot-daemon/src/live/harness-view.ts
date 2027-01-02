import { createHash } from "node:crypto"
import type { DesktopDelta, SessionHead } from "../session-control.js"
import type { CodexInputs } from "../../../smbot/src/agent/acp/turn-protocol.js"

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex")
}
export type NativeView = {
  settled?: CodexInputs
  delta?: DesktopDelta
  live?: {
    id: string
    inputs: CodexInputs
    pending?: CodexInputs
    paused?: true
    preview?: string
    reason?: "approval" | "input"
  }
  request?: string
}
export type Entry = { type: string; seq: number; data: any }

export function visibleInput(id: string, message: any, seq?: number) {
  const block = message?.content?.[0]
  if (
    message?.source?.kind !== "user" ||
    message.content?.length !== 1 ||
    block?.type !== "text" ||
    typeof block.text !== "string" ||
    !block.text.trim() ||
    block.text.length > 65536 ||
    (typeof message.id !== "string" && seq === undefined)
  )
    throw Error()
  return { key: digest(JSON.stringify([id, message.id ?? seq])), text: block.text as string }
}

// Use the same projection on the attached Agent and the closed session log.
// A snapshot may cross multiple turns. Never return anything past the first unacknowledged one.
export function harnessView(id: string, events: Iterable<Entry>, head?: SessionHead): NativeView {
  if (head && !head.event) throw Error()
  let found = !head,
    seq = 0,
    turn: number | undefined,
    cursor = "",
    answer = "",
    key = ""
  let inputs: CodexInputs = [],
    request: string | undefined
  const view: NativeView = {}
  for (const e of events) {
    if (e.seq !== seq++ || seq > 65536) throw Error()
    const d = e.data
    if (e.type === "turn/start" || e.type === "user/message") cursor = digest(JSON.stringify([id, e.seq, e.type, d]))
    if (e.type === "turn/start") {
      if (turn !== undefined || !Number.isSafeInteger(d.turn)) throw Error()
      turn = d.turn
      key = cursor
      request = undefined
      answer = ""
      inputs = []
    } else if (
      e.type === "user/message" &&
      !["runtime-context", "skill-catalog", "time-context"].includes(d.source?.kind)
    ) {
      if (turn === undefined || inputs.length >= 128) throw Error()
      if (!inputs.length && typeof d.source?.rpcId === "string") request = d.source.rpcId
      inputs.push(visibleInput(id, d, e.seq))
    } else if (e.type === "step/start") answer = ""
    else if (e.type === "assistant/message") {
      if (!inputs.length || d.turn !== turn || d.message?.role !== "assistant") throw Error()
      const blocks = d.message.content.filter((b: { type: string }) => b.type !== "reasoning")
      answer =
        blocks.length === 1 &&
        blocks[0].type === "text" &&
        Number.isSafeInteger(d.step) &&
        typeof blocks[0].text === "string"
          ? blocks[0].text
          : ""
    } else if (e.type === "turn/end") {
      const question = inputs[0]?.text
      if (turn === undefined || d.turn !== turn || !question) throw Error()
      const kind = d.reason?.kind
      const outcome = kind === "aborted" ? "interrupted" : kind === "error" ? "failed" : undefined
      if (!outcome && (kind !== "completed" || !answer.trim() || answer.length > 65536)) throw Error()
      const next = { digest: digest(question), client: null, event: cursor }
      if (found) {
        view.delta = {
          question,
          answer: outcome ? (outcome === "interrupted" ? "已中断" : "本次回复未完成") : answer,
          ...(outcome ? { outcome } : {}),
          ...(inputs.length > 1 ? { additions: inputs.slice(1) } : {}),
          next,
        }
        return { ...view, request }
      }
      if (cursor === head!.event && next.digest === head!.digest) {
        if (head!.client) {
          if (head!.client !== request) throw Error()
          if (inputs.length > 1) view.settled = inputs.slice(1)
        }
        found = true
      }
      turn = undefined
    }
  }
  if (!found) throw Error()
  if (turn !== undefined) {
    if (!inputs.length) throw Error()
    view.live = { id: key, inputs, ...(answer.trim() ? { preview: answer } : {}) }
    view.request = request
  }
  return view
}
