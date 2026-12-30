import { spawn, type ChildProcess } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import "./fixtures/private-env.js"
import { silentLogger } from "../src/log.js"
import { TurnRunner } from "../src/turns.js"
import { type HostInput } from "../src/turn-host.js"
import { recoveryUntil, TurnJournal } from "../src/turn-journal.js"
import { nativeTurnScope, type TurnState } from "../../smbot/src/agent/acp/turn-protocol.js"

function setup() {
  const home = mkdtempSync(join(tmpdir(), "isolated-host-"))
  const id = randomUUID(),
    conversationId = randomUUID()
  const scope = nativeTurnScope(conversationId, 2, 1, "agent", "host", 1, "codex", home)
  const key = { id, scope, generation: 1 }
  const frame = {
    t: "turn.start",
    ...key,
    cwd: home,
    preset: "codex",
    renewOnActivity: true,
    recoverable: true,
    employee: { ownerId: 2, agentOwnerId: 1, conversationId, agentId: "agent", hostId: "host" },
    deadline: Date.now() + 600_000,
    grantAt: Date.now(),
    text: "synthetic-work",
    history: "",
    required: false,
  } as const
  const states: TurnState[] = []
  const children: ChildProcess[] = []
  const start = (input: HostInput) => {
    const child = spawn(process.execPath, ["--import", "tsx", "apps/smbot-daemon/tests/fixtures/task-worker.ts"], {
      stdio: ["pipe", "ignore", "inherit"],
      windowsHide: true,
    })
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify(input))
    children.push(child)
    return child
  }
  const launch = vi.fn(async () => {
    throw Error("parent must not launch a stream")
  })
  const boot = (startHost: (i: HostInput) => void = start) =>
    new TurnRunner({
      home,
      nodeId: "fake",
      launch,
      log: silentLogger,
      capacity: () => 1,
      mode: () => "off",
      pairingGeneration: () => 1,
      turnControl: () => true,
      startHost,
      send: (s) => states.push(s),
    })
  const path = join(home, "turns-" + createHash("sha256").update("fake").digest("hex") + ".sqlite")
  const file = (name: string) => join(home, name)
  const prompt = () => readFileSync(file("prompt"), "utf8")
  const submitted = () => vi.waitFor(() => expect(existsSync(file("pid"))).toBe(true), { timeout: 12000 })
  const cleanup = async (runner: TurnRunner) => {
    runner.close(true)
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000)
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    await rm(home, { recursive: true, force: true, maxRetries: 4 })
  }
  return { boot, start, frame, key, states, children, launch, file, path, prompt, submitted, cleanup }
}

it("接管保留原执行者、负载与 RPC 回执，拒绝旧授权、重复投递和跨代取消", async () => {
  const t = setup()
  let runner = t.boot()
  const rpc = randomUUID()
  try {
    runner.receipts.claim(rpc, 1, Date.now())
    runner.handle(t.frame)
    await t.submitted()
    expect(runner.receipts.read([rpc], 1, Date.now())[0]?.state).toBe("running")
    for (let i = 0; i < 4; i++) {
      runner.close()
      runner = t.boot()
      expect(runner.size).toBe(1)
      runner.handle(t.frame)
      runner.handle({ t: "turn.cancel", ...t.key, generation: 2 })
      runner.handle({ t: "turn.cancel", ...t.key, scope: "b".repeat(64) })
      runner.handle({ t: "turn.sync", ...t.key, seq: 9999, grantAt: Date.now() + 1000 })
      runner.handle({ t: "turn.sync", ...t.key, seq: 0, grantAt: Date.now() + 3600000 })
      expect(t.states.at(-1)).toMatchObject({ status: "running" })
      expect(t.states.at(-1)?.recovery).toBeUndefined()
    }
    const db = new DatabaseSync(t.path)
    try {
      expect(db.prepare("SELECT grant_at FROM turn_hosts").get()?.grant_at).toBe(t.frame.grantAt)
      runner.handle({ t: "turn.sync", ...t.key, seq: 0, grantAt: Date.now() })
      expect(db.prepare("SELECT online FROM turn_hosts").get()?.online).toBe(1)
    } finally {
      db.close()
    }
    writeFileSync(t.file("finish"), "")
    await vi.waitFor(() => expect(t.states.at(-1)).toMatchObject({ status: "complete", text: "finished" }), {
      timeout: 8000,
    })
    expect(t.prompt()).toBe("x")
    expect(t.launch).not.toHaveBeenCalled()
    expect(t.children).toHaveLength(1)
    await vi.waitFor(() => expect(runner.running).toBe(0), { timeout: 8000 })
  } finally {
    await t.cleanup(runner)
  }
}, 30000)

