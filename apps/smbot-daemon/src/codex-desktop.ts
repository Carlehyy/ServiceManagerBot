import { changed, following, digestText, type SessionHead } from "./session-control.js"
import { execFile } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"
import { AcpError, ACP_MAX_REPLY_CHARS, appendUserDigest } from "../../smbot/src/agent/acp/stdio.js"
import type { CodexInputs, TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"
import { bundledCli as cli } from "./codex-bridge.js"
import { sharedCodexClient } from "./codex-shared.js"
import { codexInput, codexItem, verifyQuestionHistory, type CodexSummary } from "./codex-questions.js"
import { employeeDesktopMode } from "./background.js"

const exec = promisify(execFile)
const busy = () => new AcpError("codex_session_busy")
const uncertain = () => new AcpError("codex_desktop_pending", true)
type Params = Record<string, unknown>
export interface DesktopClient {
  shared?: true
  listen?: (handler:(method:string,params:unknown)=>void) => void
  call(method: string, params: Params): Promise<unknown>
  close(): void
}

// A CLI holding the same lock is insufficient. Accept the desktop or its local app-server only.
// Inspect open files without opening, rewriting or breaking the writer lock.
function desktopHome(threadId: string) {
  if (process.platform !== "darwin" || !z.uuid().safeParse(threadId).success) throw busy()
  return process.env.CODEX_HOME || join(homedir(), ".codex")
}

export async function codexDesktopConnected(): Promise<boolean> {
  if (process.platform !== "darwin") return false
  try {
    const home = process.env.CODEX_HOME || join(homedir(), ".codex")
    const socket = realpathSync(join(home, "app-server-control", "app-server-control.sock"))
    const stat = statSync(socket)
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return false
    const opts = { timeout: 2000, maxBuffer: 256 * 1024 }
    const listing = await exec("/usr/sbin/lsof", ["-nP", "-Fp", socket], opts)
    for (const line of listing.stdout.split("\n").slice(0, 16)) {
      if (!/^p\d+$/.test(line)) continue
      if ((await exec("/bin/ps", ["-p", line.slice(1), "-o", "comm="], opts)).stdout.trim() === cli) return true
    }
  } catch { /* No verified service. Do not cold-start it. */ }
  return false
}

export async function inspectWriter(threadId: string): Promise<"free" | "other" | { socket: string }> {
  const file = join(desktopHome(threadId), "thread-writer-locks", threadId + ".lock")
  if (!existsSync(file)) return "free"
  const opts = { timeout: 2000, maxBuffer: 256 * 1024 }
  const listing = await exec("/usr/sbin/lsof", ["-nP", "-Fp", file], opts).then(r => r.stdout, err => {
    if (err.code === 1 && !err.stdout && !err.stderr) return ""
    throw err
  })
  if (!listing) return "free"
  const pids = listing.split("\n").filter(line => line.startsWith("p"))
  if (pids.length !== 1 || !/^p\d+$/.test(pids[0]!)) return "other"
  const ps = async (pid: string, field: string) =>
    (await exec("/bin/ps", ["-p", pid, "-o", field], opts)).stdout.trim()
  const pid = pids[0]!.slice(1)
  const processInfo = /^(\d+)\s+(.+)$/.exec(await ps(pid, "ppid=,comm="))
  if (!processInfo || processInfo[2] !== cli) return "other"
  const control = join(desktopHome(threadId), "app-server-control", "app-server-control.sock")
  if (existsSync(control)) {
    const socket = realpathSync(control)
    const stat = statSync(socket)
    if (stat.isSocket() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)) {
      const sockets = await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", pid, "-U", "-Fn"], opts)
      if (sockets.stdout.split("\n").includes("n" + socket)) return { socket }
    }
  }
  return "other"
}

// Only the existing, verified service may receive a turn. Never start a reader,
// navigate the GUI or launch the application to resolve a writer conflict.
export async function readIdleDesktop(threadId: string) {
  if (employeeDesktopMode("codex") === "off" || !await codexDesktopConnected()) throw busy()
  return sharedCodexClient(join(desktopHome(threadId),"app-server-control","app-server-control.sock"))
}

export async function openSharedDesktop(threadId: string): Promise<DesktopClient> {
  if (employeeDesktopMode("codex") === "off") throw busy()
  const owner = await inspectWriter(threadId)
  if (typeof owner !== "object") throw busy()
  return sharedCodexClient(owner.socket)
}

