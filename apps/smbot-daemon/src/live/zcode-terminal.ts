import { realpathSync } from "node:fs"
import { createHash } from "node:crypto"
import { connectDesktop, type Query } from "./channel.js"

interface TerminalApp {
  runtime: {
    getSessionId(): string
    getActiveTurnInfo(): { turnId: string; inputId?: string; steerable: boolean } | undefined
  }
  smbotResume?(): Promise<void>
  getThoughtLevel?(): string | undefined
  getModel(): string
  getDefaultThoughtLevel(): string | undefined
  steerTurn(text: string, options: object): Promise<{ kind: string }>
}
export interface TerminalUI {
  start?(text: string, request: string): boolean
  stop(): boolean
}

// This runs inside the foreground CLI only. No listeners, remote commands,
// file access requests, slash commands, or access to the editor's draft.
export function attachTerminal(
  path: string,
  current: () => TerminalApp | undefined,
  workspace: () => string,
  ui: TerminalUI,
) {
  let app: TerminalApp | undefined
  let id: string | undefined
  let enabledUntil = 0
  const seen = new Map<string, { digest: string; result: Promise<{ accepted: boolean }> }>()
  function verify(q: Query) {
    if (
      !app ||
      current() !== app ||
      q.id !== id ||
      id !== app.runtime.getSessionId() ||
      !q.cwd ||
      realpathSync(q.cwd) !== realpathSync(workspace())
    )
      throw Error()
    return app
  }
  const selection = (a: TerminalApp) => {
    const [model, level] = a.getModel().split("$")
    return {
      model: model!.replace("/", "\\"),
      thought: level || a.getThoughtLevel?.() || a.getDefaultThoughtLevel() || "off",
      revision: 0,
    }
  }
  const no = { accepted: false }
  const client = connectDesktop(
    path,
    "zcode",
    () => (id ? [id] : []),
    async (q) => {
      if (q.target) throw Error()
      return selection(verify(q))
    },
    undefined,
    () => !!app && current() === app,
    async (q, signal) => {
      const a = verify(q)
      const op = q.native!
      const active = a.runtime.getActiveTurnInfo()
      if (signal.aborted || q.deadline < Date.now()) return no
      if (op.action === "read") {
        // A short-lived signal from the verified, mirrored session. Other
        // terminals continue to use the original local Enter behaviour.
        const accepted = op.turn ? !!active?.steerable && active.inputId === op.turn : !active && !!ui.start
        enabledUntil = accepted ? performance.now() + 6500 : 0
        return { accepted }
      }
      const { request, text, turn, action } = op
      if (!request || request.length > 512 || !["start", "steer", "interrupt"].includes(action)) return no
      if (
        action !== "interrupt" &&
        (typeof text !== "string" || !text.trim() || text.length > 65536 || text.trimStart().startsWith("/"))
      )
        return no
      if (action === "start") {
        if (active || !ui.start) return no
        if (!a.getModel()) await a.smbotResume?.()
        const selected = selection(a)
        if (
          a.runtime.getActiveTurnInfo() ||
          !ui.start ||
          (op.model && op.model !== selected.model) ||
          (op.thought && op.thought !== selected.thought)
        )
          return no
      } else if (!active || !turn || active.inputId !== turn || (action === "steer" && !active.steerable)) return no
      const digest = createHash("sha256")
        .update(JSON.stringify([id, action, turn, text, op.model, op.thought]))
        .digest("hex")
      const prior = seen.get(request)
      if (prior) return prior.digest === digest ? prior.result : no
      if (seen.size >= 4096) return no
      // Reserve before entering ZCode. A disconnect cannot imply rejection.
      const result = Promise.resolve().then(async () => {
        if (signal.aborted || q.deadline < Date.now() || a !== verify(q)) return no
        const now = a.runtime.getActiveTurnInfo()
        if (action === "start") return { accepted: !now && !!ui.start?.(text!, request) }
        if (!now || now.inputId !== turn || now.turnId !== active?.turnId) return no
        if (action === "interrupt") return { accepted: ui.stop() }
        const receipt = await a.steerTurn(text!, {
          inputId: request,
          delivery: "guide",
          expectedTurnId: now.turnId,
          commandKind: "sendText",
        })
        return { accepted: receipt.kind === "queued" }
      })
      seen.set(request, { digest, result })
      return result
    },
    process.pid,
  )
  function update() {
    const next = current(),
      session = next?.runtime.getSessionId()
    if (app === next && session === id) return
    if (id) client.changed(id, true)
    app = next
    id = session
    enabledUntil = 0
    if (id) client.changed(id)
    client.presence()
  }
  update()
  const timer = setInterval(update, 150).unref()
  return {
    enabled: () => client.online() && !!app && app === current() && performance.now() < enabledUntil,
    close() {
      clearInterval(timer)
      client.close()
    },
  }
}
