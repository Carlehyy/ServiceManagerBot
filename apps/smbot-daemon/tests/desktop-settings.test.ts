import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { nativeTurnScope } from "../../smbot/src/agent/acp/turn-protocol.js"
import { DesktopSettings } from "../src/desktop-settings.js"
import { connectDesktop } from "../src/live/channel.js"

it.skipIf(process.platform === "win32")("leaves an unrelated replacement untouched during repair and shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-"))
  const path = join(dir, "settings.sock")
  const db = new DatabaseSync(":memory:")
  const online = vi.fn(() => true)
  const start = () => new DesktopSettings(db, dir, { desktopOnline: online }, () => false)
  const current = start()
  try {
    unlinkSync(path)
    writeFileSync(path, "unrelated")
    await vi.waitFor(() => expect(online).toHaveBeenCalled())
    current.close()
    expect(start).toThrow()
    expect(readFileSync(path, "utf8")).toBe("unrelated")
  } finally {
    current.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === "win32").each(["legacy", "current"])(
  "keeps the successor reachable when a %s daemon releases the socket after takeover",
  async (version) => {
    const dir = mkdtempSync(join(tmpdir(), "handoff-"))
    const path = join(dir, "settings.sock")
    const db = new DatabaseSync(":memory:")
    const start = () => new DesktopSettings(db, dir, { desktopOnline: () => true }, () => false)
    const old = version === "legacy" ? createServer().listen(path) : start()
    const current = start()
    const inode = lstatSync(path).ino
    let peer: ReturnType<typeof connectDesktop> | undefined
    try {
      old.close()
      if (version === "current") expect(lstatSync(path).ino).toBe(inode)
      peer = connectDesktop(path, "zcode", () => [], async () => { throw Error() })
      await vi.waitFor(() => expect(current.connected("zcode")).toBe(true), { timeout: 3000 })
      expect(lstatSync(path).ino).toBe(inode)
      current.close()
      expect(existsSync(path)).toBe(false)
    } finally {
      peer?.close()
      current.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform === "win32").each(["deepseek", "zcode"] as const)(
  "limits %s updates to a verified active session",
  async (preset) => {
    const dir = mkdtempSync(join(tmpdir(), "live-"))
    const db = new DatabaseSync(":memory:")
    const id = randomUUID(),
      conversationId = randomUUID()
    const personal = { ownerId: 17, agentId: "agent", hostId: "host" }
    const scope = nativeTurnScope(conversationId, 17, 17, "agent", "host", 3, preset, dir)
    db.exec(
      "CREATE TABLE bindings(scope TEXT PRIMARY KEY,native TEXT); CREATE TABLE zcode_backends(scope TEXT PRIMARY KEY,backend TEXT)",
    )
    db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, preset === "zcode" ? randomUUID() : id)
    if (preset === "zcode") db.prepare("INSERT INTO zcode_backends VALUES(?,?)").run(scope, id)
    const changed = vi.fn()
    let generation = 3,
      now = 50,
      running = false
    const desktop = new DesktopSettings(
      db,
      dir,
      { desktopChanged: changed, desktopOnline: () => true, pairingGeneration: () => generation, serverNow: () => now },
      () => running,
    )
    const first = { model: "one", thought: "high", revision: 0 }
    const other = { model: "two", thought: "low", revision: 0 }
    const sessions = new Map<string, typeof first>([
      [id, first],
      [randomUUID(), other],
    ])
    let rejectWrite = false
    const peer = connectDesktop(
      join(dir, "settings.sock"),
      preset,
      () => sessions.keys(),
      async (q) => {
        const current = sessions.get(q.id)!
        if (q.cwd !== dir) throw Error()
        if (!rejectWrite && q.target && q.expected?.revision === current.revision)
          Object.assign(current, q.target, { revision: current.revision + 1 })
        return current
      },
    )
    const auth = { preset, scope, personal, conversationId, cwd: dir, at: 0 }
    try {
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(scope))
      expect(await desktop.sync(auth)).toMatchObject({ state: "ready", model: "one" })
      const change = { ...auth, at: 60, model: "three", thought: "max" }
      now = 60
      for (const bad of [
        { personal: { ...personal, ownerId: 18 } },
        { conversationId: randomUUID() },
        { cwd: "/" },
        { id },
      ])
        expect((await desktop.sync({ ...change, ...bad })).state).toBe("unavailable")
      running = true
      expect((await desktop.sync(change)).state).toBe("pending")
      expect(first.model).toBe("one")
      running = false
      if (preset === "zcode") {
        expect(await desktop.sync(change)).toMatchObject({ state: "ready", model: "one", thought: "high" })
        expect(first).toEqual({ model: "one", thought: "high", revision: 0 })
        return
      }
      expect(await desktop.sync(change)).toMatchObject({ state: "ready", at: 60 })
      expect(first).toEqual({ model: "three", thought: "max", revision: 1 })
      now = 70
      Object.assign(first, { model: "one", thought: "low", revision: 2 })
      peer.changed(id)
      expect(await desktop.sync(change)).toMatchObject({ state: "ready", model: "one", thought: "low", at: 70 })
      rejectWrite = true
      now = 72
      expect((await desktop.sync({ ...change, at: 72 })).state).toBe("pending")
      expect(first.model).toBe("one")
      generation++
      expect((await desktop.sync({ ...change, at: 75 })).state).toBe("unavailable")
      expect(first.model).toBe("one")
      expect(other).toEqual({ model: "two", thought: "low", revision: 0 })
    } finally {
      peer.close()
      desktop.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform === "win32")(
  "materializes the desktop default effort and refuses a stale selection after provider validation",
  async () => {
    const { apply } = await import("../src/live/deepseek.js")
    const dir = mkdtempSync(join(tmpdir(), "desk-"))
    const db = new DatabaseSync(":memory:")
    const id = randomUUID(),
      conversationId = randomUUID()
    const personal = { ownerId: 9, agentId: "agent", hostId: "host" }
    const scope = nativeTurnScope(conversationId, 9, 9, "agent", "host", 1, "deepseek", dir)
    db.exec(
      "CREATE TABLE bindings(scope TEXT PRIMARY KEY,native TEXT); CREATE TABLE zcode_backends(scope TEXT PRIMARY KEY,backend TEXT)",
    )
    db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, id)
    const changed = vi.fn()
    const desktop = new DesktopSettings(
      db,
      dir,
      { desktopChanged: changed, desktopOnline: () => true, pairingGeneration: () => 1, serverNow: () => 50 },
      () => false,
    )
    const events = new Map<string, (...args: any[]) => void>()
    const choice = { provider: "test", model: "fast", reasoningEffort: undefined as string | undefined }
    const select = vi.fn((value) => {
      Object.assign(choice, value)
      agent.session.seq++
    })
    const agent = {
      session: { id, header: { cwd: dir }, seq: 3 },
      status: "idle",
      model: { current: () => choice, select },
    }
    const auth = { preset: "deepseek", scope, personal, conversationId, cwd: dir, at: 0 }
    try {
      vi.stubGlobal("SMBOT_LIVE_SOCKET", join(dir, "settings.sock"))
      apply({
        effect: setup => { events.set("dispose", setup()) },
        agents: { list: () => [agent], get: (key) => (key === id ? agent : undefined) },
        llm: {
          listProviders: () => ["test", "other"],
          resolveCallConfig: async (value) => {
            if (value.model === "stale") agent.session.seq++
            return { ...value, reasoningEffort: value.reasoningEffort ?? "high" }
          },
        },
        on: (event, callback) => {
          events.set(event, callback)
        },
      })
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(scope))
      expect(await desktop.sync(auth)).toMatchObject({ state: "ready", model: "test::fast", thought: "high" })
      expect((await desktop.sync({ ...auth, model: "test::stale", thought: "max", at: 51 })).state).toBe("pending")
      expect(select).not.toHaveBeenCalled()
      expect(await desktop.sync({ ...auth, model: "test::pro", thought: "max", at: 52 })).toMatchObject({
        state: "ready",
        model: "test::pro",
        thought: "max",
      })
      expect(select).toHaveBeenCalledTimes(1)
      agent.status = "running"
      expect((await desktop.sync({ ...auth, model: "test::fast", thought: "low", at: 53 })).state).toBe("pending")
      expect(select).toHaveBeenCalledTimes(1)
    } finally {
      events.get("dispose")?.()
      vi.unstubAllGlobals()
      desktop.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform === "win32")("announces only a matching persisted Harness session, without resuming it", async () => {
  const { apply } = await import("../src/live/deepseek.js")
  const dir = mkdtempSync(join(tmpdir(), "desk-discover-"))
  const db = new DatabaseSync(":memory:")
  const id = randomUUID(), other = randomUUID(), conversationId = randomUUID()
  const personal = { ownerId: 9, agentId: "agent", hostId: "host" }
  const scope = nativeTurnScope(conversationId, 9, 9, "agent", "host", 1, "deepseek", dir)
  db.exec("CREATE TABLE bindings(scope TEXT PRIMARY KEY,native TEXT); CREATE TABLE zcode_backends(scope TEXT PRIMARY KEY,backend TEXT)")
  db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, id)
  const desktop = new DesktopSettings(db, dir, { desktopOnline: () => true, pairingGeneration: () => 1 }, () => false)
  const summary = { sessionId: id, cwd: dir, blank: false, running: false }
  const emit = vi.fn(), list = vi.fn(async () => ({ items: [summary, { ...summary, sessionId: other }] }))
  let close = () => {}
  try {
    vi.stubGlobal("SMBOT_LIVE_SOCKET", join(dir, "settings.sock"))
    apply({
      agents: { list: () => [], get: () => undefined },
      llm: { listProviders: () => [], resolveCallConfig: async c => c },
      sessionController: { list }, emit,
      effect: setup => { close = setup() },
      on: () => {},
    })
    const auth = { preset: "deepseek", scope, personal, conversationId, cwd: dir, at: 0 }
    await vi.waitFor(async () => {
      expect(await desktop.sync({ ...auth, conversationId: randomUUID() })).toEqual({ state: "unavailable" })
      expect(await desktop.sync(auth)).toEqual({ state: "unavailable" })
      expect(emit).toHaveBeenCalledWith("api-session/added", summary)
    })
    expect(list).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(db.prepare("SELECT * FROM desktop_settings").all()).toEqual([])
  } finally {
    close()
    vi.unstubAllGlobals()
    desktop.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === "win32")("releases the Harness connection on Cordis deactivation before a daemon reconnect", async () => {
  const { apply } = await import("../src/live/deepseek.js")
  const dir = mkdtempSync(join(tmpdir(), "desk-stop-"))
  const path = join(dir, "settings.sock")
  const net = await import("node:net")
  const server = net.createServer()
  let release: (() => void) | undefined
  const list = vi.fn(() => [])
  let peer: import("node:net").Socket | undefined
  try {
    vi.stubGlobal("SMBOT_LIVE_SOCKET", path)
    server.on("connection", socket => { peer = socket; socket.resume() })
    server.listen(path)
    apply({
      agents: { list, get: () => undefined },
      llm: { listProviders: () => [], resolveCallConfig: async c => c },
      effect: register => { release = register() },
      on: () => {},
    })
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    expect(release).toBeDefined()
    release?.()
    await vi.waitFor(() => expect(peer?.destroyed).toBe(true))
  } finally {
    release?.()
    peer?.destroy()
    server.close()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  }
})
