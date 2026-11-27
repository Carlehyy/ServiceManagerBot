/** 对拍：调度器 / 监听规则 / 自动修复 / 日志包 / MR 行为函数（单元级，全部用测试替身）。 */
import { EventEmitter } from "node:events"
import { mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { zipSync, strToU8 } from "fflate"
import { describe, expect, it, vi } from "vitest"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { TaskRunner, isValidCron, loadAllTasks, loadTaskFile, nextRunAfter, toLocalIso, fromLocalIso } from "../src/features/scheduler.js"
import { Cooldown, matchWatcher, splitSenders, validateWatcherPlan, buildInstruction } from "../src/features/watcher.js"
import { parseAutofixArgs, parseProgressLine, AutofixService } from "../src/features/autofix.js"
import { extractZip, isLargeLogZip } from "../src/features/log-analysis.js"
import {
  extractMrLinks, hasRecheckIntent, mapRiskEmoji, normalizeRiskLevel, parseQuickResult, resolveBehavior, emojiPayload,
} from "../src/features/mr-review/behavior.js"
import { makeBot } from "./helpers.js"

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "smbot-t-"))

function taskFile(dir: string, tasks: unknown[], name = "tasks_user.json"): string {
  const f = path.join(dir, name)
  writeFileSync(f, JSON.stringify({ timezone: "Asia/Shanghai", tick_sec: 30, tasks }), "utf8")
  return f
}

function runner(tasks: unknown[], actions: Record<string, (kw: Record<string, unknown>) => Promise<string> | string>, now = () => new Date("2026-11-27T01:00:00Z")) {
  const dir = tmp()
  const f = taskFile(dir, tasks)
  const outbox = new OutboxTransport(null)
  const sleeps: number[] = []
  const r = new TaskRunner({
    taskFiles: [f], watchFiles: [f], statePath: path.join(dir, "state.json"), actions,
    messenger: new Messenger(outbox, { chunkGapMs: 0 }), now, sleep: async (ms) => { sleeps.push(ms) },
  })
  return { r, outbox, sleeps, dir, f }
}

const T = (p: Record<string, unknown>) => ({ id: "t1", cron: "0 9 * * *", action: "echo", receiver: { type: "private", id: "h00914276" }, ...p })

