import { randomUUID } from "node:crypto"
import { digest, harnessView, visibleInput, type Entry } from "./harness-view.js"
import { realpathSync } from "node:fs"
import { connectDesktop, type Query, type NativeReply, type Snapshot } from "./channel.js"
declare const SMBOT_LIVE_SOCKET: string

type Choice = { provider: string; model: string; reasoningEffort?: string }
interface Agent {
  session: {
    id: string
    header: { cwd?: string; origin?: string; delegationDepth?: number }
    seq: number
    inheritedEventCount?: number
    snapshotEvents?(): Entry[]
  }
  steer?(message: object): void
  followup?(message: object): void
  inbox?: { nextTurn: any[]; nextStep: any[] }
  status: string
  model: { current(): Choice | undefined; select(choice: Choice): void }
}
interface Summary {
  sessionId: string
  cwd?: string
  origin?: string
  blank?: boolean
  running?: boolean
}
interface Host {
  effect(setup: () => () => void): void
  sessionController?: {
    list(request: object, signal: AbortSignal): Promise<{ items: Summary[] }>
    state?(
      request: object,
      signal: AbortSignal,
    ): Promise<{ cursor: number; running: boolean; active: boolean; pendingInput: string[] }>
    create?(request: object): Promise<{ sessionId: string }>
    updateQueue?(request: object): Promise<{ accepted: boolean }>
    cancel?(request: object): { accepted: boolean }
  }
  permissionPresets?: {
    current(session: object): string
    resolve(mode: string): { sandbox: string; approval: string }
    set(session: object, mode: string): void
  }
  emit?(event: string, summary: Summary): void
  agents: { list(): Agent[]; get(id: string): Agent | undefined }
  llm: { resolveCallConfig(choice: Choice): Promise<Choice>; listProviders(): unknown[] }
  on(event: string, handler: (...args: any[]) => void, opts?: { global: true }): void
}

export const inject = ["agents", "llm", "sessionController", "permissionPresets"]
export function apply(ctx: Host) {
  ctx.effect(() => attach(ctx))
}

