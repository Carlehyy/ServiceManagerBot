import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { desktopNavigator, desktopTurn, type DesktopClient } from "../src/codex-desktop.js"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

function fixture() {
  const threadId = randomUUID(), id = randomUUID(), queuedId = randomUUID()
  const frame: TurnStart = {
    t: "turn.start", id, preset: "codex", model: "m", scope: "d".repeat(64), required: true,
    cwd: "/fixture", text: "question " + id, history: "", deadline: Date.now() + 90000,
  }
  const thread = { id: threadId, cwd: frame.cwd, model: "m", reasoningEffort: "max" }
  const controller = new AbortController()
  const authorize = vi.fn()
  const user = { type: "userMessage", clientId: id, content: [{ type: "text", text: frame.text }] }
  const turn = { id: randomUUID(), status: "completed", items: [
    user, { type: "agentMessage", phase: "commentary", text: "working" },
    { type: "agentMessage", phase: "final_answer", text: id },
  ] }
  let enqueued = false
  const options = { queue: [] as unknown[], turn: () => [turn], lost: false }
  const call = vi.fn<DesktopClient["call"]>(async (method, p) => {
    if (p.threadId !== threadId) throw Error("wrong thread")
    if (method === "thread/read") return { thread }
    if (method === "thread/queue/list") return { data: options.queue, nextCursor: null }
    if (method === "thread/queue/add") {
      enqueued = true
      if (options.lost) throw Error("reply lost")
      return { queuedSubmission: { id: queuedId, clientUserMessageId: p.clientUserMessageId } }
    }
    if (method === "thread/turns/list") return { data: enqueued ? options.turn() : [] }
    if (method === "thread/queue/delete") return { deleted: true }
    throw Error("unexpected RPC")
  })
  const close = vi.fn()
  const run = () => desktopTurn(async () => ({ call, close }), threadId, frame, controller.signal, authorize)
  return { run, thread, frame, turn, options, authorize, user, call, close, queuedId, threadId, controller }
}

