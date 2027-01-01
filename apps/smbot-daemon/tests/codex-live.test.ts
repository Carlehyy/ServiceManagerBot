import { DatabaseSync } from "node:sqlite"
import { CodexLive } from "../src/codex-live.js"
import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { desktopHistory, type DesktopClient } from "../src/codex-desktop.js"
import { nextHead } from "../src/session-control.js"

const user = (text: string) => ({
  type: "userMessage",
  id: randomUUID(),
  clientId: randomUUID(),
  content: [{ type: "text", text }],
})
const original = user("base"),
  first = user("main"),
  second = user("also"),
  third = user("also")
const final = { type: "agentMessage", id: randomUUID(), phase: "final_answer", text: "ok" }
const before = nextHead("base", "")
const after = nextHead("main", before.chain!, first.clientId)
function client(items: unknown[], status = "completed"): DesktopClient {
  return {
    shared: true,
    close() {},
    async call(method, params) {
      if (method === "thread/items/list")
        return { data: items.map((item) => ({ turnId: "two", item })), nextCursor: null }
      if (method !== "thread/turns/list" || params.itemsView !== "summary") throw Error(method)
      return {
        data: [
          { id: "two", status, items: status === "completed" ? [first, final] : [first] },
          { id: "one", status: "completed", items: [original, final] },
        ],
        nextCursor: null,
      }
    },
  }
}
it("recovers both identical steers omitted by the Codex summary without duplicating a platform turn", async () => {
  const source = client([first, second, third, final])
  const result = await desktopHistory(source, "thread", after, undefined, undefined, true, true)
  expect(result.delta).toBeUndefined()
  expect(result.settled?.replyId).toBe(first.clientId)
  expect(result.settled?.inputs.map((item) => item.text)).toEqual(["also", "also"])
  expect(new Set(result.settled?.inputs.map((item) => item.key)).size).toBe(2)
  const external = await desktopHistory(source, "thread", before, undefined, undefined, true, true)
  expect(external.delta?.additions).toEqual(result.settled?.inputs)
})
it("reads a live native turn only after validating its prefix, item identity and safe content", async () => {
  const read = (...items: unknown[]) =>
    desktopHistory(client(items, "inProgress"), "thread", before, undefined, undefined, true, true)
  const active = await read(first, { type: "reasoning", id: randomUUID(), text: "hidden" }, second)
  expect(active.live?.inputs.map((item) => item.text)).toEqual(["main", "also"])
  expect(active.delta).toBeUndefined()
  for (const invalid of [
    [user("main"), second],
    [first, second, second],
    [first, user("<send_user_message_question_reply>\ninvalid")],
    [first, { ...second, content: [{ type: "image" }] }],
  ])
    await expect(read(...invalid)).rejects.toThrow()
})

