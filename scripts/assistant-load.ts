// npx tsx scripts/assistant-load.ts [days] — isolated, accelerated. No model, gateway or network.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import Fastify from "fastify"
import { projectAccess } from "../apps/smbot/src/admin/projects.js"
import { DailyBriefs } from "../apps/smbot/src/personal-assistant/briefs.js"
import { createSmartRoutingRuntime } from "../apps/smbot/src/smart-routing/runtime.js"
import { SmartRoutingStore } from "../apps/smbot/src/smart-routing/store.js"

const days = Number(process.argv[2] ?? 42)
assert(Number.isInteger(days) && days >= 1 && days <= 90)
const base = Date.parse("2026-12-28T00:00:00+08:00")
const dir = mkdtempSync(join(tmpdir(), "assistant-load-"))
const file = join(dir, "routing.db")
const app = Fastify()
const projects = projectAccess(app, { listPlatformAccounts: () => [1, 2].map(id => ({
  id, username: "manager" + id, name: "测试成员" + id, role: "user" as const, enabled: true, email: "", mustChangePassword: false,
})) }, join(dir, "projects.db"))
const owner = projects(1)
const original = Date.now
let now = base
let deliveries = 0, repeats = 0, decisions = 0, reports = 0, capped = 0, finished = 0

// Leave only the model nondeterminism out of the personal assistant's two-step processing.
async function infer(prompt: string) {
  if (!prompt.startsWith("智能路由超级助手")) {
    finished++
    return { text: JSON.stringify({ status: "completed", summary: "已起草，尚未签收。" }) }
  }
  const plan = prompt.includes("正常巡检") ? { action: "ignore", reason: "无异常" }
    : prompt.includes("交付改期") && !prompt.includes('"kind":"answer"')
      ? { action: "ask", reason: "需确认改期", options: ["延期", "按期"] }
      : { action: "handle", reason: "内部整理", instruction: "起草内部记录" }
  return { text: JSON.stringify(plan) }
}

async function runDay(day: number) {
  const store = new SmartRoutingStore(file, () => now)
  const runtime = createSmartRoutingRuntime(store, {
    registry: { catalog: () => ({ status: "ready", agents: new Map() }), open() { throw Error("unexpected ACP") } },
    personal: () => ({ id: "@personal", name: "超级助理", fingerprint: "test", infer }),
  })
  try {
    const briefs = new DailyBriefs(store.db, projects, id => "manager" + id)
    if (!day) {
      store.saveEnabled(1, true, store.settings(1).revision)
      store.saveAssistant(1, { ...store.assistant(1), enabled: true, agentId: "@personal", principles: "改期先确认" })
      assert(briefs.apply(1, { action: "settings", automatic: true, mine: true, revision: 0 }))
    }
    // Re-submit day one's ticket after its item and raw payload are gone.
    if (day === 8) {
      assert(!store.db.prepare("SELECT 1 FROM smart_routing_events WHERE event_id='0-0'").get())
      const original = { event_id: "0-0", thread_id: "0-0", title: "交付改期", type: "update", source: "tickets", body: "现场记录" }
      for (let i = 0; i < 100; i++) assert(runtime.ingest(1, original).replayed)
      assert.equal(store.listAttention(1, 1).items.length, 0)
    }
    const latency: number[] = []
    let task = ""
    for (let i = 0; i < 2880; i++) {
      // Ten deliveries at once on the hour, then one every 30 seconds from minute five.
      now = base + day * 86400000 + (i % 120 < 10 ? i - i % 10 : i) * 30000
      const n = i % 10 === 9 ? i - 1 : i
      const decision = n % 120 === 0 || n % 120 === 10
      const event = {
        event_id: day + "-" + n, thread_id: day + "-" + (decision ? n - n % 120 : n),
        title: decision ? "交付改期" : n % 10 === 0 ? "现场交接" : "正常巡检",
        type: "update", source: "tickets", body: n % 120 === 10 ? "现场停电，需延期" : "现场记录",
      }
      const start = performance.now()
      const result = runtime.ingest(1, event)
      latency.push(performance.now() - start)
      deliveries++
      assert.equal(result.replayed, n !== i)
      if (result.replayed) repeats++
      if (i % 120 < 9) continue
      await setImmediate()
      if (i % 120 === 60) {
        const cards = store.listAttention(1, 1).items
        assert.equal(cards.length, 1)
        const card = cards[0]!
        assert.deepEqual(card.options, [])
        assert.throws(() => runtime.answer(2, card.id, "按期"))
        if (i === 8 * 120 + 60) {
          const item = card.itemId!
          const target = { name: "交付" + day, title: "现场复验", description: "待签收", due: briefs.relativeDay(0) }
          owner.linkItem(item, target)
          owner.linkItem(item, target)
          task = owner.itemTasks([item]).get(item)!.taskId
        }
        runtime.answer(1, card.id, "延期")
        assert.throws(() => runtime.answer(1, card.id, "按期"))
        decisions++
        await setImmediate()
      }
      if (i === 12 * 120 + 10) owner.progress(task, { revision: 1, progress: 70, action: "block", note: "缺签收单" })
      if (i % 10 === 9) briefs.tick()
      if (i === 18 * 120 + 9) {
        const view = briefs.view(1)
        if (day % 7 < 5) {
          const am = view.morning!, pm = view.evening!
          assert(am && pm)
          assert.equal(am.rows.find(r => r.task?.taskId === task)?.task?.progress, 0)
          const row = pm.rows.find(r => r.task?.taskId === task)
          assert.equal(row?.before?.progress, 0)
          assert.equal(row?.task?.progress, 70)
          assert.equal(row?.task?.reason, "缺签收单")
          assert(pm.rows.some(r => r.items.some(i => i.state === "等我决定")))
          assert(pm.rows.slice(0, 12).some(r => r.items.some(i => i.answer === "延期")))
          reports += 2
          capped += Number(am.truncated) + Number(pm.truncated)
        } else assert(!view.morning && !view.evening)
        assert.equal(briefs.view(2).dates.length, 0)
      }
    }
    assert.equal(store.listAttention(1, 1).items.length, 0)
    assert.equal(store.db.prepare("SELECT count(*) n FROM sr_items WHERE status!='completed'").get()?.n, 0)
    assert.equal(finished, (day + 1) * 264)
    latency.sort((a, b) => a - b)
    console.log(JSON.stringify({ day: day + 1, deliveries, repeats, decisions, finished, reports, capped,
      p95ms: +latency[Math.floor(latency.length * 0.95)]!.toFixed(3),
      heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
      dbMB: Math.round(statSync(file).size / 1048576), rssMB: Math.round(process.memoryUsage().rss / 1048576) }))
  } finally {
    await runtime.close()
    store.close()
  }
}

try {
  Date.now = () => now
  for (let day = 0; day < days; day++) await runDay(day)
} finally {
  Date.now = original
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}