function sharedFixture() {
  const s = fixture()
  s.frame.thought = "high"
  s.frame.platformControls = true
  s.frame.codexOwner = { conversationId: randomUUID(), agentName: "demo" }
  const thread = { ...s.thread, status: { type: "idle" } }
  const sync = vi.fn(() => { thread.reasoningEffort = "high" })
  const call = vi.fn<DesktopClient["call"]>(async (method, params) => {
    if (method === "thread/read") return { thread: { ...thread } }
    if (method === "model/list") return { data: [{ model: "m", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] }
    if (method === "thread/settings/update") { sync(); return {} }
    return s.call(method, params)
  })
  const run = () => desktopTurn(async () => ({ call, close: s.close, shared: true as const }),
    s.threadId, s.frame, s.controller.signal, s.authorize)
  return { ...s, thread, call, sync, run }
}

it("仅更新原会话的思考深度，回读通过后只提交一次", async () => {
  const s = sharedFixture()
  expect(await s.run()).toBe(s.frame.id)
  const calls = s.call.mock.calls
  expect(calls.filter(([m]) => m === "thread/settings/update")).toEqual([
    ["thread/settings/update", { threadId: s.threadId, effort: "high" }],
  ])
  expect(calls.filter(([m]) => m === "thread/queue/add")).toHaveLength(1)
  expect(s.authorize).toHaveBeenCalledTimes(2)
  const unchanged = sharedFixture()
  unchanged.thread.reasoningEffort = "high"
  expect(await unchanged.run()).toBe(unchanged.frame.id)
  expect(unchanged.sync).not.toHaveBeenCalled()
})

it("未授权、换模型、不支持档位、忙或已有排队时不改设置也不提交", async () => {
  for (const mutate of [
    (s: ReturnType<typeof sharedFixture>) => s.frame.syncedSettings = true,
    (s: ReturnType<typeof sharedFixture>) => s.frame.codexOwner = undefined,
    (s: ReturnType<typeof sharedFixture>) => s.thread.status.type = "active",
    (s: ReturnType<typeof sharedFixture>) => s.thread.status.type = "notLoaded",
    (s: ReturnType<typeof sharedFixture>) => s.thread.model = "other",
    (s: ReturnType<typeof sharedFixture>) => s.frame.thought = "invalid",
    (s: ReturnType<typeof sharedFixture>) => s.options.queue.push({ id: randomUUID() }),
    (s: ReturnType<typeof sharedFixture>) => s.authorize.mockImplementation(() => { throw Error("revoked") }),
  ]) {
    const s = sharedFixture()
    mutate(s)
    await expect(s.run()).rejects.toThrow()
    expect(s.sync).not.toHaveBeenCalled()
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
  }
})

it("改档后重新核对授权、设置与排队情况，失败时不重发", async () => {
  for (const fail of ["readback", "queue", "revoke", "lost"]) {
    const s = sharedFixture()
    s.sync.mockImplementation(() => {
      if (fail === "lost") throw Error("lost")
      if (fail !== "readback") s.thread.reasoningEffort = "high"
      if (fail === "queue") s.options.queue.push({})
      if (fail === "revoke") s.authorize.mockImplementation(() => { throw Error("revoked") })
    })
    await expect(s.run()).rejects.toThrow()
    expect(s.sync).toHaveBeenCalledOnce()
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
  }
})

it("isolates 32 concurrent sessions over 50 batches with identical-looking unrelated replies", async () => {
  for (let batch = 0; batch < 50; batch++) {
    const sessions = Array.from({ length: 32 }, fixture)
    for (const [i, s] of sessions.entries()) s.options.turn = () => [sessions[(i + 1) % 32]!.turn, s.turn]
    expect(await Promise.all(sessions.map(s => s.run()))).toEqual(sessions.map(s => s.frame.id))
    for (const s of sessions) {
      expect(s.close).toHaveBeenCalledOnce()
      expect(s.call.mock.calls.filter(([method]) => method === "thread/queue/add")).toHaveLength(1)
    }
  }
}, 15000)

it("waits for a persisted completion even when another reader reports interrupted", async () => {
  const s = fixture()
  let reads = 0
  s.options.turn = () => [++reads === 1 ? { ...s.turn, status: "interrupted", items: [s.user], completedAt: null } : s.turn]
  expect(await s.run()).toBe(s.frame.id)
  expect(reads).toBe(2)
})

it("stops before enqueue on wrong identity, directory, model, revocation or a preexisting queue", async () => {
  for (const mutate of [
    (s: ReturnType<typeof fixture>) => s.thread.id = randomUUID(),
    (s: ReturnType<typeof fixture>) => s.thread.cwd = "/another",
    (s: ReturnType<typeof fixture>) => s.thread.model = "other",
    (s: ReturnType<typeof fixture>) => s.authorize.mockImplementation(() => { throw Error("revoked") }),
    (s: ReturnType<typeof fixture>) => s.options.queue.push({ id: randomUUID() }),
  ]) {
    const s = fixture()
    mutate(s)
    await expect(s.run()).rejects.toThrow()
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/add")
    expect(s.close).toHaveBeenCalledOnce()
  }
})

it("does not resend uncertain submissions or accept edited or mixed turns", async () => {
  for (const mode of ["lost", "edited", "mixed"]) {
    const s = fixture()
    if (mode === "lost") s.options.lost = true
    if (mode === "edited") s.user.content[0]!.text = "edited"
    if (mode === "mixed") s.turn.items.push(fixture().user)
    await expect(s.run()).rejects.toMatchObject({ code: "codex_desktop_pending", accepted: true })
    expect(s.call.mock.calls.filter(([m]) => m === "thread/queue/add")).toHaveLength(1)
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/delete")
  }
})

it("withdraws only its own unstarted submission on cancellation", async () => {
  const s = fixture()
  s.options.turn = () => { s.controller.abort(); return [] }
  await expect(s.run()).rejects.toThrow()
  expect(s.call).toHaveBeenLastCalledWith("thread/queue/delete", { threadId: s.threadId, queuedSubmissionId: s.queuedId })
  expect(s.close).toHaveBeenCalledOnce()
})

it("delivers a durable terminal answer while desktop housekeeping delays turn completion", async () => {
  const s = fixture()
  let reads = 0
  s.options.turn = () => {
    const item = { type: "agentMessage", text: "finished", phase: "final_answer", completedAtMs: 100 }
    if (++reads === 1) return [{ ...s.turn, status: "interrupted", items: [s.user, item] }]
    return [s.turn]
  }
  expect(await s.run()).toBe("finished")
  expect(reads).toBe(1)
})

it("never promotes a partial answer or an explicitly interrupted turn to a successful reply", async () => {
  const s = fixture()
  let reads = 0
  s.options.turn = () => {
    const item = { type: "agentMessage", text: "unfinished", phase: reads ? "final_answer" : "partial_answer", completedAtMs: 100 }
    return [{ ...s.turn, status: "interrupted", completedAt: reads++ ? 101 : null, items: [s.user, item] }]
  }
  await expect(s.run()).rejects.toMatchObject({ code: "incomplete" })
  expect(reads).toBe(2)
})

it("keeps a confirmed follow-up queued while the prior desktop turn takes over 45 seconds to finish", async () => {
  const s = fixture()
  let reads = 0
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    s.options.turn = () => {
      if (++reads > 1) return [s.turn]
      s.options.queue.push({ id: s.queuedId, clientUserMessageId: s.frame.id })
      clock.mockReturnValue(now + 46000)
      return []
    }
    expect(await s.run()).toBe(s.frame.id)
    expect(s.call.mock.calls.filter(([method]) => method === "thread/queue/list")).toHaveLength(2)
    expect(s.call.mock.calls.map(([m]) => m)).not.toContain("thread/queue/delete")
  } finally { clock.mockRestore() }
})

