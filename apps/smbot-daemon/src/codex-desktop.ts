import { execFile, spawn } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"
import { AcpError, ACP_MAX_FRAME_BYTES, ACP_MAX_REPLY_CHARS } from "../../smbot/src/agent/acp/stdio.js"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"
import { sharedCodexClient } from "./codex-shared.js"

const exec = promisify(execFile)
const app = "/Applications/ChatGPT.app/Contents/"
const cli = app + "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
const busy = () => new AcpError("codex_session_busy")
const uncertain = () => new AcpError("codex_desktop_pending", true)
type Params = Record<string, unknown>
export interface DesktopClient {
  shared?: true
  attach?(signal: AbortSignal, authorize: () => void): Promise<void>
  call(method: string, params: Params): Promise<unknown>
  close(): void
}

// A CLI holding the same lock is insufficient. Accept the desktop or its local app-server only.
// Inspect open files without opening, rewriting or breaking the writer lock.
function desktopHome(threadId: string) {
  if (process.platform !== "darwin" || !z.uuid().safeParse(threadId).success) throw busy()
  return process.env.CODEX_HOME || join(homedir(), ".codex")
}

async function inspectWriter(threadId: string): Promise<"free" | "desktop" | "other" | { socket: string }> {
  const file = join(desktopHome(threadId), "thread-writer-locks", threadId + ".lock")
  if (!existsSync(file)) return "free"
  const opts = { timeout: 2000, maxBuffer: 16384 }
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
  if (process.env.SMBOT_CODEX_DESKTOP === "1" && existsSync(control)) {
    const socket = realpathSync(control)
    const stat = statSync(socket)
    if (stat.isSocket() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)) {
      const sockets = await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", pid, "-U", "-Fn"], opts)
      if (sockets.stdout.split("\n").includes("n" + socket)) return { socket }
    }
  }
  return (await ps(processInfo[1]!, "comm=")).startsWith(app) ? "desktop" : "other"
}

async function writer(threadId: string) {
  const owner = await inspectWriter(threadId)
  return typeof owner === "object" ? "desktop" as const : owner
}

export async function openSharedDesktop(threadId: string) {
  const owner = await inspectWriter(threadId)
  if (typeof owner !== "object") throw busy()
  return sharedCodexClient(owner.socket)
}

export async function openMacDesktop(threadId: string): Promise<DesktopClient> {
  const owner = await inspectWriter(threadId)
  if (typeof owner === "object") return sharedCodexClient(owner.socket)
  if (owner !== "desktop") throw busy()
  return startReader(cli, desktopHome(threadId))
}

const unavailable = () => new AcpError("codex_desktop_unavailable")

// Serialize navigation only. Once a thread is attached, its execution never blocks another thread.
export function desktopNavigator(
  inspect: typeof writer,
  open: (id: string, signal: AbortSignal) => Promise<void>,
) {
  let tail = Promise.resolve()
  return async (id: string, signal: AbortSignal, authorize: () => void) => {
    if (!z.uuid().safeParse(id).success) throw unavailable()
    signal.throwIfAborted()
    if (await inspect(id) === "desktop") return
    const next = tail.then(async () => {
      signal.throwIfAborted()
      const current = await inspect(id)
      if (current === "desktop") return
      if (current !== "free") throw busy()
      signal.throwIfAborted()
      authorize()
      await open(id, signal)
      const until = Date.now() + 10000
      do {
        await delay(250, undefined, { signal })
        const status = await inspect(id)
        if (status === "desktop") return
        if (status === "other") throw busy()
      } while (Date.now() < until)
      throw unavailable()
    })
    tail = next.catch(() => {})
    return next
  }
}

const navigate = desktopNavigator(writer, async (id, signal) => {
  await exec("/usr/bin/open", ["-g", "-a", "/Applications/ChatGPT.app", "codex://threads/" + id], {
    timeout: 5000, maxBuffer: 16384, signal,
  })
})