it.each(["cancel", "revoked", "generation", "crash"])(
  "重连后 %s 只回收本轮执行树，不重发已提交的请求",
  async (action) => {
    const t = setup()
    let runner = t.boot()
    const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })
    try {
      runner.handle(t.frame)
      await t.submitted()
      const pid = Number(readFileSync(t.file("pid"), "utf8"))
      runner.close()
      runner = t.boot()
      runner.handle({ t: "turn.sync", ...t.key, seq: 0, grantAt: Date.now() })
      if (action === "cancel") {
        runner.handle({ t: "turn.cancel", ...t.key })
        runner.handle({ t: "turn.cancel", ...t.key })
      } else if (action === "revoked") writeFileSync(t.file("revoked"), "")
      else if (action === "generation") runner.paired(2)
      else t.children[0]!.kill("SIGKILL")
      await vi.waitFor(
        () =>
          expect(t.states.at(-1)).toMatchObject({
            status: "interrupted",
            stop: action === "crash" ? "unconfirmed" : "cancelled",
          }),
        { timeout: 10000 },
      )
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 6000 })
      runner.handle(t.frame)
      expect(t.prompt()).toBe("x")
      if (action !== "crash") expect(readFileSync(t.file("cancel"), "utf8")).toBe("x")
      expect(other.exitCode).toBeNull()
      expect(other.signalCode).toBeNull()
    } finally {
      other.kill("SIGKILL")
      await t.cleanup(runner)
    }
  },
  30000,
)

it("伪造凭据和迟到的旧执行者均不能抢占已撤销的提交权", async () => {
  const t = setup()
  let held!: HostInput
  let runner = t.boot((input) => {
    held = input
  })
  try {
    runner.handle(t.frame)
    const bad = t.start({ ...held, token: randomUUID() })
    await vi.waitFor(() => expect(bad.exitCode).toBe(0), { timeout: 8000 })
    runner.close()
    runner = t.boot()
    runner.replay()
    expect(t.states.at(-1)?.recovery).toBe("ready")
    const stale = t.start(held)
    await vi.waitFor(() => expect(stale.exitCode).toBe(0), { timeout: 8000 })
    expect(existsSync(t.file("prompt"))).toBe(false)
  } finally {
    await t.cleanup(runner)
  }
}, 25000)

it("跨天活动和已核实静默命令按本地时钟续期，重启或伪造未来时间不能续期", async () => {
  const t = setup()
  const runner = t.boot(() => {})
  const db = new DatabaseSync(t.path)
  try {
    runner.handle(t.frame)
    const journal = new TurnJournal(db)
    journal.submit(t.frame, "test")
    const hour = 3600000,
      now = Date.now() + 26 * hour
    const state: TurnState = {
      t: "turn.state",
      ...t.key,
      seq: 4,
      status: "running",
      text: "",
      activityAt: now - hour,
      quietCommandAt: now,
    }
    const previous = { ...journal.read(state)!, deadline: Date.now() - 25 * hour }
    expect(
      recoveryUntil({ ...state, activityAt: Date.now() - hour, quietCommandAt: undefined }, previous),
    ).toBeGreaterThan(Date.now())
    journal.recordWork(state, now)
    const end = recoveryUntil(state, journal.read(state)!)
    expect(Math.abs(end - Date.now() - 24 * hour)).toBeLessThan(2000)
    journal.recordWork({ ...state, recovery: "reading" }, now + hour)
    journal.recordWork({ ...state, activityAt: now + hour }, now)
    expect(recoveryUntil(state, journal.read(state)!)).toBe(end)
  } finally {
    db.close()
    await t.cleanup(runner)
  }
})

it("A cancelled claim cannot cross the submission fence even if the host starts late", async () => {
  const t = setup()
  let claim!: HostInput
  const runner = t.boot((input) => {
    claim = input
  })
  try {
    runner.handle(t.frame)
    runner.handle({ t: "turn.cancel", ...t.key })
    runner.handle({ t: "turn.sync", ...t.key, seq: 0, grantAt: Date.now() + 5 })
    t.start(claim)
    await vi.waitFor(() => expect(t.states.at(-1)).toMatchObject({ status: "interrupted", stop: "not_started" }), {
      timeout: 8000,
    })
    expect(existsSync(t.file("prompt"))).toBe(false)
  } finally {
    await t.cleanup(runner)
  }
}, 15000)

it("A modified request with a real launch ticket cannot submit or unlock a different prompt", async () => {
  const t = setup()
  const runner = t.boot((input) => t.start({ ...input, frame: { ...input.frame, text: "substitution" } }))
  try {
    runner.handle(t.frame)
    await vi.waitFor(() => expect(t.states.at(-1)?.recovery).toBe("ready"), { timeout: 10000 })
    expect(existsSync(t.file("prompt"))).toBe(false)
    expect(t.children).toHaveLength(1)
  } finally {
    await t.cleanup(runner)
  }
}, 15000)

