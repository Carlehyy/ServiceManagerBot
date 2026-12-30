import { ownedGroups } from "../src/task-groups.js"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { Heartbeats } from "../src/watchdog.js"
import { ResourceGate } from "../src/resource-health.js"
import { TurnHealth, agentKey } from "../src/turn-health.js"
import { treeMiB } from "../src/command-processes.js"
import { DeviceSession } from "../../smbot/src/agent/acp/daemon-telemetry.js"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

it("24 小时静默仍响应心跳，休眠和回拨后重开观察窗，迟到、伪造、重放的应答无法续命", () => {
  const watch = new Heartbeats(3000, 10)
  let now = 0
  for (let i = 1; i <= 28800; i++) {
    const sequence = watch.tick((now += 3000))
    if (sequence !== i) throw Error("heartbeat lost")
    watch.receive(-i)
  }
  for (let i = 0; i < 9; i++) watch.tick((now += 3000))
  expect(watch.tick((now += 3600000))).toBe(28810)
  expect(watch.tick((now -= 7200000))).toBe(28811)
  for (let i = 0; i < 9; i++) {
    for (const bad of [-1, -28810, 28811, "-28811", -Infinity, {}]) watch.receive(bad)
    expect(watch.tick((now += 3000))).toBeDefined()
  }
  expect(watch.tick(now + 3000)).toBeUndefined()
})

