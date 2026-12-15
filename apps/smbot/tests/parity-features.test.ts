/** 对拍：日志包 / MR 行为函数（单元级，全部用测试替身）。定时/监听/自动修复已下线，对应用例随模块一并删除。 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { zipSync, strToU8 } from "fflate"
import { describe, expect, it } from "vitest"
import { extractZip, isLargeLogZip } from "../src/features/log-analysis.js"
import {
  extractMrLinks, hasRecheckIntent, mapRiskEmoji, normalizeRiskLevel, parseQuickResult, resolveBehavior, emojiPayload,
} from "../src/features/mr-review/behavior.js"

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "smbot-t-"))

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