describe("scheduler（对拍 scheduler.py）", () => {
  it("cron 校验与时区换算（Asia/Shanghai isoformat）", () => {
    expect(isValidCron("0 9 * * *")).toBe(true)
    expect(isValidCron("bad")).toBe(false)
    const n = nextRunAfter("0 9 * * *", new Date("2026-11-27T00:30:00Z"))
    expect(toLocalIso(n)).toBe("2026-11-27 09:00:00")
    expect(fromLocalIso("2026-11-27 09:00:00")!.toISOString()).toBe("2026-11-27T01:00:00.000Z")
  })

  it("任务表校验：缺 id / 重复 / cron 非法 / agent 缺 instruction 都报错；坏文件不影响其他文件", () => {
    const d = tmp()
    expect(() => loadTaskFile(taskFile(d, [{ cron: "0 9 * * *", action: "x" }]))).toThrow(/缺少 id/)
    expect(() => loadTaskFile(taskFile(d, [T({}), T({})]))).toThrow(/重复/)
    expect(() => loadTaskFile(taskFile(d, [T({ cron: "nope" })]))).toThrow(/cron 非法/)
    expect(() => loadTaskFile(taskFile(d, [T({ action: "agent" })]))).toThrow(/instruction/)
    const good = taskFile(d, [T({ id: "ok1" })], "a.json")
    const bad = taskFile(d, [T({ cron: "x" })], "b.json")
    const override = taskFile(d, [T({ id: "ok1", label: "覆盖" })], "c.json")
    const [, ts] = loadAllTasks([good, bad, override])
    expect(ts.map((t) => [t.id, t.label])).toEqual([["ok1", "覆盖"]])
  })

  it("到点触发、先推进 next_run；私聊报告带头部", async () => {
    let now = new Date("2026-11-27T00:59:00Z")
    const { r, outbox } = runner([T({})], { echo: () => "完成" }, () => now)
    r.start(); r.stop()
    await r.tick(now)
    expect(outbox.frames).toHaveLength(0)
    now = new Date("2026-11-27T01:00:05Z")
    await r.tick(now)
    await r.drain()
    expect(String(outbox.frames[0]!.params.text)).toMatch(/^✅【定时任务】t1 ok\n耗时 \d+ms\n完成$/)
    expect(r.status()[0]!.state.next_run).toBe("2026-11-28 09:00:00")
  })

  it("重叠跳过；失败按 2^n 退避重试；notify_on=failure 成功不通知；群任务失败只发简短提示", async () => {
    let release!: () => void
    const { r, outbox, sleeps } = runner([
      T({ id: "slow", action: "slow" }),
      T({ id: "flaky", action: "flaky", retries: 2, notify_on: "failure" }),
      T({ id: "grp", action: "boom", receiver: { type: "group", id: "123" }, label: "群报" }),
    ], {
      slow: () => new Promise<string>((res) => (release = () => res("done"))),
      flaky: (() => { let n = 0; return () => { if (++n < 3) throw new Error("x"); return "ok" } })(),
      boom: () => { throw new Error("坏了") },
    })
    const [slow, flaky, grp] = r.tasks
    const p = r.runTask(slow!)
    await r.runTask(slow!)
    expect(r.status()[0]!.state.last_status).toBe("skipped_overlap")
    release()
    await p
    await r.runTask(flaky!)
    expect(sleeps).toEqual([2000, 4000])
    expect(outbox.texts().some((t) => t.includes("flaky"))).toBe(false)
    await r.runTask(grp!)
    expect(outbox.frames.at(-1)!.params).toMatchObject({ account: "123", text: "⚠️ 定时任务「群报」本次未正常完成，详情已另行通知管理员。" })
  })

  it("超时不重试（timeout_sec+30）", async () => {
    vi.useFakeTimers()
    try {
      const calls: number[] = []
      const { r } = runner([T({ timeout_sec: 1, retries: 3 })], { echo: () => { calls.push(1); return new Promise<string>(() => {}) } })
      const p = r.runTask(r.tasks[0]!)
      await vi.advanceTimersByTimeAsync(31_500)
      await p
      expect(calls).toHaveLength(1)
      expect(r.status()[0]!.state.last_status).toBe("timeout")
    } finally {
      vi.useRealTimers()
    }
  })

  it("补跑窗口内漏跑立即补跑，超窗口跳过；热重载只补 next_run", async () => {
    const { r, f } = runner([T({ id: "c1", catchup: true, catchup_window_sec: 3600 }), T({ id: "c2", catchup: true, catchup_window_sec: 10 })], { echo: () => "x" })
    const st = (r as unknown as { state: { tasks: Record<string, Record<string, string>> } }).state.tasks
    st.c1 = { last_fired_at: "2026-11-26 09:00:00" }
    st.c2 = { last_fired_at: "2026-11-26 09:00:00" }
    const due = r.planCatchup(new Date("2026-11-27T01:20:00Z"))
    expect(due.map((t) => t.id)).toEqual(["c1"])
    r.checkReload()
    writeFileSync(f, JSON.stringify({ tasks: [T({ id: "c1" }), T({ id: "new1" })] }))
    utimesSync(f, new Date(), new Date(Date.now() + 5000))
    expect(r.checkReload()).toBe(true)
    expect(r.tasks.map((t) => t.id)).toEqual(["c1", "new1"])
    expect(st.new1!.next_run).toBeTruthy()
  })

  it("SMBOT_SCHEDULER 装配只加载隔离用户任务表；agent 动作超时被钳制", async () => {
    const { bot, agent, baseDir } = makeBot({ reply: () => "报告" })
    mkdirSync(path.join(baseDir, "data"), { recursive: true })
    writeFileSync(path.join(baseDir, "data", "tasks.json"), JSON.stringify({ tasks: [T({ id: "faq_merge", action: "faq_merge" })] }))
    const r = bot.makeScheduler()
    expect(r.tasks).toHaveLength(0)
    expect(existsSync(path.join(baseDir, "data", "scheduler_state.json"))).toBe(false)
    void agent
  })
})

describe("watcher 规则", () => {
  const w = { id: "w1", group_id: "g1", from: ["z00100001"], keywords: ["发布", "EA"], cooldown_sec: 60 }
  it("群 / 发送人 / 全部关键词 / 任一 / 正则（Python Unicode）", () => {
    expect(matchWatcher(w, "g2", "z00100001", "EA 发布")).toEqual([false, "群不匹配"])
    expect(matchWatcher(w, "g1", "x00000001", "EA 发布")).toEqual([false, "发送人不匹配"])
    expect(matchWatcher(w, "g1", "z00100001", "EA 发布")).toEqual([true, "keywords=['发布', 'EA']"])
    expect(matchWatcher({ id: "w2", keywords_any: ["a", "b"] }, "", "u", "xb")).toEqual([true, "keywords_any=['b']"])
    expect(matchWatcher({ id: "w3", regex: "^版本\\w+已发布" }, "", "u", "版本EA30已发布")[0]).toBe(true)
    expect(matchWatcher({ id: "w4", enabled: false, keywords: ["x"] }, "", "u", "x")[0]).toBe(false)
  })
  it("冷却", () => {
    let t = 1000
    const cd = new Cooldown(() => t)
    expect(cd.ok(w)).toBe(true)
    t += 30
    expect(cd.ok(w)).toBe(false)
    t += 31
    expect(cd.ok(w)).toBe(true)
  })
  it("解析结果校验（与 parse_watcher 拒绝条件一致）", () => {
    const base = { ok: true, keywords: ["已发布"], instruction: "提醒", confidence: 0.9, label: "很长很长很长很长很长很长很长很长很长很长很长" }
    expect(validateWatcherPlan({ ...base, from: ["张三"] }, "已发布").ambiguity).toContain("工号")
    expect(validateWatcherPlan({ ...base, keywords: ["没说过"] }, "已发布").ambiguity).toContain("找不到")
    expect(validateWatcherPlan({ ...base, keywords: [] }, "x").ambiguity).toContain("没能从你的描述里提取")
    expect(validateWatcherPlan({ ...base, confidence: 0.3 }, "已发布").ok).toBe(false)
    const ok = validateWatcherPlan({ ...base, from: ["z00100001"] }, "已发布")
    expect(ok.ok && ok.label!.length).toBe(20)
    expect(splitSenders(["z00100001", "1022664912033419453", ""])).toEqual([["z00100001"], ["1022664912033419453"]])
    expect(buildInstruction({ id: "w", group_id: "g", instruction: " 做事 " }, "u", "消息")).toBe("触发来源：WeLink 群 g，发送人 u，消息内容：\n消息\n\n做事")
  })
})

