import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { NativeLive } from "../src/native-live.js"
import { expect, it, vi } from "vitest"
import { harnessView } from "../src/live/harness-view.js"
import { digestText } from "../src/session-control.js"

const session = randomUUID()
const row = (type: string, data: object) => ({ type, data })
const input = (text: string, kind = "user") =>
  row("user/message", { id: randomUUID(), source: { kind }, content: [{ type: "text", text }] })
const start = (turn: number) => row("turn/start", { turn })
const end = (turn: number, kind = "completed") => row("turn/end", { turn, reason: { kind } })
const answer = (turn: number) =>
  row("assistant/message", {
    turn,
    step: 1,
    message: {
      role: "assistant",
      content: [
        { type: "reasoning", text: "secret" },
        { type: "text", text: "done" },
      ],
    },
  })
const prefix = [start(1), input("one"), answer(1), end(1)]
const head = {
  digest: digestText("one"),
  client: null,
  event: digestText(JSON.stringify([session, 1, "user/message", prefix[1]!.data])),
}
const more = [start(2), input("two"), input("hidden", "runtime-context"), input("extra"), input("extra")]
const numbered = (events: typeof prefix) => events.map((e, seq) => ({ ...e, seq }))
it("tracks a live Harness turn, retaining distinct equal steers and replaying only the first completed pair", () => {
  const current = harnessView(session, numbered([...prefix, ...more]), head)
  expect(current.live?.inputs.map((i) => i.text)).toEqual(["two", "extra", "extra"])
  expect(new Set(current.live?.inputs.map((i) => i.key)).size).toBe(3)
  const rows = numbered([...prefix, ...more, answer(2), end(2), start(3), input("three")])
  const next = harnessView(session, rows, head)
  expect(next.delta).toMatchObject({ question: "two", answer: "done", additions: current.live!.inputs.slice(1) })
  expect(JSON.stringify(next)).not.toMatch(/secret|hidden|three/)
  expect(harnessView(session, rows, next.delta!.next).live?.inputs.map((i) => i.text)).toEqual(["three"])
  expect(() => harnessView(session, rows.slice(1), head)).toThrow()
  expect(() => harnessView(session, rows, { ...head, digest: digestText("other") })).toThrow()
})
it("fails closed on a non-text input, skips internal context and preserves cancellation", () => {
  expect(harnessView(session, numbered(prefix), head)).toEqual({})
  expect(() => harnessView(session, numbered([...prefix, start(2), input("tool", "agent")]), head)).toThrow()
  const stopped = harnessView(session, numbered([...prefix, ...more, end(2, "aborted")]), head)
  expect(stopped.delta?.outcome).toBe("interrupted")
})

it.each(["deepseek", "zcode"] as const)(
  "scopes %s commands to consent, pairing and the current writer, deduplicating ambiguous sends",
  async (preset) => {
    const db = new DatabaseSync(":memory:")
    try {
      let generation = 7
      const manager = new NativeLive(db, () => generation)
      const scope = digestText("owner")
      const revision = randomUUID()
      const query = {
        t: "session.check" as const,
        id: randomUUID(),
        scope,
        preset,
        conversationId: session,
        ownerId: 1,
        agentId: "test",
        hostId: "mac",
        cwd: "/fixture",
        mirror: { revision },
        live: true as const,
      }
      const active = { id: digestText("turn"), inputs: [{ key: digestText("question"), text: "private" }] }
      const send = vi.fn(async () => ({ accepted: true }))
      const command = {
        preset,
        scope,
        generation,
        revision,
        request: randomUUID(),
        text: "more",
        agentName: "test",
        turn: manager.observe(query, send, head, active).turn,
      }
      for (const patch of [
        { generation: 6 },
        { revision: randomUUID() },
        { turn: digestText("late") },
        { scope: digestText("other") },
        { preset: "codex" },
      ])
        expect(await manager.steer({ ...command, ...patch })).toEqual({ state: "unavailable" })
      expect(send).not.toHaveBeenCalled()
      expect(await manager.steer(command)).toEqual({ state: "accepted" })
      expect(await manager.steer(command)).toEqual({ state: "accepted" })
      expect(await manager.steer({ ...command, text: "changed" })).toEqual({ state: "unavailable" })
      expect(send).toHaveBeenCalledTimes(1)
      send.mockRejectedValueOnce(Error())
      const retry = { ...command, request: randomUUID() }
      for (let i = 0; i < 2; i++) expect(await manager.steer(retry)).toEqual({ state: "unknown" })
      expect(send).toHaveBeenCalledTimes(2)
      generation++
      expect(await manager.steer({ ...command, generation, request: randomUUID() })).toEqual({ state: "unavailable" })
      expect(manager.observe(query, send, head, { ...active, reason: "approval" }).steer).toBe(false)
      expect(manager.observe(query, undefined, head, active).steer).toBe(false)
      if (preset === "deepseek") {
        const item = { text: "held", key: digestText("held") }
        const held = manager.observe(query, send, head, {
          id: digestText("paused"),
          inputs: [],
          pending: [item],
          paused: true,
        })
        expect(held.steer).toBe(false)
        const current = { ...command, generation, turn: held.turn, request: randomUUID() }
        expect(await manager.steer(current)).toEqual({ state: "unavailable" })
        expect(await manager.steer({ ...current, action: "remove", item: item.key, text: item.text })).toEqual({
          state: "accepted",
        })
        manager.clear()
        expect(await manager.steer(current)).toEqual({ state: "unavailable" })
      }
      expect(JSON.stringify(db.prepare("SELECT * FROM desktop_requests").all())).not.toMatch(/private|more|held/)
    } finally {
      db.close()
    }
  },
)