export async function prepareMacDesktop(threadId: string): Promise<DesktopClient> {
  const home = desktopHome(threadId)
  if (home !== join(homedir(), ".codex")) throw unavailable()
  const client = await startReader(cli, home)
  client.attach = (signal, authorize) => navigate(threadId, signal, authorize)
  return client
}

// One bounded, sequential JSON-RPC channel per busy turn. Never send resume, turn/start or settings.
async function startReader(binary: string, home: string): Promise<DesktopClient> {
  const child = spawn(binary, ["app-server", "--stdio"], { cwd: home, stdio: ["pipe", "pipe", "ignore"] })
  let pending: { id: number; resolve: (result: unknown) => void; reject: () => void } | undefined
  let id = 0, closed = false, buffer = ""
  function close() {
    if (closed) return
    closed = true
    pending?.reject()
    pending = undefined
    child.stdin.destroy()
    child.kill()
    const timer = setTimeout(() => child.kill("SIGKILL"), 1500)
    timer.unref()
    child.once("close", () => clearTimeout(timer))
  }
  child.on("error", close).on("exit", close)
  child.stdin.on("error", close)
  child.stdout.on("error", close).setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk
    if (buffer.length > 4 * ACP_MAX_FRAME_BYTES) return close()
    let end: number
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      try {
        const message = JSON.parse(line)
        if (message.method || !pending || message.id !== pending.id) continue
        if (message.error || !("result" in message)) pending.reject()
        else pending.resolve(message.result)
        pending = undefined
      } catch { return close() }
    }
  })
  function call(method: string, params: Params) {
    return new Promise<unknown>((resolve, reject) => {
      if (closed || pending) return reject(busy())
      const timer = setTimeout(close, 5000)
      pending = {
        id: ++id,
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: () => { clearTimeout(timer); reject(busy()) },
      }
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n")
    })
  }
  try {
    await call("initialize", { clientInfo: { name: "smbot", version: "1" }, capabilities: { experimentalApi: true } })
    child.stdin.write('{"method":"initialized"}\n')
    return { call, close }
  } catch (err) { close(); throw err }
}

