
import { describe, expect, it } from "vitest"
import {
  writableConvKey, isPrivateChat, groupIdFromKey, personIdFromKey,
  isGroupKey, isDmKey, parseConvKey, replyTarget, normalizeId,
} from "../src/session/keys.js"

describe("writable conv keys", () => {
  it("dm key", () => {
    expect(writableConvKey("", "H00914276")).toBe("dm_h00914276")
    expect(writableConvKey("0", "  p_AutoFixBot  ")).toBe("dm_p_autofixbot")
    expect(isPrivateChat("")).toBe(true)
    expect(isPrivateChat("0")).toBe(true)
    expect(isPrivateChat("490481024")).toBe(false)
  })

  it("group key person may have underscore", () => {
    const k = writableConvKey("490481024", "p_Someone")
    expect(k).toBe("group_490481024_p_someone")
    expect(k).not.toContain("group__")
    expect(groupIdFromKey(k)).toBe("490481024")
    expect(personIdFromKey(k)).toBe("p_someone")
    expect(isGroupKey(k)).toBe(true)
    expect(isDmKey(k)).toBe(false)
  })

  it("same person two groups are distinct", () => {
    const a = writableConvKey("111", "u1")
    const b = writableConvKey("222", "u1")
    const c = writableConvKey("", "u1")
    expect(a).toBe("group_111_u1")
    expect(b).toBe("group_222_u1")
    expect(c).toBe("dm_u1")
    expect(new Set([a, b, c]).size).toBe(3)
  })

  it("legacy keys", () => {
    const g = parseConvKey("g:490481024")
    expect(g).toMatchObject({ kind: "group", groupId: "490481024", person: "", legacy: true })
    const p = parseConvKey("p:H00914276")
    expect(p.kind).toBe("dm")
    expect(p.person).toBe("h00914276")
    expect(isDmKey("p:H00914276")).toBe(true)
    expect(isGroupKey("g:490481024")).toBe(true)
  })

  it("reply target", () => {
    expect(replyTarget("group_490481024_u1", "u1")).toBe("490481024")
    expect(replyTarget("dm_u1", "u1")).toBe("u1")
    expect(normalizeId("  AB_C  ")).toBe("ab_c")
  })
})
