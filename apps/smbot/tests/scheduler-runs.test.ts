/** 执行记录（scheduler_runs.jsonl）：串行追加、容错读取、裁剪、投递状态汇总。 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  KEPT_RUN_RECORDS, MAX_RUN_RECORDS, appendSchedulerRun, deliveryStatusOf, newRunId, readSchedulerRuns,
  type SchedulerRunRecord,
} from "../src/features/scheduler-runs.js"

const tmp = () => mkdtempSync(path.join(tmpdir(), "smbot-runs-"))

function rec(over: Partial<SchedulerRunRecord> = {}): SchedulerRunRecord {
  return {
    run_id: newRunId(), task_id: "t1", label: "任务", fired_at: "2026-11-29 09:00:00", finished_at: "2026-11-29 09:00:02",
    duration_ms: 2000, status: "ok", attempts: 1, trigger: "cron", result: "完成", recipients: [], delivery_status: "none",
    ...over,
  }
}

describe("scheduler-runs", () => {
  it("newRunId 形如 run_<base36 毫秒>_<6 位十六进制>", () => {
    expect(newRunId(new Date("2026-11-29T01:00:00Z"))).toMatch(/^run_[0-9a-z]+_[0-9a-f]{6}$/)
  })

  it("并发追加串行化：行数与内容完整，读取最新在前", async () => {
    const file = path.join(tmp(), "runs.jsonl")
    const records = Array.from({ length: 20 }, (_, i) => rec({ task_id: `t${i}` }))
    await Promise.all(records.map((r) => appendSchedulerRun(file, r)))
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect(lines).toHaveLength(20)
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow()
    const all = await readSchedulerRuns(file, { limit: 50 })
    expect(all).toHaveLength(20)
    expect(new Set(all.map((r) => r.task_id)).size).toBe(20)
    // 串行追加顺序 = 调用顺序（同一微任务链），读取反转后应为倒序
    expect(all.map((r) => r.task_id)).toEqual(records.map((r) => r.task_id).reverse())
  })

  it("读取：按任务过滤、limit 生效、坏行/非对象行跳过、文件不存在返回空", async () => {
    const file = path.join(tmp(), "runs.jsonl")
    writeFileSync(file, [
      JSON.stringify(rec({ task_id: "a", run_id: "r1", result: "一" })),
      "{坏行",
      "",
      "[1,2,3]",
      JSON.stringify(rec({ task_id: "b", run_id: "r2", result: "二" })),
      JSON.stringify(rec({ task_id: "a", run_id: "r3", result: "三" })),
    ].join("\n") + "\n", "utf8")
    const a = await readSchedulerRuns(file, { taskId: "a" })
    expect(a.map((r) => r.run_id)).toEqual(["r3", "r1"])
    const one = await readSchedulerRuns(file, { limit: 1 })
    expect(one.map((r) => r.run_id)).toEqual(["r3"])
    expect(await readSchedulerRuns(path.join(tmp(), "missing.jsonl"))).toEqual([])
  })

  it("超过 5000 条追加后原子裁剪为最近 4000 条（保留最后一条新记录）", async () => {
    const dir = tmp()
    const file = path.join(dir, "runs.jsonl")
    const old = Array.from({ length: MAX_RUN_RECORDS }, (_, i) => JSON.stringify(rec({ run_id: `old${i}` })))
    writeFileSync(file, old.join("\n") + "\n", "utf8")
    const last = rec({ run_id: "newest" })
    await appendSchedulerRun(file, last)
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect(lines).toHaveLength(KEPT_RUN_RECORDS)
    expect(lines.at(-1)).toContain("\"newest\"")
    expect(lines[0]).toContain(`"old${MAX_RUN_RECORDS - KEPT_RUN_RECORDS + 1}"`)
    // 裁剪后继续追加不会再次触发裁剪
    await appendSchedulerRun(file, rec({ run_id: "after" }))
    const after = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect(after).toHaveLength(KEPT_RUN_RECORDS + 1)
  })

  it("投递状态汇总：无收件人 none；全成功 ok；部分 partial；全失败 failed", () => {
    expect(deliveryStatusOf([])).toBe("none")
    expect(deliveryStatusOf([{ id: "a", status: "sent" }, { id: "b", status: "sent" }])).toBe("ok")
    expect(deliveryStatusOf([{ id: "a", status: "sent" }, { id: "b", status: "failed" }])).toBe("partial")
    expect(deliveryStatusOf([{ id: "a", status: "failed" }, { id: "b", status: "skipped" }])).toBe("failed")
  })
})
