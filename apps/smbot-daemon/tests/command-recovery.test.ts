import "./fixtures/private-env.js"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { it, expect, vi } from "vitest"
import { startDaemonHarness } from "../../smbot/tests/fixtures/daemon-harness.js"
import { canDispatch, commandLane } from "../../smbot/src/agent/acp/command-protocol.js"
import { DaemonClient } from "../src/client.js"
import { CommandReceipts } from "../src/command-receipts.js"
import { silentLogger } from "../src/log.js"
import { parseServerAddress } from "../src/transport.js"
import { DAEMON_VERSION } from "../src/version.js"

it("分级并发保留控制容量，写入互斥，工作区读写不交叠，安装与普通操作隔离", () => {
  expect(commandLane("workspace", { action: "read" })).toBe("workspaceRead")
  expect(commandLane("workspace", { action: "unrecognized" })).toBe("workspaceWrite")
  expect(canDispatch("read", ["read", "workspaceRead"], true)).toBe(true)
  expect(canDispatch("read", ["read", "workspaceRead", "read"], true)).toBe(false)
  expect(canDispatch("write", ["read", "read", "read"], true)).toBe(true)
  expect(canDispatch("write", ["workspaceWrite"], true)).toBe(false)
  expect(canDispatch("workspaceRead", ["workspaceWrite"], true)).toBe(false)
  expect(canDispatch("workspaceWrite", ["workspaceRead"], true)).toBe(false)
  expect(canDispatch("maintenance", ["read"], true)).toBe(false)
  expect(canDispatch("control", ["maintenance"], true)).toBe(true)
  expect(canDispatch("control", ["maintenance"], false)).toBe(false)
  expect(canDispatch("control", ["control"], true)).toBe(false)
})

it("旧版登记升级、崩溃、回执不可逆和 SQLite 故障均不触发重放", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const first = randomUUID(), second = randomUUID()
    db.exec("CREATE TABLE commands(id TEXT PRIMARY KEY, until INTEGER NOT NULL)")
    db.prepare("INSERT INTO commands VALUES(?,?)").run(first, 10000)
    const before = new CommandReceipts(db)
    expect(before.claim(first, 1, 1000)).toBe(false)
    expect(before.claim(second, 1, 1000)).toBe(true)
    expect(before.read([second], 1, 1000)[0]?.state).toBe("running")
    const after = new CommandReceipts(db)
    expect(after.read([second], 1, 1001)[0]?.state).toBe("unknown")
    expect(after.claim(second, 1, 1001)).toBe(false)
    expect(after.finish(second, 1, "succeeded")).toBe(false)
    const third = randomUUID()
    expect(after.claim(third, 1, 1001)).toBe(true)
    expect(after.finish(third, 1, "succeeded")).toBe(true)
    expect(after.finish(third, 1, "failed")).toBe(false)
    expect(after.read([third], 2, 1002)[0]?.state).toBe("unknown")
    expect(after.read([third], 1, 1002)[0]?.state).toBe("succeeded")
    db.exec("CREATE TRIGGER full BEFORE INSERT ON rpc_outcomes BEGIN SELECT RAISE(ABORT, 'full'); END")
    const fourth = randomUUID()
    expect(() => after.claim(fourth, 1, 1003)).toThrow()
    expect(db.prepare("SELECT id FROM commands WHERE id=?").get(fourth)).toBeUndefined()
  } finally { db.close() }
})

it("双端重启找回已完成但回执丢失的操作，安装期间采样仍可用，绝不重复执行", async () => {
  const home = mkdtempSync(join(tmpdir(), "resume-"))
  const configDir = join(home, "config")
  let h = await startDaemonHarness({ configDir })
  let nodeId = "", token = ""
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const runner = vi.fn(async () => {
    await gate
    return { code: 0, stdout: "private-result", stderrBytes: 0, overflowed: false, timedOut: false }
  })
  const options = () => ({
    endpoint: parseServerAddress("ws://127.0.0.1:" + h.port), platform: "win32" as const, pin: "0".repeat(64),
    version: DAEMON_VERSION, computerName: "synthetic", log: silentLogger, runner,
    launch: async () => { throw Error("unexpected launch") },
  })
  const connect = () => new DaemonClient({ ...options(), authorization: "Bearer " + token, turns: { home, nodeId } })
  let client: DaemonClient | undefined
  let running: Promise<unknown> | undefined
  try {
    const pairing = h.service.createPairing(1, { name: "recovery" })
    const pair = new DaemonClient({ ...options(), singleShot: true, authorization: "Pair " + pairing.pairingCode,
      onPaired: v => { nodeId = v.nodeId; token = v.token } })
    expect(await pair.run()).toBe("stopped")
    client = connect()
    running = client.run()
    const view = () => h.service.telemetry(pairing.hostId)
    await vi.waitFor(() => expect(view().state).toBe("fresh"))
    const install = expect(h.service.install(pairing.hostId, "deepseek")).rejects.toMatchObject({ code: "daemon_offline" })
    await vi.waitFor(() => expect(view().commands[0]?.state).toBe("accepted"))
    await h.service.refreshTelemetry(pairing.hostId)
    expect(view()).toMatchObject({ sample: { rpcBusy: true } })
    await h.close()
    await install
    release()
    const db = new DatabaseSync(join(home, readdirSync(home).find(s => s.endsWith(".sqlite"))!), { readOnly: true })
    try {
      await vi.waitFor(() => expect(db.prepare("SELECT count(*) AS n FROM rpc_outcomes WHERE state='succeeded'").get()?.n).toBe(2))
    } finally { db.close() }
    client.stop()
    await running
    h = await startDaemonHarness({ configDir })
    expect(view().commands.find(r => r.method === "install")).toMatchObject({ state: "unknown", checking: true })
    client = connect()
    running = client.run()
    await vi.waitFor(() => expect(view().commands.find(r => r.method === "install")).toMatchObject({
      state: "succeeded", reconciledAt: expect.any(Number),
    }))
    expect(JSON.stringify(view())).not.toContain("private-result")
    expect(runner).toHaveBeenCalledTimes(1)
    h.service.revoke(pairing.hostId)
    expect(view().commands).toEqual([])
  } finally {
    release()
    client?.stop()
    await running
    await h.close()
    rmSync(home, { recursive: true, force: true })
  }
})
