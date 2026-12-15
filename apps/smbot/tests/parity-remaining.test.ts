/** 对拍：进度汇总、保护链、续跑、模块扫描、记录完整性、附件下载降级、问答记录（SDK/Fallback/Pi、FAQ 审核已退役删除）。 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { ModuleScanner, WEITSM_MODULES, buildModulesDesc } from "../src/features/modules.js"
import { BizIntegrity } from "../src/features/records.js"
import {
  chatKeyBelongsToGroup, scanChatMrs, findChatMsg, parseProgressTimeRange, parseProgressIntent, progressIntentPrefilter,
} from "../src/features/mr-review/behavior.js"
import { collectOwnerDigestCandidates, formatOwnerDigest } from "../src/features/mr-review/digest.js"
import {
  classifyResumeAction, classifyResumeScan, reviewInjectAllow, collectResumePending, resolveMrNumber,
} from "../src/features/mr-review/resume.js"
import { planAutoResolve, planReplyVerdicts, applyAutoResolve, archiveBadSmells, smellsFromReply } from "../src/features/mr-review/protection.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import { gatewayDownloader } from "../src/chat/download.js"
import { dataMode, isolatedOrShared, recordsDir } from "../src/paths.js"
import { ADMIN, USER, MR_GID, makeBot, msg } from "./helpers.js"

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "smbot-rem-"))

describe("编排：普通问答写入隔离 records（FAQ 写入/审核已下线）", () => {
  it("管理员普通问题走模型回答，记录 questions/chat；不再产生 FAQ pending", async () => {
    const { bot, outbox } = makeBot({ reply: () => "这是模型答案" })
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, text: "普通问题请回答" }))
    expect(outbox.texts().at(-1)).toContain("这是模型答案")
    expect(readFileSync(bot.records.questions, "utf8")).toContain("普通问题请回答")
    expect(readFileSync(bot.records.chat, "utf8")).toContain("普通问题请回答")
    expect(bot.records.dir).toContain("smbot-dev")
  })
})

describe("模块扫描 / 记录完整性 / 下载降级", () => {
  it("扫描一级 git 子仓并检测变化；源目录不存在时为空操作", () => {
    const root = tmp()
    const missing = new ModuleScanner(path.join(root, "nope"))
    expect(missing.scan()).toBe(false)
    const src = path.join(root, "src")
    mkdirSync(path.join(src, "weDeploy_backend", "desk", ".git"), { recursive: true })
    const sc = new ModuleScanner(src)
    expect(sc.scan()).toBe(true)
    expect(sc.repos.weDeploy_backend).toEqual(["desk"])
    expect(sc.desc).toContain("WeITSM-部署桌面")
    mkdirSync(path.join(src, "weDeploy_backend", "cli", ".git"), { recursive: true })
    expect(sc.scan()).toBe(true)
    expect(sc.repos.weDeploy_backend).toEqual(["cli", "desk"])
    expect(Object.keys(WEITSM_MODULES)).toHaveLength(9)
    expect(buildModulesDesc(sc.repos)).toContain("desk")
  })

  it("完整性检查只告警并刷新基线；记录写入隔离目录", () => {
    const dir = tmp()
    const f = path.join(dir, "watchers.json")
    writeFileSync(f, "{}", "utf8")
    const biz = new BizIntegrity([f])
    biz.refresh()
    expect(biz.check()).toEqual([])
    const later = new Date(Date.now() + 2000)
    utimesSync(f, later, later)
    expect(biz.check()).toEqual(["watchers.json"])
    expect(biz.check()).toEqual([])
    expect(recordsDir(dir, "isolated")).toContain("smbot-dev")
    expect(isolatedOrShared(dir, "data/FAQ.md", "isolated")).toContain("smbot-dev")
    expect(dataMode({})).toBe("isolated")
  })

  it("未连网关时下载返回空；已连接则等待本地文件", async () => {
    const empty = gatewayDownloader({ connected: false, sendAction: async () => {}, waitAction: async () => ({}) } as never)
    expect(await empty("u", "c", "f.bin")).toBe("")
    const local = path.join(tmp(), "att.bin")
    writeFileSync(local, "data")
    const gw = {
      connected: true,
      sendAction: async () => {},
      waitAction: async () => ({ result: local }),
    }
    const got = await gatewayDownloader(gw as never)("u", "c", "att.bin")
    expect(got).toBe(local)
  })
})

describe("MR 进度汇总 / owner 摘要 / 续跑命令", () => {
  it("chatKey 兼容 g:{gid} 与 group_{gid}_*；扫描两条路径都能命中", () => {
    expect(chatKeyBelongsToGroup(`g:${MR_GID}`, MR_GID)).toBe(true)
    expect(chatKeyBelongsToGroup(`group_${MR_GID}_${USER}`, MR_GID)).toBe(true)
    expect(chatKeyBelongsToGroup(`group_other_${USER}`, MR_GID)).toBe(false)
    const dir = tmp()
    const chat = path.join(dir, "chat.jsonl")
    const url = "https://codehub-g.huawei.com/team/repo/merge_requests/88"
    const lines = [
      { ts: "2026-11-27 08:00:00", msgId: "m1", sender: USER, content: url, chatKey: `g:${MR_GID}` },
      { ts: "2026-11-27 09:00:00", msgId: "m2", sender: USER, content: "https://codehub-g.huawei.com/team/repo/merge_requests/89", chatKey: `group_${MR_GID}_${USER}` },
    ]
    writeFileSync(chat, lines.map((x) => JSON.stringify(x)).join("\n") + "\n")
    const found = scanChatMrs(chat, MR_GID, new Date("2026-11-27T00:00:00"), "p_smbot")
    expect(found.map((x) => x[2]).sort()).toEqual(["88", "89"])
    expect(findChatMsg(chat, MR_GID, "m2")?.content).toContain("89")
  })

  it("时间范围与 intent 解析；owner 摘要格式；候选过滤", () => {
    // 固定 now（本地 15:00）：默认「今天 9:00 起」在本地 9 点前会晚于当前时间，用例不能依赖运行时刻。
    const now = new Date(2026, 10, 27, 15, 0, 0)
    const [dt, label] = parseProgressTimeRange("今天的进度", now)
    expect(label).toMatch(/今日|今天|上午|下午|本/)
    expect(dt.getTime()).toBeLessThanOrEqual(now.getTime())
    const d = parseProgressIntent("INTENT:QUEUE\nTIME:TODAY\nLIST:NO\nEVIDENCE:k")
    expect(d.ok).toBe(true)
    expect(d.intent).toBe("QUEUE")
    expect(progressIntentPrefilter("检视队列")).toBe(true)
    const cands = collectOwnerDigestCandidates({
      groups: [MR_GID],
      state: {
        "team/repo#1": { status: "done", group_id: MR_GID, finished_ts: Date.now() / 1000 },
        "team/repo#2": { status: "running", group_id: MR_GID, finished_ts: Date.now() / 1000 },
        "team/repo#3": { status: "done", group_id: "other", finished_ts: Date.now() / 1000 },
      },
    })
    expect(cands.map((x) => x[2])).toEqual(["1"])
    const text = formatOwnerDigest([
      { url: "https://codehub-g.huawei.com/team/repo/merge_requests/1", cat: "已闭环", repo: "team/repo", mid: "1", title: "fix", risk: "low", author: "a" },
    ], { label: "今日", scope: "closed_only" })
    expect(text).toContain("待合入")
    expect(text).toContain("#1")
  })

  it("编排：检视队列走进度服务；管理员补检编号命令", async () => {
    const { bot, outbox } = makeBot({ reply: () => "ok" })
    bot.deps.store.update("mr_reviews", () => ({
      "team/repo#184": { status: "done", group_id: MR_GID, mr_url: "https://codehub-g.huawei.com/team/repo/merge_requests/184", finished_ts: Date.now() / 1000 },
    }))
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: MR_GID, text: "@服务经理Bot 检视队列" }))
    expect(outbox.texts().join("\n")).toMatch(/队列|排队/)
    await bot.orchestrator.safeHandle(msg({ sender: ADMIN, groupId: MR_GID, text: "补检 184" }))
    expect(outbox.texts().join("\n")).toMatch(/补检|已受理|重新检视|首次/)
  })

  it("续跑分类、注入限流、按编号解析、孤儿收集", () => {
    expect(classifyResumeAction("notify_only", true, true)).toBe("notify")
    expect(classifyResumeAction("full", true, true)).toBe("output")
    expect(classifyResumeAction("full", false, true)).toBe("requeue")
    expect(classifyResumeAction("full", true, false)).toBe("skip")
    expect(classifyResumeScan({ status: "running", pid: process.pid }, null)).toBe("skip")
    expect(classifyResumeScan({ status: "running", pid: 1 }, null)).toBe("resume")
    expect(classifyResumeScan({ status: "done" }, { a: { ok: false } })).toBe("review")
    let w: number[] = []
    let ok: boolean
    ;[ok, w] = reviewInjectAllow(100, [], 2, 60)
    expect(ok).toBe(true)
    ;[ok, w] = reviewInjectAllow(110, w, 2, 60)
    expect(ok).toBe(true)
    ;[ok, w] = reviewInjectAllow(120, w, 2, 60)
    expect(ok).toBe(false)
    const state = { "a/b#1": { status: "done" as const }, "a/b#2": { status: "done" as const, group_id: MR_GID }, "x/y#2": { status: "done" as const, group_id: "other" } }
    const [one] = resolveMrNumber("2", MR_GID, state)
    expect(one).toHaveLength(1)
    expect(one[0]![2]).toBe("2")
    const { pending, reviews } = collectResumePending({ "a/b#9": { status: "running", pid: 999 } }, "t", process.pid)
    expect(pending).toHaveLength(1)
    expect(reviews["a/b#9"]!.status).toBe("interrupted")
  })
})

describe("MR 保护链：默认不写 CodeHub", () => {
  const issues = [{ id: "deadbeef", summary: "x" }]
  const reply = "ISSUE:deadbeef|已解决|已修\nREPLY:deadbeef|NON_ISSUE|不是问题"

  it("可规划自动 resolve / 回复判定；writesEnabled=false 时不调用写入", async () => {
    expect(planAutoResolve(issues, reply).map((x) => x.id)).toEqual(["deadbeef"])
    expect(planReplyVerdicts(issues, "REPLY:deadbeef|FIXED_CLAIM|说已修")[0]).toMatchObject({ verdict: "FIXED_CLAIM", close: false })
    expect(planReplyVerdicts(issues, reply)[0]!.close).toBe(true)
    const ro = new FakeCodeHub({ writes: false })
    const applied = await applyAutoResolve(ro, "team/repo", "1", issues, reply)
    expect(applied.planned).toHaveLength(1)
    expect(applied.resolved).toEqual([])
    expect(ro.resolved).toEqual([])
    const wr = new FakeCodeHub({ writes: true })
    const did = await applyAutoResolve(wr, "team/repo", "1", issues, reply)
    expect(did.resolved).toEqual(["deadbeef"])
  })

  it("高风险摘录归档到指定文件", () => {
    const file = path.join(tmp(), "smbot-bad-smells.md")
    const cases = smellsFromReply("team/repo", "3", "发现注入风险", "high", "2026-11-27 12:00:00")
    expect(cases).toHaveLength(1)
    expect(archiveBadSmells(file, cases)).toBe(1)
    expect(readFileSync(file, "utf8")).toContain("team/repo#3")
    expect(smellsFromReply("t", "1", "ok", "low", "t")).toEqual([])
  })
})