it("serializes native navigation but lets attached threads through and coalesces concurrent opens", async () => {
  const ids = Array.from({ length: 4 }, () => randomUUID())
  const loaded = new Set<string>([ids[0]!])
  const navigated: string[] = []
  let active = 0, peak = 0
  const attach = desktopNavigator(async id => loaded.has(id) ? "desktop" : "free", async id => {
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, 10))
    navigated.push(id)
    loaded.add(id)
    active--
  })
  const signal = AbortSignal.timeout(5000)
  const batch = Array.from({ length: 32 }, (_, i) => attach(ids[i % 4]!, signal, () => {}))
  await attach(ids[0]!, signal, () => { throw Error("should not navigate") })
  expect(navigated).toHaveLength(0)
  await Promise.all(batch)
  expect(peak).toBe(1)
  expect(navigated).toEqual(ids.slice(1))
})

it("never opens invalid, cancelled, revoked or externally occupied threads", async () => {
  const open = vi.fn()
  const attach = desktopNavigator(async () => "free", open)
  const signal = AbortSignal.timeout(2000)
  await expect(attach("bad/../thread", signal, () => {})).rejects.toThrow()
  await expect(attach(randomUUID(), AbortSignal.abort(), () => {})).rejects.toThrow()
  await expect(attach(randomUUID(), signal, () => { throw Error("revoked") })).rejects.toThrow()
  await expect(desktopNavigator(async () => "other", open)(randomUUID(), signal, () => {})).rejects.toThrow()
  expect(open).not.toHaveBeenCalled()
})

it("does not enqueue if attachment fails or the model changes while the app opens", async () => {
  for (const failure of ["timeout", "settings"]) {
    const s = fixture()
    const attach = async () => {
      if (failure === "timeout") throw Error("no native writer")
      s.thread.model = "unexpected"
    }
    await expect(desktopTurn(async () => ({ attach, call: s.call, close: s.close }),
      s.threadId, s.frame, s.controller.signal, s.authorize)).rejects.toThrow()
    expect(s.close).toHaveBeenCalledOnce()
    expect(s.call.mock.calls.map(([method]) => method)).not.toContain("thread/queue/add")
  }
})

it("never wakes an existing native queue by navigating to the thread", async () => {
  const s = fixture()
  s.options.queue.push({ id: randomUUID() })
  const attach = vi.fn()
  await expect(desktopTurn(async () => ({ attach, call: s.call, close: s.close }),
    s.threadId, s.frame, s.controller.signal, s.authorize)).rejects.toThrow()
  expect(attach).not.toHaveBeenCalled()
  expect(s.call.mock.calls.map(([method]) => method)).toEqual(["thread/read", "thread/queue/list"])
})