// Only for an existing, locally recorded employee binding. The lock may go
// away while waiting. In that case resume through ACP without creating a fork.
export async function withEmployeeWriter(
  threadId: string, signal: AbortSignal, deadline: number,
  run: (open: (id: string) => Promise<DesktopClient>) => Promise<void>,
  inspect = inspectWriter, connect = sharedCodexClient,
) {
  const until = Math.min(deadline - 6000, Date.now() + 45000)
  for (let wait = 400; ; wait = Math.min(3000, wait * 2)) {
    signal.throwIfAborted()
    const writer = await inspect(threadId).catch(() => "other" as const)
    if (writer === "free") return false
    if (typeof writer === "object") {
      try {
        let first = true
        await run(async id => {
          const current = first ? writer : await inspect(id)
          first = false
          if (id !== threadId || typeof current !== "object") throw busy()
          return connect(current.socket)
        })
        return true
      } catch (e) {
        // A failed read after submission must never return to the send path.
        if (!(e instanceof AcpError) || e.accepted ||
            !["codex_session_busy", "codex_desktop_unavailable"].includes(e.code)) throw e
      }
    }
    // A different app-server can enqueue to the same SQLite store but cannot
    // attest to the live sandbox or approval policy. Never enqueue blindly.
    if (Date.now() + wait > until) throw new AcpError("codex_writer_timeout")
    await delay(wait, undefined, { signal })
  }
}

export const threadInfo = z.object({ thread: z.object({
  id: z.string(), cwd: z.string(), path: z.string().nullish(), model: z.string().nullable(), reasoningEffort: z.string().nullable(),
  status: z.object({ type: z.string(), activeFlags:z.array(z.string()).optional() }).optional(),
}) })
// thread/read omits live permissions. Only the already verified desktop
// writer may return these settings. Never supply resume overrides or history.
export const liveSettings = threadInfo.extend({
  cwd: z.string(), model: z.string(), reasoningEffort: z.string().nullable(),
  approvalPolicy: z.literal("never"), sandbox: z.object({ type: z.literal("dangerFullAccess") }),
  collaborationMode: z.object({
    mode: z.enum(["default", "plan"]),
    settings: z.object({ model: z.string(), reasoning_effort: z.string().nullable() }),
  }),
})