it.skipIf(process.platform === "win32")(
  "冻结执行者后隔离旧代，恢复调度且不补投，迟到回写无效",
  async () => {
    const t = setup()
    let time = performance.now()
    let runner = t.boot()
    const worker = () => t.children[0]!
    try {
      runner.handle(t.frame)
      await t.submitted()
      worker().kill("SIGSTOP")
      runner.close()
      runner = t.boot()
      runner.handle({ t: "turn.cancel", ...t.key })
      const clock = vi.spyOn(performance, "now").mockImplementation(() => time)
      try {
        for (let i = 0; i < 30; i++) {
          time += 3000
          await new Promise((resolve) => setTimeout(resolve, 330))
          if (!runner.size) break
        }
        expect(runner.size).toBe(0)
        expect(t.states.at(-1)).toMatchObject({ status: "interrupted", stop: "unconfirmed" })
        const seq = t.states.at(-1)?.seq
        worker().kill("SIGCONT")
        clock.mockRestore()
        await vi.waitFor(() => expect(worker().exitCode !== null || worker().signalCode !== null).toBe(true), {
          timeout: 9000,
        })
        runner.replay()
        expect(t.states.at(-1)).toMatchObject({ seq, stop: "unconfirmed" })
        expect(t.prompt()).toBe("x")
      } finally {
        clock.mockRestore()
      }
    } finally {
      if (worker()?.exitCode === null) worker().kill("SIGCONT")
      await t.cleanup(runner)
    }
  },
  32000,
)

it.skipIf(process.platform === "win32")(
  "独立看门狗跨重启终止冻结的子进程，释放执行锁和 Agent 进程组",
  async () => {
    const { supervisedHost } = await import("../src/watchdog.js")
    const t = setup()
    let runner = t.boot((input) => {
      t.children.push(
        supervisedHost(input, ["--import", "tsx", "apps/smbot-daemon/tests/fixtures/task-worker.ts"], 300, 10),
      )
    })
    try {
      runner.handle(t.frame)
      await t.submitted()
      const pid = Number(readFileSync(t.file("pid"), "utf8"))
      t.children[0]!.kill("SIGSTOP")
      runner.close()
      runner = t.boot()
      runner.handle({ t: "turn.cancel", ...t.key })
      await vi.waitFor(() => expect(runner.size).toBe(0), { timeout: 9500 })
      expect(t.children[0]?.signalCode).toBe("SIGKILL")
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 4500 })
      expect(t.states.at(-1)?.stop).toBe("unconfirmed")
      expect(t.prompt()).toBe("x")
    } finally {
      await t.cleanup(runner)
    }
  },
  30000,
)

it("执行进程突然退出时，同时回收 ACP 另建会话的命令，保留无关进程", async () => {
  const t = setup()
  const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" })
  const runner = t.boot()
  let pid = 0
  try {
    writeFileSync(t.file("nest"), "yes")
    runner.handle(t.frame)
    await t.submitted()
    pid = Number(readFileSync(t.file("nested"), "utf8"))
    expect(pid).toBeGreaterThan(1)
    expect(() => process.kill(pid, 0)).not.toThrow()
    t.children[0]!.kill("SIGKILL")
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5500 })
    expect(other.exitCode).toBe(null)
    expect(other.signalCode).toBe(null)
  } finally {
    if (pid > 1)
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    other.kill("SIGKILL")
    await t.cleanup(runner)
  }
}, 25000)

it("冻结写事务期间断线无异常，重启等到写锁释放，原请求不会被重投", async () => {
  const t = setup()
  const runner = t.boot(() => {})
  const db = new DatabaseSync(t.path)
  try {
    runner.handle(t.frame)
    db.exec("BEGIN IMMEDIATE")
    expect(() => runner.disconnected()).not.toThrow()
    expect(runner.health({ pressure: "ok", effectiveSlots: 1 })).toMatchObject({
      pressure: "storage",
      effectiveSlots: 0,
    })
    let ready = false
    const pending = TurnRunner.awaitJournal(t.frame.cwd, "fake", () => false).then(() => {
      ready = true
    })
    await new Promise((resolve) => setTimeout(resolve, 320))
    expect(ready).toBe(false)
    db.exec("ROLLBACK")
    await pending
    expect(ready).toBe(true)
    runner.handle(t.frame)
    expect(t.launch).not.toHaveBeenCalled()
    expect(t.children).toHaveLength(0)
  } finally {
    db.close()
    await t.cleanup(runner)
  }
}, 9000)

it("故障助手无法再次启动，冷却到期只允许一次真实试运行，成功解除", async () => {
  const t = setup()
  const runner = t.boot()
  const db = new DatabaseSync(t.path)
  try {
    const { agentKey, TurnHealth } = await import("../src/turn-health.js")
    const health = new TurnHealth(db)
    const key = agentKey(t.frame)
    for (let i = 0; i < 3; i++) health.finish(key, randomUUID(), "fault")
    runner.handle(t.frame)
    await vi.waitFor(() => expect(t.states.at(-1)).toMatchObject({ status: "failed", error: "agent_cooling" }))
    expect(t.children).toHaveLength(0)
    db.prepare("UPDATE turn_circuits SET retry_at=? WHERE key=?").run(Date.now() - 1, key)
    writeFileSync(t.file("finish"), "")
    runner.handle({ ...t.frame, id: randomUUID(), grantAt: Date.now() })
    await t.submitted()
    await vi.waitFor(() => expect(health.summary().open).toBe(0), { timeout: 8000 })
    expect(t.prompt()).toBe("x")
    expect(t.states.at(-1)).toMatchObject({ status: "complete" })
  } finally {
    db.close()
    await t.cleanup(runner)
  }
}, 25000)
