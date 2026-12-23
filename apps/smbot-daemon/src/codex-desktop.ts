import { execFile, spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"
import { AcpError, ACP_MAX_FRAME_BYTES, ACP_MAX_REPLY_CHARS } from "../../smbot/src/agent/acp/stdio.js"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

const exec = promisify(execFile)
const app = "/Applications/ChatGPT.app/Contents/"
const cli = app + "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
const busy = () => new AcpError("codex_session_busy")
const uncertain = () => new AcpError("codex_desktop_pending", true)
type Params = Record<string, unknown>
export interface DesktopClient {
  call(method: string, params: Params): Promise<unknown>
  close(): void
}

// Only the native desktop polls its queue reliably. A CLI holding the same lock is insufficient.
// Inspect open files without opening, rewriting or breaking the writer lock.
export async function openMacDesktop(threadId: string): Promise<DesktopClient> {
  if (process.platform !== "darwin" || !z.uuid().safeParse(threadId).success) throw busy()
  const home = process.env.CODEX_HOME || join(homedir(), ".codex")
  const file = join(home, "thread-writer-locks", threadId + ".lock")
  const opts = { timeout: 2000, maxBuffer: 16384 }
  const listing = (await exec("/usr/sbin/lsof", ["-nP", "-Fp", file], opts)).stdout
  const pids = listing.split("\n").filter(line => line.startsWith("p"))
  if (pids.length !== 1 || !/^p\d+$/.test(pids[0]!)) throw busy()
  const ps = async (pid: string, field: string) =>
    (await exec("/bin/ps", ["-p", pid, "-o", field], opts)).stdout.trim()
  const processInfo = /^(\d+)\s+(.+)$/.exec(await ps(pids[0]!.slice(1), "ppid=,comm="))
  if (!processInfo || processInfo[2] !== cli || !(await ps(processInfo[1]!, "comm=")).startsWith(app)) throw busy()
  return startReader(cli, home)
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

const threadInfo = z.object({ thread: z.object({
  id: z.string(), cwd: z.string(), model: z.string().nullable(), reasoningEffort: z.string().nullable(),
}) })
const queue = z.object({ data: z.array(z.unknown()).max(0), nextCursor: z.null() })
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
  open: typeof openMacDesktop, threadId: string, frame: TurnStart, signal: AbortSignal, authorize: () => void,
) {
  let client: DesktopClient | undefined
  let submitted = false, queuedId: string | undefined
  try {
    signal.throwIfAborted()
    client = await open(threadId)
    const { thread } = threadInfo.parse(await client.call("thread/read", { threadId }))
    if (thread.id !== threadId || thread.cwd !== frame.cwd) throw busy()
    const config = JSON.parse(process.env.CODEX_CONFIG || "{}")
    const model = frame.model || config.model
    if ((model && thread.model !== model) || (config.model_reasoning_effort && thread.reasoningEffort !== config.model_reasoning_effort))
      throw new AcpError("codex_desktop_settings")
    queue.parse(await client.call("thread/queue/list", { threadId, limit: 1 }))
    const recent = async () => page.parse(await client!.call("thread/turns/list", {
      threadId, limit: 4, itemsView: "summary", deferImages: true,
    })).data.filter(t => t.items.some(i => i.type === "userMessage" && i.clientId === frame.id))
    if ((await recent()).length) throw uncertain()
    signal.throwIfAborted()
    if (frame.deadline - Date.now() < 5000) throw busy()
    authorize()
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
    throw submitted ? uncertain() : busy()
  } finally {
    // Never interrupt the desktop's active turn or remove an unrelated submission.
    if (queuedId && client) await client.call("thread/queue/delete", { threadId, queuedSubmissionId: queuedId }).catch(() => {})
    client?.close()
  }
}