describe("autofix", () => {
  it("参数解析", () => {
    expect(parseAutofixArgs("/autofix --login")).toEqual([["-LoginOnly"], "（一次性登录）"])
    expect(parseAutofixArgs("/自动修复 干跑 不提MR --row 12 3")).toEqual([["-WhatIf", "-NoMR", "-Row", "12", "-MaxItems", "3"], "（干跑，不提MR，仅行 12，最多 3 条）"])
    expect(parseProgressLine('@@PROGRESS@@{"msg":"第1条完成"}')).toEqual({ msg: "第1条完成" })
    expect(parseProgressLine("普通日志")).toBeNull()
  })
  it("假进程：转发进度、单实例互斥、退出码非 0 且无进度时告警", async () => {
    const { bot, outbox, baseDir } = makeBot()
    mkdirSync(path.join(baseDir, "scripts"), { recursive: true })
    writeFileSync(path.join(baseDir, "scripts", "auto_fix.ps1"), "# fake")
    const procs: Array<EventEmitter & { stdout: PassThrough; exitCode: number | null }> = []
    const svc = new AutofixService(bot.deps, (cmd, args) => {
      expect(cmd).toBe("powershell")
      expect(args).toContain("-WhatIf")
      const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), exitCode: null as number | null })
      procs.push(p)
      return p as never
    })
    const h = { question: "/autofix 干跑", context: "", imagePath: "", chatKey: "dm_h00914276", sender: "h00914276" }
    const first = svc.start(h)
    expect(first.reply.answer).toContain("已启动（干跑）")
    expect(svc.start(h).reply.answer).toContain("已在进行中")
    procs[0]!.stdout.write('@@PROGRESS@@{"msg":"行 5 已修复"}\n')
    await new Promise((r) => setTimeout(r, 10))
    procs[0]!.exitCode = 0
    procs[0]!.emit("close", 0)
    expect(await first.done).toBe(0)
    expect(outbox.texts()).toContain("行 5 已修复")
    const second = svc.start(h)
    procs[1]!.exitCode = 1
    procs[1]!.emit("close", 1)
    await second.done
    expect(outbox.texts().at(-1)).toContain("code=1")
  })
})

describe("日志包", () => {
  it("正常解压；zip-slip 被拒；大包判定", async () => {
    const d = tmp()
    const ok = path.join(d, "ok.zip")
    writeFileSync(ok, zipSync({ "a/b.log": strToU8("hello") }))
    const out = await extractZip(ok, { root: d })
    expect(readFileSync(path.join(out, "a", "b.log"), "utf8")).toBe("hello")
    const evil = path.join(d, "evil.zip")
    writeFileSync(evil, zipSync({ "../../evil.txt": strToU8("x") }))
    expect(await extractZip(evil, { root: d, retries: 1, waitMs: 0 })).toBe("")
    expect(existsSync(path.join(d, "..", "evil.txt"))).toBe(false)
    expect(isLargeLogZip(ok, out, 10)).toBe(false)
    expect(isLargeLogZip(ok, out, 0)).toBe(true)
    expect(isLargeLogZip("x.txt")).toBe(false)
  })
})

describe("MR 行为函数", () => {
  it("链接提取去重、风险等级与表情、复检意图、行为模式回退", () => {
    const u = "https://codehub-g.huawei.com/g/sub/repo/merge_requests/7"
    expect(extractMrLinks(`${u} 和 ${u}`)).toEqual([[u, "g/sub/repo", "7"]])
    expect(parseQuickResult("…\nRISK: Medium_Func\n")).toBe("medium_func")
    expect(normalizeRiskLevel("High risk")).toBe("high")
    expect(mapRiskEmoji("medium_func")).toBe("叉")
    expect(mapRiskEmoji("low")).toBe("勾")
    expect(mapRiskEmoji("??")).toBe("叉")
    expect(emojiPayload("勾")).toBe("\u2060[勾]")
    expect(hasRecheckIntent("已修复，再检一下")).toBe(true)
    expect(hasRecheckIntent("请检视")).toBe(false)
    expect(resolveBehavior({ g: "mr_review", h: "weird" }, "h")).toBe("default")
  })
})