export const threadInfo = z.object({ thread: z.object({
  id: z.string(), cwd: z.string(), path: z.string().nullish(), model: z.string().nullable(), reasoningEffort: z.string().nullable(),
  status: z.object({ type: z.string() }).optional(),
}) })
export const models = z.object({ data: z.array(z.object({
  model: z.string(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
})) })
export const queue = z.object({ data: z.array(z.unknown()).max(0), nextCursor: z.null() })
const added = z.object({ queuedSubmission: z.object({ id: z.uuid(), clientUserMessageId: z.string() }) })
const page = z.object({ data: z.array(z.object({
  id: z.string(), status: z.string(), error: z.unknown().optional(), completedAt: z.number().nullish(),
  items: z.array(z.object({
    type: z.string(), clientId: z.string().nullish(), phase: z.string().nullish(),
    completedAtMs: z.number().nullish(), delivery: z.string().nullish(),
    content: z.unknown().optional(), text: z.string().optional(),
  })),
})) })
const input = z.tuple([z.object({ type: z.literal("text"), text: z.string() })])

export async function desktopTurn(
  open: typeof openMacDesktop, threadId: string, frame: TurnStart, signal: AbortSignal, authorize: () => void, onSubmitting?: () => void,
) {
  let client: DesktopClient | undefined
  let submitted = false, queuedId: string | undefined
  try {
    signal.throwIfAborted()
    client = await open(threadId)
    const config = JSON.parse(process.env.CODEX_CONFIG || "{}")
    const model = frame.model || config.model
    const effort = frame.thought || config.model_reasoning_effort
    const verify = async () => {
      const { thread } = threadInfo.parse(await client!.call("thread/read", { threadId }))
      if (thread.id !== threadId || thread.cwd !== frame.cwd || thread.path?.includes("/archived_sessions/")) throw busy()
      if (model && thread.model !== model) throw new AcpError("codex_desktop_settings")
      if (client!.shared && !["idle", "active"].includes(thread.status?.type ?? "")) throw busy()
      return thread
    }
    let thread = await verify()
    if (client.attach) {
      // Opening a dormant thread can drain its queue. Never wake a pre-existing submission.
      if (effort && thread.reasoningEffort !== effort) throw new AcpError("codex_desktop_settings")
      queue.parse(await client.call("thread/queue/list", { threadId, limit: 1 }))
      await client.attach(signal, authorize)
      signal.throwIfAborted()
      thread = await verify()
    }
    const emptyQueue = async () => queue.parse(await client!.call("thread/queue/list", { threadId, limit: 1 }))
    await emptyQueue()
    const recent = async () => page.parse(await client!.call("thread/turns/list", {
      threadId, limit: 4, itemsView: "summary", deferImages: true,
    })).data.filter(t => t.items.some(i => i.type === "userMessage" && i.clientId === frame.id))
    if ((await recent()).length) throw uncertain()
    const preflight = () => {
      signal.throwIfAborted()
      if (frame.deadline - Date.now() < 5000) throw busy()
      authorize()
    }
    if (effort && thread.reasoningEffort !== effort) {
      const settings = () => new AcpError("codex_desktop_settings")
      if (frame.syncedSettings || !client.shared || !frame.codexOwner || !frame.thought || !thread.model || thread.status?.type !== "idle")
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
    if (frame.syncedSettings && client.shared) {
      const latest = await verify()
      if (effort && latest.reasoningEffort !== effort) throw new AcpError("codex_desktop_settings")
    }
    preflight()
    onSubmitting?.()
    signal.throwIfAborted()
    submitted = true
    const { queuedSubmission } = added.parse(await client.call("thread/queue/add", {
      threadId, clientUserMessageId: frame.id, input: [{ type: "text", text: frame.text }],
    }))
    if (queuedSubmission.clientUserMessageId !== frame.id) throw uncertain()
    queuedId = queuedSubmission.id
    let checkQueueAt = Date.now() + 45_000
    let missingSince: number | undefined
    let turnId: string | undefined
    for (;;) {
      signal.throwIfAborted()
      const matches = await recent()
      signal.throwIfAborted()
      if (matches.length > 1) throw uncertain()
      const turn = matches[0]
      if (turn) {
        queuedId = undefined
        const users = turn.items.filter(i => i.type === "userMessage")
        if ((turnId && turn.id !== turnId) || users.length !== 1 || input.parse(users[0]!.content)[0].text !== frame.text)
          throw uncertain()
        turnId = turn.id
        if (turn.error != null || turn.status === "failed" || (turn.status === "interrupted" && turn.completedAt != null))
          throw new AcpError("incomplete", true)
        // Another reader can see "interrupted" while the desktop is still finalizing.
        // Only a persisted terminal item can precede the turn-level completion event.
        const last = turn.items.at(-1)
        const final = (turn.status === "interrupted" || turn.status === "inProgress") &&
          last?.type === "agentMessage" && last.phase === "final_answer" && last.delivery == null && last.completedAtMs != null
        if (turn.status === "completed" || final) {
          const text = turn.items.filter(i =>
            i.type === "agentMessage" && i.delivery == null && (!i.phase || i.phase === "final_answer"),
          ).at(-1)?.text
          if (!text?.trim() || text.length > ACP_MAX_REPLY_CHARS) throw uncertain()
          return text
        }
      } else if (turnId) throw uncertain()
      else if (Date.now() >= checkQueueAt) {
        // The previous answer may already be visible while its turn still holds the queue.
        const { data } = z.object({ data: z.array(added.shape.queuedSubmission) })
          .parse(await client.call("thread/queue/list", { threadId, limit: 8 }))
        // Removal from the queue and visibility in history are not atomic across readers.
        if (data.some(item => item.id === queuedId && item.clientUserMessageId === frame.id)) {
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
    throw open === prepareMacDesktop ? unavailable() : busy()
  } finally {
    // Never interrupt the desktop's active turn or remove an unrelated submission.
    if (queuedId && client) await client.call("thread/queue/delete", { threadId, queuedSubmissionId: queuedId }).catch(() => {})
    client?.close()
  }
}