const normal = { diskMiB: 2000, availableMiB: 4096, cpuPct: 42 }
it("磁盘或内存耗尽立即暂停新开任务，抖动时连续两次健康才恢复", () => {
  for (const [sample, pressure] of [
    [{ diskMiB: 255 }, "disk"],
    [{ availableMiB: 0 }, "memory"],
    [{ cpuPct: 98 }, "cpu"],
    [{ macPressure: 4 }, "memory"],
  ] as const) {
    const gate = new ResourceGate(5)
    expect(gate.read(normal).effectiveSlots).toBe(5)
    for (let i = 0; i < 20; i++) {
      expect(gate.read({ ...normal, ...sample })).toMatchObject({ effectiveSlots: 0, pressure })
      expect(gate.read(normal).effectiveSlots).toBe(0)
    }
    expect(gate.read(normal).effectiveSlots).toBe(5)
  }
})
it("采样缺失、非数、低内存和 macOS 缓存压力按保守上限接单", () => {
  const gate = new ResourceGate(4)
  expect(gate.read({}).effectiveSlots).toBe(1)
  expect(gate.read({ ...normal, cpuPct: NaN })).toMatchObject({ pressure: "unknown", effectiveSlots: 1 })
  expect(gate.read({ ...normal, availableMiB: 512 })).toMatchObject({ pressure: "memory", effectiveSlots: 1 })
  expect(gate.read({ ...normal, availableMiB: 8, macPressure: 1 }).effectiveSlots).toBe(1)
  expect(gate.read({ ...normal, availableMiB: 8, macPressure: 1 }).effectiveSlots).toBe(4)
  expect(gate.read({ ...normal, diskMiB: 256 })).toMatchObject({ pressure: "disk", effectiveSlots: 1 })
})
it("只统计本任务的进程组，忽略外部进程、重复项及坏行，环路不会导致死循环", () => {
  const rows = "8 10 2048\n9 8 1024\n9 8 1024\n10 9 512\n11 12 800000\n12 8 -100\n13 8 NaN"
  expect(treeMiB(8, rows)).toBe(4)
  expect(treeMiB(300, rows)).toBeUndefined()
})
it("每个配对和助手独立熔断，重启只准一个试运行，迟到成功不能关闭保护，失败退避封顶", () => {
  const db = new DatabaseSync(":memory:")
  try {
    let health = new TurnHealth(db)
    const frame = {
      generation: 1,
      preset: "codex",
      employee: { hostId: "h", agentOwnerId: 1, agentId: "a" },
    } as TurnStart
    const key = agentKey(frame)
    let now = Date.now()
    health.finish(key, "a", "fault", now - 61000)
    health.finish(key, "b", "fault", now)
    health.finish(key, "c", "neutral", now)
    health.finish(key, "d", "stalled", now)
    expect(health.admit(key, "e", now)).toBe(true)
    health.finish(key, "e", "fault", now)
    health = new TurnHealth(db)
    expect(health.admit(key, "g", now)).toBe(false)
    expect(health.admit(agentKey({ ...frame, generation: 2 }), "h", now)).toBe(true)
    expect(health.admit(agentKey({ ...frame, employee: { ...frame.employee!, agentId: "b" } }), "i", now)).toBe(true)
    health.finish(key, "late", "done", now)
    for (const backoff of [30, 60, 120, 240, 300, 300]) {
      now += backoff * 1000
      expect(health.admit(key, "early", now - 1)).toBe(false)
      expect(health.admit(key, "probe", now)).toBe(true)
      expect(health.admit(key, "second", now + 1)).toBe(false)
      health.finish(key, "probe", "fault", now)
    }
    now += 300000
    expect(health.admit(key, "probe", now)).toBe(true)
    health.finish(key, "probe", "neutral", now)
    expect(health.admit(key, "retry", now)).toBe(true)
    health.finish(key, "retry", "done", now)
    expect(health.admit(key, "n", now)).toBe(true)
    health.finish(key, "n", "quota", now)
    expect(health.admit(key, "n1", now + 59999)).toBe(false)
    expect(health.admit(key, "n2", now + 60000)).toBe(true)
  } finally {
    db.close()
  }
})
it("一万次事件仍限制留存，事件无命令正文，跨日清理", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const health = new TurnHealth(db)
    for (let i = 0; i < 10000; i++) health.note(String(i), "claimed", Date.now() - 90000000)
    expect(Number(db.prepare("SELECT count(*) n FROM turn_events").get()?.n)).toBeLessThan(2112)
    expect(Object.keys(db.prepare("SELECT * FROM turn_events LIMIT 1").get()!)).toEqual(["id", "at", "kind"])
    health.prune()
    expect(db.prepare("SELECT 1 FROM turn_events").get()).toBeUndefined()
  } finally {
    db.close()
  }
})
it("畸形健康数据和敏感字段不能进入后台，也不能占用序号或延长新鲜期", () => {
  const session = randomUUID(),
    device = new DeviceSession(session),
    now = Date.now()
  const sample = {
    t: "telemetry",
    session,
    seq: 1,
    sampledAt: now,
    running: 1,
    queued: 1,
    streams: 0,
    maxStreams: 3,
    rpcBusy: false,
    rssMiB: 3,
    uptimeSec: 1,
    completed: 0,
    failed: 0,
    rejected: 0,
    reconnects: 1,
    suppressed: 0,
  }
  const health = {
    effectiveSlots: 1,
    pressure: "memory",
    isolated: 0,
    suspect: 1,
    recovering: 0,
    open: 0,
    rejoined: 0,
    faults: 2,
  }
  for (const bad of [
    { path: "private" },
    { pid: 99 },
    { pressure: "custom" },
    { effectiveSlots: 4 },
    { open: -1 },
    { cpuPct: 101 },
    { peakTaskMiB: Infinity },
    { recovering: 257 },
    { suspect: 33 },
    { diskMiB: 1.1 },
  ]) {
    expect(device.ingest({ ...sample, health: { ...health, ...bad } }, now)).toBeUndefined()
  }
  expect(device.ingest({ ...sample, health }, now)?.health).toEqual(health)
  expect(device.ingest({ ...sample, health }, now + 1)).toBeUndefined()
})

it("独立进程组按子孙顺序回收，拒绝 PID 复用、已换父进程和外部组长", () => {
  const rows = new Map([
    [5, { parent: 2, group: 5, born: "old" }],
    [8, { parent: 5, group: 8, born: "old" }],
    [9, { parent: 8, group: 9, born: "old" }],
    [10, { parent: 9, group: 600, born: "old" }],
    [600, { parent: 2, group: 600, born: "old" }],
  ])
  expect(ownedGroups(5, rows, rows)).toEqual([9, 8])
  for (const change of [{ parent: 2 }, { born: "new" }, { group: 500 }]) {
    const fresh = new Map(rows)
    fresh.set(8, { ...fresh.get(8)!, ...change })
    expect(ownedGroups(5, rows, fresh)).toEqual([])
  }
})