function attach(ctx: Host) {
  const streams = new WeakMap<Agent, { attempt: string; index: number; text: string }>()
  ctx.on(
    "agent/assistant-stream",
    ({ agent, frame }) => {
      if (frame.type === "start") streams.set(agent, { attempt: frame.attemptId, index: 0, text: "" })
      else {
        const stream = streams.get(agent)
        if (!stream || stream.attempt !== frame.attemptId) return
        if (frame.type !== "chunk" || stream.index++ !== frame.index) streams.delete(agent)
        else if (frame.chunk?.type === "text-delta" && typeof frame.chunk.text === "string")
          stream.text = (stream.text + frame.chunk.text).slice(0, 65536)
      }
    },
    { global: true },
  )
  const api = ctx.sessionController
  const presets = ctx.permissionPresets
  const mode = "danger-full-access"
  const writer = async (q: Query, signal: AbortSignal): Promise<NativeReply> => {
    const op = q.native!
    const sessionId = q.id
    const valid = () => !signal.aborted && Date.now() <= q.deadline
    const no = { accepted: false }
    if (!valid() || !api?.state || !presets) return no
    if (op.action === "create") {
      if (!api.create || ctx.agents.get(sessionId) || op.head) return no
      const spec = presets.resolve(mode)
      if (spec?.sandbox !== mode || spec.approval !== "never") return no
      const created = await api.create({ sessionId, cwd: q.cwd })
      if (created.sessionId !== sessionId || !valid()) return no
    }
    const agent = ctx.agents.get(sessionId)
    const session = agent?.session
    if (
      !agent?.inbox ||
      !session?.snapshotEvents ||
      !agent.steer ||
      !agent.followup ||
      session.id !== sessionId ||
      (session.header.delegationDepth ?? 0) !== 0 ||
      session.inheritedEventCount ||
      ["subagent", "side"].includes(session.header.origin ?? "") ||
      !session.header.cwd ||
      realpathSync(session.header.cwd) !== realpathSync(q.cwd)
    )
      return no
    if (op.action === "create") {
      if (
        session.snapshotEvents().some((e) => e.type === "turn/start" || e.type === "user/message") ||
        agent.status !== "idle" ||
        agent.inbox.nextTurn.length ||
        agent.inbox.nextStep.length
      )
        return no
      const initial = agent.model.current()
      if (op.model || op.thought) {
        const parts = op.model?.split("::")
        const model = parts?.pop() ?? initial?.model,
          provider = parts?.[0] ?? initial?.provider
        if (
          !model ||
          !provider ||
          (parts && parts.length > 1) ||
          (parts?.length === 0 && ctx.llm.listProviders().length > 1)
        )
          return no
        const choice = { provider, model, reasoningEffort: op.thought === "default" ? undefined : op.thought }
        const resolved = await ctx.llm.resolveCallConfig(choice)
        if (
          !valid() ||
          ctx.agents.get(sessionId) !== agent ||
          agent.status !== "idle" ||
          resolved.model !== model ||
          resolved.provider !== provider ||
          (choice.reasoningEffort && resolved.reasoningEffort !== choice.reasoningEffort) ||
          session.snapshotEvents().some((e) => e.type === "turn/start")
        )
          return no
        agent.model.select(choice)
      }
      if (
        !valid() ||
        agent.inbox.nextTurn.length ||
        agent.inbox.nextStep.length ||
        session.snapshotEvents().some((e) => e.type === "turn/start")
      )
        return no
      presets.set(session, mode)
      return { accepted: presets.current(session) === mode }
    }
    if (op.action === "start") live.changed(sessionId)
    const state = await api.state({ sessionId }, signal)
    // No awaits between validation and insertion. A late steer must never wake
    // an idle Agent or be redirected to the next turn during prompt admission.
    if (
      !valid() ||
      ctx.agents.get(sessionId) !== agent ||
      !state.active ||
      state.cursor !== session.seq - 1 ||
      state.running !== (agent.status === "running") ||
      session.seq > 65536
    )
      return no
    const view = harnessView(sessionId, session.snapshotEvents(), op.head)
    const current = view.live
    const queued = agent.inbox.nextTurn.filter((m) => m.source?.kind === "user")
    const nextStep = agent.inbox.nextStep.filter((m) => m.source?.kind === "user")
    // Native stop intentionally retains both inboxes. Expose only the queued
    // items until the user continues locally or explicitly removes them.
    if (
      !current &&
      !view.delta &&
      !state.running &&
      !state.pendingInput.length &&
      agent.status === "idle" &&
      (queued.length || nextStep.length)
    ) {
      const waiting = [...nextStep, ...queued]
      const pending = waiting.map((m) => visibleInput(sessionId, m))
      const id = digest(JSON.stringify([sessionId, session.seq, pending]))
      if (op.action === "read") return { view: { ...view, live: { id, inputs: [], pending, paused: true } } }
      if (op.action !== "remove" || op.turn !== id) return no
      const index = pending.findIndex((item) => item.key === op.item && item.text === op.text)
      if (index < 0) return no
      return api.updateQueue!({ sessionId, itemId: waiting[index].id, action: { kind: "remove" } })
    }
    if (current) {
      if (!state.running) return no
      current.pending = queued.map((m) => visibleInput(sessionId, m))
      for (const m of nextStep) current.inputs.push(visibleInput(sessionId, m))
      const text = streams.get(agent)?.text
      if (text?.trim()) current.preview = text
      if (state.pendingInput.length) current.reason = state.pendingInput.includes("approval") ? "approval" : "input"
    }
    if (op.action === "read") {
      if (
        !current &&
        !view.delta &&
        (state.running ||
          state.pendingInput.length ||
          queued.length ||
          agent.inbox.nextStep.some((m) => m.source?.kind === "user"))
      )
        return no
      return { view }
    }
    if (!valid() || view.delta || state.pendingInput.length) return no
    if (op.action === "start") {
      if (
        current ||
        state.running ||
        agent.status !== "idle" ||
        agent.inbox.nextTurn.length ||
        agent.inbox.nextStep.some((m) => m.source?.kind === "user") ||
        presets.current(session) !== mode
      )
        return no
      const choice = agent.model.current()
      if (
        !choice ||
        (op.model && op.model !== choice.model && op.model !== choice.provider + "::" + choice.model) ||
        (op.thought && choice.reasoningEffort && op.thought !== choice.reasoningEffort)
      )
        return no
    } else if (!current || current.id !== op.turn) return no
    if (op.action === "interrupt") return api.cancel!({ sessionId })
    if (op.action === "remove") {
      const m = queued.find((m) => digest(JSON.stringify([sessionId, m.id])) === op.item)
      if (!m || visibleInput(sessionId, m).text !== op.text) return no
      return api.updateQueue!({ sessionId, itemId: m.id, action: { kind: "remove" } })
    }
    if (!op.text?.trim() || !op.request || op.text.length > 37000 || (op.action === "queue" && queued.length >= 20))
      return no
    const message = Object.freeze({
      role: "user",
      id: randomUUID(),
      source: Object.freeze({ kind: "user", rpcId: op.request }),
      content: Object.freeze([Object.freeze({ type: "text", text: op.text })]),
    })
    if (op.action === "steer") agent.steer(message)
    else if (op.action === "start" || op.action === "queue") agent.followup(message)
    else return no
    return { accepted: true }
  }
  const live = connectDesktop(
    SMBOT_LIVE_SOCKET,
    "deepseek",
    () => ctx.agents.list().map((a) => a.session.id),
    async (q, signal) => {
      const agent = ctx.agents.get(q.id)
      if (!agent || agent.session.id !== q.id || agent.session.header.origin === "subagent") throw Error()
      const initial = agent.model.current()
      if (!initial) throw Error()
      const fallback = initial.reasoningEffort ?? (await ctx.llm.resolveCallConfig(initial)).reasoningEffort ?? "default"
      const read = (): Snapshot => {
        const cwd = agent.session.header.cwd
        const c = agent.model.current()
        const effort =
          c?.reasoningEffort ?? (c?.model === initial.model && c.provider === initial.provider ? fallback : undefined)
        if (
          signal.aborted ||
          !cwd ||
          realpathSync(cwd) !== realpathSync(q.cwd) ||
          ctx.agents.get(q.id) !== agent ||
          agent.status !== "idle" ||
          !c ||
          !effort
        )
          throw Error()
        return {
          model: ctx.llm.listProviders().length > 1 ? c.provider + "::" + c.model : c.model,
          thought: effort,
          revision: agent.session.seq,
        }
      }
      if (!q.target) return read()
      const parts = q.target.model.split("::")
      const model = parts.pop()!
      const provider = parts[0] ?? agent.model.current()?.provider
      if (!provider || parts.length > 1 || (!parts.length && ctx.llm.listProviders().length > 1)) throw Error()
      const choice = { provider, model, reasoningEffort: q.target.thought === "default" ? undefined : q.target.thought }
      const resolved = await ctx.llm.resolveCallConfig(choice)
      const current = read()
      if (
        resolved.model !== model ||
        resolved.provider !== provider ||
        resolved.reasoningEffort !== choice.reasoningEffort ||
        Date.now() > q.deadline ||
        current.revision !== q.expected?.revision ||
        current.model !== q.expected.model ||
        current.thought !== q.expected.thought
      )
        throw Error()
      // The desktop controller also saves a global default. Only publish the per-agent selection.
      agent.model.select(choice)
      const selected = agent.model.current()
      if (selected?.provider !== provider || selected.model !== model || selected.reasoningEffort !== choice.reasoningEffort)
        throw Error()
      return { ...current, model: q.target.model, thought: q.target.thought, revision: agent.session.seq }
    },
    // A web turn writes through another process. Republish only an existing
    // visible list entry. Opening it and acquiring the writer remain user actions.
    async (id, cwd, signal) => {
      if (!ctx.sessionController || ctx.agents.get(id)) return
      const { items } = await ctx.sessionController.list({}, signal)
      const matches = items.filter(item => item.sessionId === id)
      const item = matches[0]
      if (signal.aborted || matches.length !== 1 || !item?.cwd || item.blank || item.running ||
          item.origin === "subagent" || item.origin === "side" || ctx.agents.get(id) ||
          realpathSync(item.cwd) !== realpathSync(cwd)) return
      ctx.emit?.("api-session/added", item)
    },
    undefined,
    api?.state && api.create && api.updateQueue && api.cancel && presets ? writer : undefined,
  )
  ctx.on("agent/created", ({ agent }) => live.changed(agent.session.id), { global: true })
  ctx.on("agent/disposed", ({ agent }) => live.changed(agent.session.id, true), { global: true })
  ctx.on(
    "session/event",
    (session, event) => {
      if (event.type === "model/selection") live.changed(session.id)
      if (event.type === "turn/start" || event.type === "user/message") live.written(session.id)
    },
    { global: true },
  )
  return live.close
}
