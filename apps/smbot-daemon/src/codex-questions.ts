import { z } from "zod"
import { ACP_ELICITATION_MAX_CONTENT_BYTES, ACP_ELICITATION_MAX_FIELDS, appendUserDigest } from "../../smbot/src/agent/acp/stdio.js"
import type { DesktopClient } from "./codex-desktop.js"
import { changed, digestText } from "./session-control.js"

export const codexItem = z.object({
  type: z.string(), id: z.string().optional(), clientId: z.string().nullish(),
  phase: z.string().nullish(), status: z.unknown().optional(),
  completedAtMs: z.number().nullish(), delivery: z.string().nullish(),
  content: z.unknown().optional(), text: z.string().optional(), questions: z.unknown().optional(),
})
type Item = z.infer<typeof codexItem>
const input = z.tuple([z.object({ type: z.literal("text"), text: z.string().min(1) })])
const questions = z.array(z.object({ title: z.string().min(1) })).min(1).max(ACP_ELICITATION_MAX_FIELDS)
const questionRef = z.tuple([z.literal("request_user_input_async"), z.string().min(1), z.int().nonnegative()])
const clientId = z.uuid()
const replies = z.array(z.strictObject({
  answer: z.string().min(1).max(ACP_ELICITATION_MAX_CONTENT_BYTES),
  question: z.string(), questionItemId: z.string().max(512),
})).min(1).max(ACP_ELICITATION_MAX_FIELDS)
const start = "<send_user_message_question_reply>\n"
const end = "\n</send_user_message_question_reply>"

// ACP v1 renders a native async answer as a quoted user message. Match the
// structured link first. Quoted text, even an exact copy, is never evidence.
function renderReply(text: string, pending: Map<string, string[]>) {
  if (!text.startsWith(start) || !text.endsWith(end)) return
  try {
    const body = text.slice(start.length, -end.length)
    const parts = replies.parse(JSON.parse(body))
    if (JSON.stringify(parts) !== body) return
    const [, id] = questionRef.parse(JSON.parse(parts[0]!.questionItemId))
    const titles = pending.get(id)
    if (!titles) return
    let last = -1
    for (const part of parts) {
      const [, group, index] = questionRef.parse(JSON.parse(part.questionItemId))
      if (group !== id || index <= last || part.question !== titles[index] ||
          part.questionItemId !== JSON.stringify(["request_user_input_async", id, index])) return
      last = index
    }
    pending.delete(id)
    return parts.map(p => "> " + p.question + "\n\n" + p.answer).join("\n\n")
  } catch { return }
}

// Only a verified shared turn may include plain text after the original.
// Async replies always require a preceding linked question in this turn.
export function codexInput(items: Item[], acceptSteers = false) {
  const first = items.findIndex(item => item.type === "userMessage")
  const original = items[first]
  if (!original) return
  const text = input.safeParse(original.content).data?.[0].text
  if (!text) return
  const result = { text, client: original.clientId, id: original.id, rendered: [text], additions: [] as { id: string; text: string }[] }
  if (items.findIndex((item, i) => i > first && item.type === "userMessage") === -1) return result
  if (!original.id) return
  const pending = new Map<string, string[]>()
  const ids = new Set([original.id])
  const clients = new Set([original.clientId])
  for (const item of items.slice(first + 1)) {
    if (item.type !== "userMessage" && !(item.type === "agentMessage" && item.delivery === "async" && item.questions)) continue
    if (!item.id || ids.has(item.id)) return
    ids.add(item.id)
    if (item.type === "agentMessage") {
      const form = questions.safeParse(item.questions)
      if (form.success) pending.set(item.id, form.data.map(q => Array.from(q.title).slice(0, 512).join("").replace(/[\r\n]/g, " ")))
      continue
    }
    const body = input.safeParse(item.content).data?.[0].text
    if (!body) return
    const receipt = body.trimStart().startsWith("<send_user_message_question_reply>")
    if (item.clientId != null || receipt || !acceptSteers) {
      if (!clientId.safeParse(item.clientId).success || clients.has(item.clientId)) return
      clients.add(item.clientId)
    }
    if (acceptSteers && !receipt) {
      result.additions.push({ id: item.id, text: body })
      result.rendered.push(body)
    } else {
      const reply = renderReply(body, pending)
      if (!reply) return
      result.rendered.push(reply)
    }
  }
  return result
}

export type CodexSummary = { turn: string, digest: string, client?: string | null, id?: string }
const itemPage = z.object({
  data: z.array(z.object({ turnId: z.string().min(1), item: codexItem })).min(1).max(32),
  nextCursor: z.string().min(1).nullish(),
})

// The summary can omit all in-turn inputs except the original. Only on a
// mismatch, compare the complete native item sequence with BOTH the verified
// summaries and the exact replay seen during session/load. Keep no body on disk.
export async function verifyQuestionHistory(
  client: DesktopClient, threadId: string, summaries: CodexSummary[], signal: AbortSignal,
  replay?: { digest?: string, chain: string }, compactions?: ReadonlySet<string>,
  knownInputs?: (turn: string, digest: string) => boolean,
  alignmentOnly = false,
) {
  let cursor: string | undefined, index = 0, chain = "", digest = "", receipts = 0, bytes = 0
  const seen = new Set<string>()
  const cursors = new Set<string>()
  const items: Item[] = []
  function finishTurn() {
    const expected = summaries[index++]
    const user = codexInput(items, !!knownInputs)
    if (!expected || !user || !expected.id || user.id !== expected.id || (user.client ?? null) !== (expected.client ?? null) ||
        digestText(user.text) !== expected.digest) throw changed()
    if (knownInputs) {
      const additions = user.additions.map(({id,text}) => ({
        key: digestText(JSON.stringify([threadId,expected.turn,id])), text,
      }))
      if (!knownInputs(expected.turn, digestText(JSON.stringify(additions)))) throw changed()
    }
    for (const text of user.rendered) {
      digest = digestText(text)
      chain = appendUserDigest(chain, digest)
    }
    receipts += user.rendered.length - 1
    items.length = 0
    return user.rendered.length > 1
  }
  for (let i = 0; i < 128; i++) {
    signal.throwIfAborted()
    const page = itemPage.parse(await client.call("thread/items/list", {
      threadId, limit: 32, sortDirection: "asc", ...(cursor ? { cursor } : {}),
    }))
    signal.throwIfAborted()
    for (const { turnId, item } of page.data) {
      if (compactions?.has(turnId) && item.type === "contextCompaction") continue
      if (summaries[index]?.turn !== turnId) finishTurn()
      if (summaries[index]?.turn !== turnId || !item.id || seen.has(item.id)) throw changed()
      seen.add(item.id)
      if (item.type === "userMessage" || (item.type === "agentMessage" && item.delivery === "async" && item.questions)) {
        bytes += Buffer.byteLength(JSON.stringify(item))
        if (bytes > 8 * 1024 * 1024) throw changed()
        items.push(item)
      }
    }
    if (!page.nextCursor) {
      const lastHasReceipt = finishTurn()
      // In an alignment probe even a single unrecognized in-turn input must
      // fail the check. An ordinary history with no form replies is valid.
      if (alignmentOnly && !replay && !knownInputs && index === summaries.length) return
      if (index !== summaries.length || !receipts ||
          (replay ? digest !== replay.digest || chain !== replay.chain : !lastHasReceipt)) throw changed()
      return
    }
    if (cursors.has(page.nextCursor)) throw changed()
    cursor = page.nextCursor
    cursors.add(cursor)
  }
  throw changed()
}
