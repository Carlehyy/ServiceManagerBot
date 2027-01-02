import { DatabaseSync } from "node:sqlite"
import {
  mkdtempSync,
  existsSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  readlinkSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { DesktopSettings } from "../src/desktop-settings.js"
import { attachTerminal } from "../src/live/zcode-terminal.js"
import { installTerminal, linkTerminal, terminalRuntime } from "../src/live/zcode-install.js"

const clean: (() => void)[] = []
afterEach(() => {
  while (clean.length) clean.pop()!()
})
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "zt-"))
  clean.push(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}
it.skipIf(process.platform === "win32")(
  "requires a working native renderer even when the CLI version is correct",
  () => {
    const base = folder(),
      node = join(base, "node"),
      runtime = join(base, "ZCode.app", "Contents", "MacOS")
    mkdirSync(runtime, { recursive: true })
    const electron = join(runtime, "ZCode")
    const version = '#!/bin/sh\nif [ "$2" = "--version" ]; then echo 0.18.4; exit 0; fi\n'
    writeFileSync(node, version + "exit 1\n", { mode: 0o700 })
    expect(() => terminalRuntime(base, base, node, [base])).toThrow("无法启动交互式终端")
    writeFileSync(electron, version + 'test "$ELECTRON_RUN_AS_NODE" = 1 && echo ready\n', { mode: 0o700 })
    expect(terminalRuntime(base, base, node, [base])).toEqual({ binary: electron, electron: true })
  },
)
it.skipIf(process.platform === "win32")("only manages its own entry and preserves a local opt-out", () => {
  const base = folder(),
    dir = join(base, "live"),
    bin = join(base, ".local", "bin")
  mkdirSync(dir)
  mkdirSync(bin, { recursive: true })
  const link = join(bin, "zcode")
  writeFileSync(link, "custom")
  expect(linkTerminal(dir, base, "auto")).toBe("conflict")
  expect(readFileSync(link, "utf8")).toBe("custom")
  rmSync(link)
  writeFileSync(join(base, "zcode"), "existing")
  expect(linkTerminal(dir, base, "auto", base)).toBe("conflict")
  expect(linkTerminal(dir, base, "auto")).toBe("linked")
  expect(readlinkSync(link)).toBe(join(dir, "zcode"))
  linkTerminal(dir, base, "remove")
  expect(linkTerminal(dir, base, "auto")).toBe("disabled")
  symlinkSync("another", link)
  expect(linkTerminal(dir, base, "install")).toBe("conflict")
  linkTerminal(dir, base, "remove")
  expect(readlinkSync(link)).toBe("another")
})
it.skipIf(process.platform === "win32")("does not expose a damaged package or disturb a previous install", () => {
  const base = folder(),
    home = join(base, "daemon"),
    entry = join(home, "live", "zcode")
  const install = () => installTerminal(home, base, "auto", "0".repeat(64), () => Buffer.from("damaged"))
  expect(install).toThrow("组件校验失败")
  expect(existsSync(entry)).toBe(false)
  writeFileSync(entry, "#!/bin/sh\n# SMBot ZCode CLI v1\nold")
  expect(install).toThrow()
  expect(readFileSync(entry, "utf8")).toMatch(/old$/)
})
it.skipIf(process.platform === "win32")(
  "routes to the unique live owner and never replays a guide or starts a late turn",
  async () => {
    const dir = folder(),
      db = new DatabaseSync(":memory:")
    db.exec(
      "CREATE TABLE bindings(scope PRIMARY KEY,native); CREATE TABLE zcode_backends(scope,backend); INSERT INTO bindings VALUES('s','alias'); INSERT INTO zcode_backends VALUES('s','sess_test')",
    )
    const service = new DesktopSettings(db, dir, { desktopOnline: () => true, pairingGeneration: () => 1 }, () => false)
    clean.push(
      () => db.close(),
      () => service.close(),
    )
    const start = vi.fn(() => true),
      stop = vi.fn(() => true),
      steerTurn = vi.fn(async () => ({ kind: "queued" }))
    let active: { turnId: string; inputId: string; steerable: boolean } | undefined = {
      inputId: "one",
      turnId: "native",
      steerable: true,
    }
    const app = {
      runtime: { getSessionId: () => "sess_test", getActiveTurnInfo: () => active },
      steerTurn,
      getModel: () => "qa/demo",
      getDefaultThoughtLevel: () => "high",
    }
    const attach = () =>
      attachTerminal(
        join(dir, "settings.sock"),
        () => app,
        () => dir,
        { start, stop },
      )
    const first = attach()
    clean.push(() => first.close())
    const writer = () => service.terminal("s", "sess_test", dir, process.pid)
    await vi.waitFor(() => expect(writer()).toBeDefined())
    expect(service.terminal("s", "sess_test", dir, process.pid + 1)).toBeUndefined()
    const send = writer()!
    const op = { action: "steer" as const, turn: "one", text: "extra", request: randomUUID() }
    expect(await send({ ...op, turn: "old" })).toEqual({ accepted: false })
    expect(await send(op)).toEqual({ accepted: true })
    expect(await send(op)).toEqual({ accepted: true })
    expect(await send({ ...op, text: "other" })).toEqual({ accepted: false })
    expect(steerTurn).toHaveBeenCalledTimes(1)
    expect(steerTurn).toHaveBeenCalledWith(
      "extra",
      expect.objectContaining({ expectedTurnId: "native", delivery: "guide" }),
    )
    active = undefined
    expect(await send({ ...op, request: randomUUID() })).toEqual({ accepted: false })
    expect(start).not.toHaveBeenCalled()
    const begin = { action: "start" as const, text: "next", model: "qa\\demo", request: randomUUID() }
    expect(await send({ ...begin, model: "wrong" })).toEqual({ accepted: false })
    expect(await send({ ...begin, text: "/login" })).toEqual({ accepted: false })
    expect(await send(begin)).toEqual({ accepted: true })
    expect(start).toHaveBeenCalledTimes(1)
    writeFileSync(join(dir, "zcode-disabled"), "")
    expect(writer()).toBeUndefined()
    expect(await send({ ...begin, request: randomUUID() })).toBeUndefined()
    rmSync(join(dir, "zcode-disabled"))
    const other = attach()
    clean.push(() => other.close())
    await vi.waitFor(() => expect(writer()).toBeUndefined())
    expect(await send({ ...begin, request: randomUUID() })).toBeUndefined()
    expect(start).toHaveBeenCalledTimes(1)
  },
)

