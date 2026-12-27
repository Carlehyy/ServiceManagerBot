import { spawn, spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import type { Readable, Writable } from "node:stream"
import { connectDesktop, type Snapshot } from "./channel.js"
declare const SMBOT_LIVE_SOCKET: string
declare const SMBOT_WINDOW: string

// A private pipe can only be negotiated at launch. Never start another GUI
// when a normal ZCode instance already exists or the lookup itself failed.
const lookup = spawnSync("/usr/bin/pgrep", ["-x", "-u", String(process.getuid?.()), "ZCode"], {
  stdio: "ignore", timeout: 3000,
})
if (lookup.status !== 1) throw Error(lookup.status === 0
  ? "ZCode 已在运行，无法接管当前窗口，已取消启动"
  : "无法确认 ZCode 是否已运行，已取消启动")

// No listening port or connection to an existing browser. The two descriptors
// belong only to this child. The socket never accepts script or protocol calls.
const child = spawn("/Applications/ZCode.app/Contents/MacOS/ZCode", ["--remote-debugging-pipe"], {
  stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"],
})
const input = child.stdio[3] as Writable,
  output = child.stdio[4] as Readable
const replies = new Map<number, (result?: any) => void>()
let sequence = 0,
  rest = ""
function call(method: string, params: object = {}, sessionId?: string) {
  return new Promise<any>((resolve, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => replies.get(id)?.(), 2200)
    replies.set(id, (result) => {
      replies.delete(id)
      clearTimeout(timer)
      if (result) resolve(result)
      else reject(Error())
    })
    input.write(JSON.stringify({ id, method, params, sessionId }) + "\0")
  })
}
output.setEncoding("utf8").on("data", (chunk: string) => {
  const frames = (rest + chunk).split("\0")
  rest = frames.pop()!
  if (rest.length > 1024 * 1024) {
    output.destroy()
    return
  }
  for (const frame of frames) {
    try {
      const message = JSON.parse(frame)
      replies.get(message.id)?.(message.result)
    } catch {}
  }
})
input.on("error", () => input.destroy())
output.on("error", () => output.destroy())

type WindowState = { id: string; model: string; thought: string; cwd: string }
type View = WindowState & Snapshot & { session: string }
const views = new Map<string, View>()
const attached = new Map<string, string>()
let epoch = 0,
  version = 0
const updating = new Set<string>()
async function evaluate(session: string, change?: object) {
  const expression = "(" + SMBOT_WINDOW + ")(" + (change ? JSON.stringify(change) : "") + ")"
  const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, session)
  if (result.exceptionDetails || !result.result?.value) throw Error()
  return result.result.value
}
const live = connectDesktop(
  SMBOT_LIVE_SOCKET,
  "zcode",
  () => views.keys(),
  async (q) => {
    const view = views.get(q.id)
    if (!view || updating.has(q.id) || realpathSync(view.cwd) !== realpathSync(q.cwd)) throw Error()
    const { revision, model, thought } = view
    if (!q.target) {
      const rows: WindowState[] = await evaluate(view.session)
      const actual = rows.filter((row) => row.id === q.id)
      if (
        actual.length !== 1 ||
        actual[0]!.cwd !== view.cwd ||
        actual[0]!.model !== model ||
        actual[0]!.thought !== thought
      )
        throw Error()
      return { model, thought, revision }
    }
    if (q.expected?.revision !== revision || q.expected.model !== model || q.expected.thought !== thought) throw Error()
    epoch++
    updating.add(q.id)
    try {
      const next: WindowState = await evaluate(view.session, {
        id: q.id,
        expected: { model, thought, cwd: view.cwd },
        target: q.target,
        deadline: q.deadline,
      })
      if (
        views.get(q.id) !== view ||
        next.id !== q.id ||
        next.model !== q.target.model ||
        next.thought !== q.target.thought
      )
        throw Error()
      view.revision = ++version
      view.model = next.model
      view.thought = next.thought
      return { model: view.model, thought: view.thought, revision: view.revision }
    } finally {
      updating.delete(q.id)
    }
  },
)

let scanning = false
async function scan() {
  if (scanning || updating.size || input.destroyed || output.destroyed) return
  scanning = true
  const before = epoch
  try {
    const { targetInfos } = await call("Target.getTargets")
    const found = new Map<string, View | null>()
    const ids = new Set<string>()
    for (const t of targetInfos) {
      if (
        t.type !== "page" ||
        t.url.split(/[?#]/)[0] !== "file:///Applications/ZCode.app/Contents/Resources/app.asar/out/renderer/index.html"
      )
        continue
      ids.add(t.targetId)
      let session = attached.get(t.targetId)
      if (!session) {
        const link = await call("Target.attachToTarget", { targetId: t.targetId, flatten: true })
        session = String(link.sessionId)
        attached.set(t.targetId, session)
      }
      const rows: WindowState[] = await evaluate(session)
      for (const row of rows) found.set(row.id, found.has(row.id) ? null : { ...row, session, revision: 0 })
    }
    if (updating.size || before !== epoch) return
    for (const key of attached.keys()) if (!ids.has(key)) attached.delete(key)
    for (const id of views.keys())
      if (!found.get(id)) {
        views.delete(id)
        live.changed(id, true)
      }
    for (const [id, value] of found) {
      const old = views.get(id)
      if (
        !value ||
        (old &&
          old.session === value.session &&
          old.cwd === value.cwd &&
          old.model === value.model &&
          old.thought === value.thought)
      )
        continue
      value.revision = ++version
      views.set(id, value)
      live.changed(id)
    }
  } catch {
    if (before !== epoch) return
    for (const id of views.keys()) live.changed(id, true)
    views.clear()
    for (const sessionId of attached.values()) void call("Target.detachFromTarget", { sessionId }).catch(() => {})
    attached.clear()
  } finally {
    scanning = false
  }
}
const timer = setInterval(scan, 250)
function stop() {
  clearInterval(timer)
  live.close()
}
child.on("exit", stop)
input.on("close", stop)
output.on("close", stop)
child.on("error", () => {
  clearInterval(timer)
  live.close()
  process.exitCode = 1
})
