import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { getOncallName } from "../src/features/duty.js"
import { lookupFaq } from "../src/features/faq.js"
import { matchCommand } from "../src/features/intent/index.js"
import { validAccount } from "../src/validators.js"

describe("duty", () => {
  it("reads weekday from week table", () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-duty-"))
    mkdirSync(path.join(base, "data"))
    writeFileSync(path.join(base, "data", "duty.json"), JSON.stringify({
      weeks: [{ start: "2026-11-23", duty: ["周一", "周二", "周三", "周四", "周五"] }],
    }), "utf8")
    expect(getOncallName(new Date(2026, 10, 27), base)).toBe("周五") // 2026-11-27 Friday
    expect(getOncallName(new Date(2026, 10, 22), base)).toBe("")
  })
})

describe("faq lookup", () => {
  it("returns matching sections", () => {
    const md = "# 值班\n谁值班\n\n# 群白名单\n空名单不回群\n"
    expect(lookupFaq(md, "白名单")).toContainEqual(expect.stringContaining("群白名单"))
  })
})

describe("intent", () => {
  it("matches session commands first", () => {
    expect(matchCommand("/会话重置")).toBe("session")
    expect(matchCommand("/新话题")).toBe("session")
    expect(matchCommand("/help")).toBe("help")
    expect(matchCommand("/监听 新建")).toBe("watch")
    expect(matchCommand("随便聊聊")).toBeNull()
  })
})

describe("account validators", () => {
  it("accepts welink account and group id", () => {
    expect(validAccount("h00914276")).toBe(true)
    expect(validAccount("twx1159283")).toBe(true)
    expect(validAccount("1022664912033419453")).toBe(true)
    expect(validAccount("12345")).toBe(false)
  })
})
