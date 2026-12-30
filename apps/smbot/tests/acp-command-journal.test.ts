import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { it, expect } from "vitest"
import { CommandJournal } from "../src/agent/acp/command-journal.js"
import { RECEIPT_RETENTION } from "../src/agent/acp/command-protocol.js"

it("最近记录只展示八项，独立保留核对信息和采样冷却，撤销清空", () => {
  const journal = new CommandJournal()
  try {
    const pending = randomUUID()
    journal.begin(pending, "a", 1, "refreshTelemetry", 1000, false, true)
    journal.finish(pending, "unknown", 1020)
    for (let i = 0; i < 40; i++) {
      const id = randomUUID()
      journal.begin(id, "a", 1, "inspect", 1001 + i, false, true)
      journal.finish(id, "succeeded", 1042)
    }
    expect(journal.list("a", 1, 2000)).toHaveLength(8)
    expect(journal.cooling("a", 1, 3999)).toBe(true)
    expect(journal.cooling("a", 1, 4000)).toBe(false)
    expect(journal.list("a", 2, 2000)).toEqual([])
    expect(journal.pending("a", 1, 2000)).toEqual([pending])
    expect(journal.pending("a", 2, 2000)).toEqual([])
    journal.forget("a")
    expect(journal.list("a", 1, 2000)).toEqual([])
    expect(journal.pending("a", 1, 2000)).toEqual([])
  } finally { journal.close() }
})

it("合并周期性查询，保留失败、写操作和人工采样", () => {
  const journal = new CommandJournal()
  try {
    const add = (now: number, background: boolean, fail = false) => {
      const id = randomUUID()
      journal.begin(id, "a", 1, now === 1000 ? "refreshTelemetry" : "openbot", now, background, true)
      journal.finish(id, fail ? "failed" : "succeeded", now)
    }
    add(1000, false)
    add(1001, false)
    add(1002, true, true)
    for (let i = 0; i < 30; i++) add(1010 + i, true)
    expect(journal.list("a", 1, 2000).map(row => row.sentAt)).toEqual([1039, 1002, 1001, 1000])
    expect(journal.list("a", 1, 1802000)).toEqual([])
  } finally { journal.close() }
})

it("平台重启将未完成记录列入核对，拒绝错代、跨节点、过期、终态反转和泄漏 ID", () => {
  const dir = mkdtempSync(join(tmpdir(), "command-db-"))
  const file = join(dir, "commands.sqlite")
  let journal = new CommandJournal(file)
  try {
    const id = randomUUID()
    journal.begin(id, "a", 7, "install", 1000, false, true)
    journal.accept(id, 1003)
    journal.close()
    journal = new CommandJournal(file)
    const result = [{ id, state: "succeeded" as const }]
    journal.reconcile("b", 7, result, 1010)
    journal.reconcile("a", 6, result, 1011)
    expect(journal.list("a", 7, 2000)).toMatchObject([{ state: "unknown", checking: true }])
    journal.reconcile("a", 7, [{ id, state: "running" }], 2001)
    expect(journal.pending("a", 7, 2010)).toEqual([])
    expect(journal.pending("a", 7, 7010)).toEqual([id])
    journal.reconcile("a", 7, result, 7020)
    journal.reconcile("a", 7, [{ id, state: "failed" }], 7021)
    expect(journal.finish(id, "failed", 7022)).toBe(false)
    expect(journal.list("a", 7, 7030)).toEqual([{ method: "install", sentAt: 1000, acceptedMs: 3, state: "succeeded", reconciledAt: 7020 }])
    journal.sweep(1000 + RECEIPT_RETENTION)
    expect(journal.list("a", 7, 7030)).toEqual([])
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }) }
})

it("损坏的记录库不允许开始指令，不擅自重建", () => {
  const dir = mkdtempSync(join(tmpdir(), "command-db-"))
  const file = join(dir, "commands.sqlite")
  writeFileSync(file, "bad".repeat(200))
  const journal = new CommandJournal(file)
  try {
    expect(journal.begin(randomUUID(), "a", 1, "install", 10, false, true)).toBe(false)
    expect(journal.list("a", 1, 10)).toEqual([])
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }) }
})