it.runIf(process.platform === "darwin")(
  "keeps alignment probes private and fences writes by PID, session and pairing",
  async () => {
    const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
    const { digestText, nextHead } = await import("../src/session-control.js")
    const { TurnRunner } = await import("../src/turns.js")
    const { silentLogger } = await import("../src/log.js")
    const home = folder(),
      root = join(home, "z"),
      cwd = home,
      conversationId = randomUUID(),
      native = randomUUID()
    vi.stubEnv("ZCODE_HOME", root)
    clean.push(() => vi.unstubAllEnvs())
    const scope = nativeTurnScope(conversationId, 1, 1, "a", "mac", 1, "zcode", home)
    const q = {
      t: "session.check",
      id: randomUUID(),
      scope,
      preset: "zcode",
      ownerId: 1,
      agentId: "a",
      hostId: "mac",
      conversationId,
      cwd,
      detail: true,
    } as const
    let generation = 1
    const launch = vi.fn(async () => {
      throw Error("unexpected ACP launch")
    })
    const runner = new TurnRunner({
      home,
      nodeId: "test",
      pairingGeneration: () => generation,
      log: silentLogger,
      capacity: () => 2,
      mode: () => "sync",
      desktopOnline: () => true,
      launch,
      send: () => {},
    })
    clean.push(() => runner.close())
    const db = new DatabaseSync(join(home, "turns-" + digestText("test") + ".sqlite"))
    const head = nextHead("initial", "")
    db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, native)
    db.prepare("INSERT INTO zcode_backends VALUES(?,?)").run(scope, "sess_test")
    db.prepare("INSERT INTO desktop_heads VALUES(?,?,NULL)").run(scope, head.digest)
    db.prepare("INSERT INTO desktop_proofs VALUES(?,?,?,?,NULL)").run(scope, native, head.digest, head.chain!)
    db.close()
    mkdirSync(join(root, "v2"), { recursive: true })
    writeFileSync(
      join(root, "v2", "acp-lazy-sessions.json"),
      JSON.stringify({ [native]: { cwd, zcodeSid: "sess_test" } }),
    )
    mkdirSync(join(root, "cli", "db"), { recursive: true })
    const store = new DatabaseSync(join(root, "cli", "db", "db.sqlite"))
    clean.push(() => store.close())
    store.exec(`CREATE TABLE session(id,directory,parent_id,time_deleted,time_archived);
   CREATE TABLE turn_usage(session_id,turn_id,status,cancelled_by_user,error_type,user_message_id,completed_at);
   CREATE TABLE message(session_id,id,sequence,data);
   CREATE TABLE part(session_id,message_id,sequence,data);
   CREATE TABLE session_runtime_presence(session_id,process_id);
   CREATE TABLE session_input(id,session_id,delivery,status,promoted_message_id,payload,admitted_sequence);
   INSERT INTO message VALUES('sess_test','a',1,'{"role":"user"}');
   INSERT INTO part VALUES('sess_test','a',1,'{"type":"text","text":"initial"}');`)
    store.prepare("INSERT INTO session VALUES('sess_test',?,NULL,NULL,NULL)").run(cwd)
    store.prepare("INSERT INTO session_runtime_presence VALUES('sess_test',?)").run(process.pid)
    const steerTurn = vi.fn(async () => ({ kind: "queued" }))
    let active: { turnId: string; inputId: string; steerable: boolean } | undefined
    const app = {
      runtime: { getSessionId: () => "sess_test", getActiveTurnInfo: () => active },
      steerTurn,
      getModel: () => "qa/demo",
      getDefaultThoughtLevel: () => "high",
    }
    const peer = attachTerminal(
      join(home, "live", "settings.sock"),
      () => app,
      () => cwd,
      { start: () => true, stop: () => true },
    )
    clean.push(() => peer.close())
    await vi.waitFor(async () => expect(await runner.connected("zcode", scope)).toBe(true))
    const aligned = {}
    expect(await runner.inspectSession({ ...q, align: true }, aligned)).toBe("ready")
    expect(aligned).toEqual({ aligned: true })
    expect(peer.enabled()).toBe(false)
    store.exec(`INSERT INTO message VALUES('sess_test','b',2,'{"role":"user","metadata":{"inputIntent":{"sourceCommandId":"input_1"}}}');
    INSERT INTO part VALUES('sess_test','b',1,'{"type":"text","text":"private"}');`)
    active = { turnId: "native", inputId: "input_1", steerable: true }
    const check = {}
    expect(await runner.inspectSession({ ...q, align: true }, check)).toBe("desktop")
    expect(JSON.stringify(check)).not.toMatch(/private|input_1|aligned/)
    expect(peer.enabled()).toBe(false)
    const revision = randomUUID()
    const detail: { live?: import("../../smbot/src/agent/acp/turn-protocol.js").SessionState["live"] } = {}
    const live = { ...q, live: true as const, mirror: { revision } }
    expect(await runner.inspectSession({ ...live, ownerId: 2 }, detail)).toBeUndefined()
    expect(await runner.inspectSession(live, detail)).toBe("desktop")
    expect(detail.live).toMatchObject({ steer: true, inputs: [{ text: "private" }] })
    expect(JSON.stringify(detail)).not.toMatch(/input_1|sess_test/)
    expect(peer.enabled()).toBe(true)
    const op = {
      scope,
      preset: "zcode",
      turn: detail.live!.turn,
      generation,
      revision,
      request: randomUUID(),
      agentName: "qa",
      text: "guide",
    }
    expect(await runner.nativeLive.steer(op)).toEqual({ state: "accepted" })
    expect(await runner.nativeLive.steer(op)).toEqual({ state: "accepted" })
    store.exec("UPDATE session_runtime_presence SET process_id=process_id+1")
    expect(await runner.nativeLive.steer({ ...op, request: randomUUID() })).toEqual({ state: "unavailable" })
    store.exec("UPDATE session_runtime_presence SET process_id=process_id-1")
    generation++
    expect(await runner.nativeLive.steer({ ...op, request: randomUUID() })).toEqual({ state: "unavailable" })
    expect(steerTurn).toHaveBeenCalledTimes(1)
    expect(launch).not.toHaveBeenCalled()
  },
)
