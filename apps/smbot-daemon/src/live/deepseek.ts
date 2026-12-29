import { realpathSync } from "node:fs"
import { connectDesktop, type Snapshot } from "./channel.js"
declare const SMBOT_LIVE_SOCKET: string

type Choice = { provider: string; model: string; reasoningEffort?: string }
interface Agent {
  session: { id: string; header: { cwd?: string; origin?: string }; seq: number }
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
  sessionController?: { list(request: object, signal: AbortSignal): Promise<{ items: Summary[] }> }
  emit?(event: string, summary: Summary): void
  agents: { list(): Agent[]; get(id: string): Agent | undefined }
  llm: { resolveCallConfig(choice: Choice): Promise<Choice>; listProviders(): unknown[] }
  on(event: string, handler: (...args: any[]) => void, opts?: { global: true }): void
}

export const inject = ["agents", "llm", "sessionController"]
export function apply(ctx: Host) {
  ctx.effect(() => attach(ctx))
}

function attach(ctx: Host) {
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