it("targets the active turn once, filters private events and does not replay lost acknowledgements", async () => {
  const db = new DatabaseSync(":memory:")
  const scope = "a".repeat(64),
    thread = randomUUID(),
    native = randomUUID()
  const q = {
    t: "session.check" as const,
    preset: "codex" as const,
    ownerId: 1,
    cwd: "/project",
    agentId: "agent",
    hostId: "host",
    id: randomUUID(),
    conversationId: randomUUID(),
    live: true as const,
    scope,
    mirror: { revision: randomUUID() },
  }
  db.exec(
    "CREATE TABLE bindings(scope,native); CREATE TABLE background_scopes(scope); CREATE TABLE codex_owner_scopes(scope); CREATE TABLE codex_personal_scopes(scope)",
  )
  db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, thread)
  db.prepare("INSERT INTO codex_personal_scopes VALUES(?)").run(scope)
  const queued: { id: string; input: unknown; clientUserMessageId: unknown }[] = []
  let interrupted: unknown,
    current = native
  const calls: unknown[] = []
  let deliver: Parameters<NonNullable<DesktopClient["listen"]>>[0] = () => {}
  const desktop = async (): Promise<DesktopClient> => ({
    shared: true,
    close() {},
    listen(cb) {
      deliver = cb
    },
    async call(method, params) {
      const cwd = q.cwd,
        model = "model",
        reasoningEffort = "high"
      if (method === "thread/resume")
        return {
          cwd,
          model,
          reasoningEffort,
          approvalPolicy: "never",
          sandbox: { type: "dangerFullAccess" },
          thread: { id: thread, cwd, model, reasoningEffort, status: { type: "active" } },
          collaborationMode: { mode: "default", settings: { model, reasoning_effort: reasoningEffort } },
        }
      if (method === "thread/turns/list") return { data: [{ id: current, status: "inProgress" }] }
      if (method === "thread/queue/list") return { data: queued, nextCursor: null }
      if (method === "thread/queue/add") {
        const queuedSubmission = {
          id: randomUUID(),
          input: params.input,
          clientUserMessageId: params.clientUserMessageId,
        }
        queued.push(queuedSubmission)
        return { queuedSubmission }
      }
      if (method === "thread/queue/delete") {
        if (params.queuedSubmissionId !== queued[0]?.id) throw Error()
        queued.shift()
        return { deleted: true }
      }
      if (method === "turn/interrupt") {
        interrupted = params
        return {}
      }
      if (method !== "turn/steer") throw Error()
      calls.push(params)
      if (calls.length > 1) throw Error("lost")
      return { turnId: native }
    },
  })
  const session = new CodexLive(db, { home: "/test", nodeId: "node", pairingGeneration: () => 1, desktop })
  try {
    const snapshot = () =>
      session.observe(q, thread, { native, inputs: [{ key: "e".repeat(64), text: "first" }] }, true)
    const initial = await snapshot()
    const header = { threadId: thread, turnId: native }
    deliver("item/started", {
      ...header,
      item: { type: "agentMessage", id: "p", phase: "commentary", text: "private" },
    })
    expect((await snapshot()).preview).toBeUndefined()
    deliver("item/started", { ...header, item: { type: "agentMessage", id: "answer", phase: "final_answer" } })
    deliver("item/agentMessage/delta", { ...header, itemId: "answer", delta: "public" })
    deliver("item/agentMessage/delta", { ...header, itemId: "answer", turnId: "different", delta: "hidden" })
    expect((await snapshot()).preview).toBe("public")
    const command = {
      scope,
      generation: 1,
      revision: q.mirror.revision,
      agentName: "agent",
      turn: initial.turn,
      request: "request01",
      text: "also",
    }
    for (const patch of [{ turn: "f".repeat(64) }, { generation: 2 }, { revision: randomUUID() }])
      expect(await session.steer({ ...command, ...patch })).toEqual({ state: "unavailable" })
    expect(calls).toEqual([])
    for (let i = 0; i < 2; i++) expect(await session.steer(command)).toEqual({ state: "accepted" })
    expect(calls).toEqual([
      expect.objectContaining({ threadId: thread, expectedTurnId: native, input: [{ type: "text", text: "also" }] }),
    ])
    for (let i = 0; i < 2; i++)
      expect(await session.steer({ ...command, request: "request02" })).toEqual({ state: "unknown" })
    const queue = { ...command, request: "queued-01", action: "queue" }
    expect(await session.steer(queue)).toEqual({ state: "accepted" })
    expect(await session.steer(queue)).toEqual({ state: "accepted" })
    const pending = (await snapshot()).pending
    expect(pending).toHaveLength(1)
    expect(pending![0]!.key).not.toBe(queued[0]!.id)
    const remove = { ...queue, action: "remove", request: "queued-02", item: pending![0]!.key }
    current = randomUUID()
    expect(await session.steer(remove)).toEqual({ state: "unavailable" })
    current = native
    expect(await session.steer(remove)).toEqual({ state: "accepted" })
    expect(queued).toHaveLength(0)
    expect(await session.steer({ ...command, action: "interrupt", request: "stop-001" })).toEqual({ state: "accepted" })
    expect(interrupted).toEqual({ threadId: thread, turnId: native })
    const history = await desktopHistory(
      client([first, second, third, final]),
      "thread",
      after,
      undefined,
      undefined,
      true,
      true,
    )
    session.record(scope, history.proofs!)
    expect(session.known(scope, "two", history.proofs![0]!.digest)).toBe(true)
    expect(() => session.record(scope, [{ turn: "two", digest: "d".repeat(64) }])).toThrow()
    session.clear()
    expect(await session.steer({ ...command, request: "request03" })).toEqual({ state: "unavailable" })
    expect(calls).toHaveLength(2)
  } finally {
    session.clear()
    db.close()
  }
})