export const models = z.object({ data: z.array(z.object({
  model: z.string(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
})) })
export const queue = z.object({ data: z.array(z.unknown()).max(0), nextCursor: z.null() })
const added = z.object({ queuedSubmission: z.object({ id: z.uuid(), clientUserMessageId: z.string() }) })
const page = z.object({ nextCursor: z.string().nullish(), data: z.array(z.object({
  id: z.string(), status: z.string(), error: z.unknown().optional(), completedAt: z.number().nullish(),
  items: z.array(codexItem),
})) })

const itemBatch = z.object({
  data: z
    .array(z.object({ turnId: z.string(), item: codexItem }))
    .min(1)
    .max(64),
  nextCursor: z.string().min(1).nullish(),
})

// Summaries are a verified index, never the source of in-turn additions.
// Keep native IDs on the computer. A repeated string has a distinct item key.
async function readTurnInputs(client: DesktopClient, threadId: string, turn: CodexSummary, signal?: AbortSignal) {
  const items: z.infer<typeof codexItem>[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  let bytes = 0
  for (let i = 0; i < 64; i++) {
    signal?.throwIfAborted()
    const batch = itemBatch.parse(
      await client.call("thread/items/list", {
        threadId,
        turnId: turn.turn,
        limit: 64,
        sortDirection: "asc",
        deferImages: true,
        ...(cursor ? { cursor } : {}),
      }),
    )
    signal?.throwIfAborted()
    for (const entry of batch.data) {
      const item = entry.item
      if (entry.turnId !== turn.turn || !item.id || seen.has(item.id)) throw changed()
      seen.add(item.id)
      if (item.type === "userMessage" || item.type === "agentMessage") {
        bytes += Buffer.byteLength(JSON.stringify(item))
        if (bytes > 2 * 1024 * 1024) throw changed()
        items.push(item)
      }
    }
    if (!batch.nextCursor) {
      const user = codexInput(items, true)
      if (
        !turn.id ||
        !user ||
        user.id !== turn.id ||
        (user.client ?? null) !== (turn.client ?? null) ||
        digestText(user.text) !== turn.digest
      )
        throw changed()
      const inputs = [{ id: turn.id, text: user.text }, ...user.additions].map(({ id, text }) => ({
        key: digestText(JSON.stringify([threadId, turn.turn, id])),
        text,
      }))
      const answer = items
        .reverse()
        .find((item) => item.type === "agentMessage" && item.phase === "final_answer" && !item.delivery)
      return { inputs, preview: answer?.text?.trim() ? answer.text : undefined }
    }
    if (batch.nextCursor === cursor) throw changed()
    cursor = batch.nextCursor
  }
  throw changed()
}

async function activeInputs(
  client: DesktopClient,
  threadId: string,
  turn: z.infer<typeof page>["data"][number],
  signal?: AbortSignal,
) {
  const user = codexInput(turn.items, true)
  if (!user || turn.status !== "inProgress" || turn.error != null || !turn.id) throw changed()
  const detail = await readTurnInputs(
    client,
    threadId,
    { turn: turn.id, id: user.id, client: user.client, digest: digestText(user.text) },
    signal,
  )
  return { native: turn.id, ...detail }
}

export async function platformInputs(
  client: DesktopClient,
  threadId: string,
  expected: SessionHead,
  signal: AbortSignal,
) {
  const { data } = page.parse(
    await client.call("thread/turns/list", { threadId, limit: 1, itemsView: "summary", deferImages: true }),
  )
  const turn = data[0]
  if (!turn || turn.status !== "inProgress") return
  const user = codexInput(turn.items, true)
  if (!expected.client || user?.client !== expected.client || digestText(user.text) !== expected.digest) return
  const active = await activeInputs(client, threadId, turn, signal)
  return { ...active, inputs: active.inputs.slice(1), replyId: expected.client }
}

// The app-server pages newest first. Never infer ownership from the text of
// the last message alone, and never accept a truncated or looping cursor.
export async function desktopHistory(client: DesktopClient, threadId: string, previous: SessionHead, signal?: AbortSignal, requestId?: string, mirror = false, live = false, platform = true) {
  let active: z.infer<typeof page>["data"][number] | undefined
  const outcomes = new Map<string, "interrupted" | "failed">()
  const seen = new Set<string>()
  const summaries: CodexSummary[] = []
  const compactions = new Set<string>()
  const history: Parameters<typeof following>[1] = []
  let bytes = 0
  let cursor: string | undefined
  let latest: string | undefined
  for (let i = 0; i < 64; i++) {
    signal?.throwIfAborted()
    const { data, nextCursor } = page.parse(await client.call("thread/turns/list", {
      threadId, limit: 64, itemsView: "summary", deferImages: true, ...(cursor ? { cursor } : {}),
    }))
    if (!data.length || data.length > 64) throw changed()
    // Summary pages hide contextCompaction. Only skip an empty turn if the
    // same native turn consists solely of a successfully completed compact.
    const full = data.some(t => !t.items.length) ? page.parse(await client.call("thread/turns/list", {
      threadId, limit: 64, itemsView: "full", deferImages: true, ...(cursor ? { cursor } : {}),
    })).data : undefined
    for (const [offset, turn] of data.entries()) {
      if (!turn.id || seen.has(turn.id)) throw changed()
      seen.add(turn.id)
      if (requestId && turn.items.some(i => i.type === "userMessage" && i.clientId === requestId)) throw uncertain()
      if (live && mirror && seen.size === 1 && turn.status === "inProgress" && !turn.error) {
        active = turn
        continue
      }
      if (live && (turn.status === "interrupted" || turn.status === "failed") && turn.completedAt != null)
        outcomes.set(turn.id, turn.status)
      else if (turn.status !== "completed" || turn.error != null) throw changed()
      latest ??= turn.id
      const detail = turn.items.length ? turn : full?.[offset]
      if (detail?.id === turn.id && detail.status === "completed" && detail.error == null &&
          detail.items.length === 1 && detail.items[0]?.type === "contextCompaction") {
        compactions.add(turn.id)
        continue
      }
      const user = codexInput(turn.items, live)
      if (!user) throw changed()
      const { text } = user
      const digest = digestText(text)
      if (mirror) {
        const finals = turn.items.filter(i => i.type === "agentMessage" && i.phase === "final_answer" && !i.delivery)
        const answer = outcomes.has(turn.id) ? (turn.status === "failed" ? "原生任务失败" : "原生任务已中断") :
          finals.length === 1 ? finals[0]?.text : undefined
        bytes += text.length + (answer?.length ?? 0)
        if (bytes > 8*1024*1024) throw changed()
        history.push({question:text,answer,client:user.client})
      }
      if (!mirror && !summaries.length && (previous.digest !== digest || previous.client && user.client !== previous.client)) throw changed()
      summaries.push({ turn: turn.id, id: user.id, client: user.client, digest })
    }
    if (!nextCursor) {
      if (!summaries.length) throw changed()
      const chain = summaries.reverse().reduce((prefix, item) => appendUserDigest(prefix, item.digest), "")
      if (mirror) {
        const delta = following(previous, history.reverse())
        if (!live) return { latest, chain, summaries, delta }
        let prefix = ""
        const index = summaries.findIndex((item) => (prefix = appendUserDigest(prefix, item.digest)) === previous.chain)
        const anchor = summaries[index]
        if (!anchor) throw changed()
        const proofs: { turn: string; digest: string }[] = []
        let settled: { replyId: string; inputs: CodexInputs } | undefined
        // The web turn is already committed. Its summary can omit every steer,
        // even when the last digest and the stored client ID still match.
        if (platform && previous.client && z.uuid().safeParse(previous.client).success) {
          const additions = (await readTurnInputs(client, threadId, anchor, signal)).inputs.slice(1)
          proofs.push({ turn: anchor.turn, digest: digestText(JSON.stringify(additions)) })
          if (additions.length) settled = { replyId: previous.client, inputs: additions }
        }
        if (delta) {
          const next = summaries[index + 1]!
          const additions = (await readTurnInputs(client, threadId, next, signal)).inputs.slice(1)
          proofs.push({ turn: next.turn, digest: digestText(JSON.stringify(additions)) })
          if (additions.length) delta.additions = additions
          const outcome = outcomes.get(next.turn)
          if (outcome) delta.outcome = outcome
        }
        const current = !delta && active ? await activeInputs(client, threadId, active, signal) : undefined
        return { latest, chain, summaries, delta, settled, proofs, live: current }
      }
      if (previous.event || previous.chain && chain !== previous.chain) throw changed()
      return { latest, chain, summaries, compactions, paused: !!latest && outcomes.has(latest) }
    }
    cursor = nextCursor
  }
  throw changed()
}

// Called only after ACP has loaded the exact bound session. The existing
// Mac service is a read-only witness here, never a second writer.
export async function verifyCodexReplay(
  open: (id: string) => Promise<DesktopClient>, threadId: string, cwd: string, previous: SessionHead,
  replay: { digest?: string, chain: string }, signal: AbortSignal,
  knownInputs?: (turn: string, digest: string) => boolean,
) {
  if (!previous.chain || previous.event) throw changed()
  const client = await open(threadId)
  try {
    const { thread } = threadInfo.parse(await client.call("thread/read", { threadId }))
    if (thread.id !== threadId || thread.cwd !== cwd || thread.path?.includes("/archived_sessions/") ||
        (thread.status?.type !== "idle" && thread.status?.type !== "notLoaded")) throw changed()
    queue.parse(await client.call("thread/queue/list", { threadId, limit: 1 }))
    const { summaries, compactions } = await desktopHistory(client, threadId, previous, signal)
    await verifyQuestionHistory(client, threadId, summaries, signal, replay, compactions, knownInputs)
  } finally { client.close() }
}

// Recovery is read-only. Never spawn a writer, change settings or infer success
// from the last visible assistant message alone.
export async function recoverDesktopResult(
  client: DesktopClient, threadId: string, expected: SessionHead, cwdHash: string,
  selection: { model: string; thought?: string }, signal: AbortSignal,
) {
  if (!client.shared || !expected.client || !expected.chain) throw uncertain()
  const verify = async () => {
    signal.throwIfAborted()
    const { thread } = threadInfo.parse(await client.call("thread/read", { threadId }))
    if (thread.id !== threadId || digestText(thread.cwd) !== cwdHash ||
        thread.path?.includes("/archived_sessions/") || thread.model !== selection.model ||
        (thread.reasoningEffort ?? undefined) !== selection.thought) throw uncertain()
    return thread
  }
  await verify()
  const { data } = page.parse(await client.call("thread/turns/list", {
    threadId, limit: 1, itemsView: "summary", deferImages: true,
  }))
  const turn = data[0]
  if (!turn || data.length !== 1 || turn.error != null) throw uncertain()
  const user = codexInput(turn.items)
  if (!user || user.client !== expected.client || digestText(user.text) !== expected.digest) throw uncertain()
  if (turn.status === "inProgress" && turn.completedAt == null) return
  if (turn.status !== "completed") throw uncertain()
  const finals = turn.items.filter(i => i.type === "agentMessage" && i.phase === "final_answer" && i.delivery == null)
  const text = finals[0]?.text
  if (finals.length !== 1 || !text?.trim() || text.length > ACP_MAX_REPLY_CHARS) throw uncertain()
  const history = await desktopHistory(client, threadId, expected, signal)
  if (history.latest !== turn.id || (await verify()).status?.type !== "idle") throw uncertain()
  queue.parse(await client.call("thread/queue/list", { threadId, limit: 1 }))
  signal.throwIfAborted()
  return text
}

export async function desktopTurn(
  open: (thread: string) => Promise<DesktopClient>, threadId: string, frame: TurnStart, signal: AbortSignal, authorize: () => void,
  onSubmitting?: (model: string | null, thought: string | null, prefix: string) => void,
  prepareDelivery?: () => Promise<void>,
  previous?: SessionHead,
  onActivity?: () => void,
  onCommand?: (running: boolean) => void,
) {
  let client: DesktopClient | undefined
  let submitted = false, queuedId: string | undefined
  try {
    signal.throwIfAborted()
    client = await open(threadId)
    const config = frame.employee ? {} : JSON.parse(process.env.CODEX_CONFIG || "{}")
    const model = frame.model || config.model
    const effort = frame.thought || config.model_reasoning_effort
    const verify = async () => {
      const { thread } = threadInfo.parse(await client!.call("thread/read", { threadId }))
      if (thread.id !== threadId || thread.cwd !== frame.cwd || thread.path?.includes("/archived_sessions/"))
        throw new AcpError("session_restore_failed")
      if (model && thread.model !== model) throw new AcpError("codex_desktop_settings")
      if (thread.status?.type !== "idle") throw busy()
      return thread
    }
    async function verifyEmployee(thread: z.infer<typeof threadInfo>["thread"], finished = false) {
      if (!frame.employee) return
      if (!client?.shared) throw new AcpError("employee_mode_unavailable")
      const live = liveSettings.safeParse(await client.call("thread/resume", { threadId, excludeTurns:true }))
      if (!live.success) throw new AcpError("employee_mode_unavailable")
      const state = live.data
      if (state.thread.id !== threadId || state.cwd !== frame.cwd || state.thread.cwd !== frame.cwd ||
          !(state.thread.status?.type === "idle" || (finished && state.thread.status?.type === "active")) ||
          state.thread.path?.includes("/archived_sessions/")) throw busy()
      const settings = state.collaborationMode.settings
      if (settings.model !== thread.model || settings.reasoning_effort !== thread.reasoningEffort ||
          state.model !== thread.model || state.thread.model !== thread.model ||
          state.reasoningEffort !== thread.reasoningEffort || state.thread.reasoningEffort !== thread.reasoningEffort)
        throw new AcpError("codex_desktop_settings")
      if (state.collaborationMode.mode !== (frame.planOnly ? "plan" : "default"))
        throw new AcpError("employee_plan_unavailable")
    }
    const thread = await verify()
    await verifyEmployee(thread)
    const emptyQueue = async () => queue.parse(await client!.call("thread/queue/list", { threadId, limit: 1 }))
    await emptyQueue()
    let baseline: string | undefined
    let paused = false
    let sampled = false
    let prefix = ""
    const recent = async () => {
      if (!submitted && previous) {
        const history = await desktopHistory(client!, threadId, previous, signal, frame.id, false, !!frame.codexLive)
        if (sampled && (baseline !== history.latest || prefix !== history.chain)) throw changed()
        baseline = history.latest
        paused = !!history.paused
        prefix = history.chain
        sampled = true
        return []
      }
      let cursor: string | undefined
      // Once submitted, stop at the last pre-existing turn, even if the owner
      // has since sent several unrelated messages. Never match on text alone.
      for (let i = 0; i < 16; i++) {
        const { data, nextCursor } = page.parse(await client!.call("thread/turns/list", {
          threadId, limit: 8, itemsView: "summary", deferImages: true, ...(cursor ? { cursor } : {}),
        }))
        if (!submitted) {
          if (sampled && baseline !== data[0]?.id) throw new AcpError("desktop_history_changed")
          baseline = data[0]?.id
          sampled = true
        }
        const matches = data.filter(t => t.items.some(item => item.type === "userMessage" && item.clientId === frame.id))
        if (submitted && matches.length === 1) {
          // Newer replies are unrelated. The immediate predecessor must still
          // be the one verified before submission, even at a page boundary.
          let older = data[data.indexOf(matches[0]!) + 1]
          if (!older && nextCursor) {
            const next = page.parse(await client!.call("thread/turns/list", {
              threadId, limit: 1, itemsView: "summary", deferImages: true, cursor: nextCursor,
            }))
            older = next.data[0]
          }
          if (older?.id !== baseline) throw uncertain()
        }
        if (!submitted || matches.length || !nextCursor || data.some(t => t.id === baseline)) return matches
        cursor = nextCursor
      }
      throw uncertain()
    }
    if ((await recent()).length) throw uncertain()
    const preflight = () => {
      signal.throwIfAborted()
      if (frame.deadline - Date.now() < 5000) throw busy()
      authorize()
    }
    if (effort && thread.reasoningEffort !== effort) {
      const settings = () => new AcpError("codex_desktop_settings")
      if (frame.employee || frame.syncedSettings || !client.shared || !frame.codexOwner || !frame.thought || !thread.model || thread.status?.type !== "idle")
        throw settings()
      const { data } = models.parse(await client.call("model/list", { limit: 100, includeHidden: true }))
      if (!data.some(m => m.model === thread.model && m.supportedReasoningEfforts.some(e => e.reasoningEffort === effort)))
        throw settings()
      const before = await verify()
      if (before.status?.type !== "idle" || before.model !== thread.model || before.reasoningEffort !== thread.reasoningEffort)
        throw settings()
      await emptyQueue()
      preflight()
      await client.call("thread/settings/update", { threadId, effort })
      const after = await verify()
      if (after.status?.type !== "idle" || after.model !== thread.model || after.reasoningEffort !== effort) throw settings()
      await emptyQueue()
    }
    // Snapshot only after the previous desktop task has finished. Recheck
    // readiness after the potentially slow scan, before adding any message.
    await prepareDelivery?.()
    const latest = await verify()
    if (latest.model !== thread.model || latest.reasoningEffort !== (effort || thread.reasoningEffort))
      throw new AcpError("codex_desktop_settings")
    await verifyEmployee(latest)
    // "idle" can become true again after an entire local turn during the scan.
    if ((await recent()).length) throw uncertain()
    await emptyQueue()
    preflight()
    onSubmitting?.(latest.model, latest.reasoningEffort, prefix)
    signal.throwIfAborted()
    submitted = true
    let reconnects = 0
    const reconnect = async () => {
      if (!frame.employee || ++reconnects > 2) throw uncertain()
      signal.throwIfAborted()
      authorize()
      client?.close()
      client = await open(threadId)
      if (!client.shared) throw uncertain()
    }
    let receipt
    try {
      // Codex suspends automatic queue consumption after an interruption.
      // Start the next explicit prompt on the verified idle writer, once.
      receipt = await client.call(paused ? "turn/start" : "thread/queue/add", {
        threadId, clientUserMessageId: frame.id, input: [{ type: "text", text: frame.text }],
      })
    } catch {
      // Missing acknowledgement is not proof of non-delivery. Read only.
      await reconnect()
    }
    const started = paused && receipt !== undefined
      ? z.object({turn:z.object({id:z.string().min(1)})}).parse(receipt).turn.id : undefined
    if (!paused && receipt !== undefined) {
      const { queuedSubmission } = added.parse(receipt)
      if (queuedSubmission.clientUserMessageId !== frame.id) throw uncertain()
      queuedId = queuedSubmission.id
    }
    let checkQueueAt = Date.now() + 45_000
    let missingSince: number | undefined
    let turnId: string | undefined
    let itemCount = 0, textLength = 0, completed = 0
    for (;;) {
      signal.throwIfAborted()
      const matches = await recent().catch(async e => {
        if (e instanceof AcpError && e.accepted) throw e
        await reconnect()
        return recent()
      })
      signal.throwIfAborted()
      if (matches.length > 1) throw uncertain()
      const turn = matches[0]
      if (turn) {
        queuedId = undefined
        const user = codexInput(turn.items, frame.codexLive)
        if ((started && turn.id !== started) || (turnId && turn.id !== turnId) || user?.client !== frame.id || user.text !== frame.text)
          throw uncertain()
        turnId = turn.id
        if (frame.codexLive && frame.employee && turn.completedAt != null &&
            (turn.status === "interrupted" || turn.status === "failed")) {
          await verifyEmployee(latest,true)
          authorize()
          throw new AcpError(turn.status === "interrupted" ? "codex_live_interrupted" : "codex_live_failed", true)
        }
        if (turn.error != null || turn.status === "failed" || (turn.status === "interrupted" && turn.completedAt != null))
          throw new AcpError("incomplete", true)
        // Another reader can see "interrupted" while the desktop is still finalizing.
        // Only a persisted terminal item can precede the turn-level completion event.
        const last = turn.items.at(-1)
        onCommand?.(turn.status === "inProgress" && turn.completedAt == null &&
          turn.items.some(i => i.type === "commandExecution" && i.status === "inProgress" && i.completedAtMs == null))
        if (onActivity) {
          // Polling a desktop thread can return the same partial turn for hours.
          // Only count progress in the submission whose identity we just verified.
          const length = last?.text?.length ?? 0
          const count = turn.items.filter(i => i.completedAtMs != null).length
          if (turn.items.length > itemCount || count > completed ||
              (turn.items.length === itemCount && length > textLength)) {
            onActivity()
            textLength = turn.items.length > itemCount ? length : Math.max(textLength, length)
            itemCount = Math.max(itemCount, turn.items.length)
            completed = Math.max(completed, count)
          }
        }
        const final = (turn.status === "interrupted" || turn.status === "inProgress") &&
          last?.type === "agentMessage" && last.phase === "final_answer" && last.delivery == null && last.completedAtMs != null
        if (turn.status === "completed" || (final && !frame.codexLive)) {
          const replies = turn.items.filter(i => i.type === "agentMessage" && i.delivery == null).reverse()
          const text = (replies.find(i => i.phase === "final_answer") ?? replies.find(i => !i.phase))?.text
          if (!text?.trim() || text.length > ACP_MAX_REPLY_CHARS) throw uncertain()
          if (frame.employee) {
            try {
              await verifyEmployee(latest, true)
              authorize()
            } catch { throw new AcpError("codex_desktop_changed", true) }
          }
          return text
        }
      } else if (turnId) throw uncertain()
      else if (Date.now() >= checkQueueAt) {
        // The previous answer may already be visible while its turn still holds the queue.
        const { data } = z.object({ data: z.array(added.shape.queuedSubmission) })
          .parse(await client.call("thread/queue/list", { threadId, limit: 8 }))
        // Removal from the queue and visibility in history are not atomic across readers.
        if (data.some(item => (!queuedId || item.id === queuedId) && item.clientUserMessageId === frame.id)) {
          missingSince = undefined
          checkQueueAt = Date.now() + 15_000
        } else {
          missingSince ??= Date.now()
          if (Date.now() - missingSince >= 5000) throw uncertain()
        }
      }
      await delay(800 + Math.random() * 400, undefined, { signal })
    }
  } catch (err) {
    if (err instanceof AcpError && (err.accepted || !submitted)) throw err
    if (submitted) throw uncertain()
    throw busy()
  } finally {
    // Never interrupt the desktop's active turn or remove an unrelated submission.
    if (queuedId && client) await client.call("thread/queue/delete", { threadId, queuedSubmissionId: queuedId }).catch(() => {})
    client?.close()
  }
}
