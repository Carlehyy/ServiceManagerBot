import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { OperationsHistory } from "../src/operations-history.js"

const day = 86_400_000
const host = { id: "host", ownerId: 1, online: true }
const channel = { id: "webhook", ownerId: 1 }
it("北京时间跨日归入受理日，重启不重复取样、不补停机时段，只保留 90 个自然日", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ops-history-"))
  const file = path.join(root, "stats.db")
  let at = Date.parse("2026-01-01T23:59:50+08:00")
  let store = new OperationsHistory(file, () => at)
  try {
    store.sample([host], [channel])
    const done = store.count(1, channel.id, "accepted")
    at += 20_000
    done!("sent", 20_000)
    store.sample([{ ...host, online: false }], [channel])
    store.close()
    store = new OperationsHistory(file, () => at)
    store.sample([host], [channel])
    expect(store.read("hosts", [host]).days).toEqual([
      { id: host.id, date: "2026-01-01", samples: 1, online: 1 },
      { id: host.id, date: "2026-01-02", samples: 1, online: 0 },
    ])
    expect(store.read("channels", [channel]).days).toMatchObject([
      { date: "2026-01-01", sent: 1, elapsedMs: 20_000 }, { date: "2026-01-02", accepted: 0 },
    ])
    expect(store.read("hosts", [{ ...host, ownerId: 2 }]).days).toEqual([])
    at += 88 * day
    store.sample([host], [])
    expect(store.read("hosts", [host]).days).toHaveLength(3)
    at += day
    store.sample([], [])
    expect(store.read("hosts", [host]).days).toHaveLength(2)
    store.close()
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      for (const table of ["host_days", "channel_days"]) {
        expect(db.prepare("SELECT min(date) AS oldest FROM " + table).get()?.oldest).toBe("2026-01-02")
      }
    } finally { db.close() }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

it("每日汇总升级后继续可用，旧汇总没有可还原的单条明细", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ops-history-upgrade-"))
  const file = path.join(root, "stats.db")
  const at = Date.parse("2026-01-02T04:00:00Z")
  let store = new OperationsHistory(file, () => at)
  try {
    store.count(1, channel.id, "accepted")!("sent", 500)
    store.close()
    const older = new DatabaseSync(file)
    try { older.exec("DROP TABLE channel_latest") } finally { older.close() }

    store = new OperationsHistory(file, () => at)
    expect(store.read("channels", [channel]).days).toMatchObject([{ accepted: 1, sent: 1 }])
    expect(store.latestChannel(1, channel.id)).toBeUndefined()
    store.count(1, channel.id, "accepted")!("sent", 600)
    expect(store.latestChannel(1, channel.id)).toEqual({ last: at, outcome: "sent" })
    expect(store.read("channels", [channel]).days).toMatchObject([{ accepted: 2, sent: 2 }])
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

it("同一毫秒的晚到回复不覆盖新记录，未结束的结果重启后保持未确认", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ops-history-restart-"))
  const file = path.join(root, "stats.db")
  const at = Date.parse("2026-01-02T04:00:00Z")
  let store = new OperationsHistory(file, () => at)
  try {
    const older = store.count(1, channel.id, "accepted")!
    store.count(1, channel.id, "busy")
    older("sent", 100)
    store.count(1, channel.id, "duplicates", at + 1)
    expect(store.latestChannel(1, channel.id)).toEqual({ last: at, outcome: "busy" })
    expect(store.read("channels", [channel]).days).toMatchObject([{ accepted: 1, sent: 1, busy: 1, duplicates: 1 }])
    const pending = store.count(1, channel.id, "accepted", at + 500)!
    store.close()
    store = new OperationsHistory(file, () => at)
    pending("sent", 50)
    expect(store.latestChannel(1, channel.id)).toEqual({ last: at + 500, outcome: "unconfirmed" })
    expect(store.latestChannel(2, channel.id)).toBeUndefined()
    store.removeLatestChannel(1, channel.id)
    expect(store.latestChannel(1, channel.id)).toBeUndefined()
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

it("每分钟采样一次，写入失败降级，下一次成功采样恢复，关闭后不再采集", () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T03:00:00Z") })
  const warn = vi.fn()
  const store = new OperationsHistory(":memory:", () => Date.now(), warn)
  try {
    const hosts = vi.fn(() => [host])
    store.start(hosts, () => [])
    hosts.mockImplementationOnce(() => { throw Error("failed") })
    vi.advanceTimersByTime(60_000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(() => store.read("hosts", [host])).toThrow()
    vi.advanceTimersByTime(60_000)
    expect(store.read("hosts", [host]).days).toMatchObject([{ samples: 2 }])
    store.close()
    vi.advanceTimersByTime(60_000)
    expect(hosts).toHaveBeenCalledTimes(3)
  } finally { store.close(); vi.useRealTimers() }
})
