
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, beforeEach } from "vitest"
import { GroupContextBuffer } from "../src/chat/group-context.js"
import { audit, auditPath } from "../src/agent/audit.js"

describe("group context isolation", () => {
  let base: string
  let buf: GroupContextBuffer
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "smbot-gc-"))
    buf = new GroupContextBuffer({ baseDir: base, maxMessages: 30, ttlSec: 2 * 3600 })
    buf.append("111", "u1", "张三", "你好")
    buf.append("111", "u2", "李四", "在的")
    buf.append("222", "u1", "张三", "别的群")
  })

  it("format and cap", () => {
    const lines = buf.formatLines("111")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("u1")
    expect(lines[0]).toContain("张三")
    expect(lines[0]).toContain("你好")
    expect((lines[0]!.match(/\|/g) || []).length).toBeGreaterThanOrEqual(2)
  })

  it("current group ok and excludes other group", () => {
    const [ok, text] = buf.getForConv("group_111_u1", "u1")
    expect(ok).toBe(true)
    expect(text).toContain("你好")
    expect(text).toContain("仅供参考")
    expect(text).not.toContain("别的群")
  })

  it("cannot fetch other person's session key", () => {
    const [ok, reason] = buf.getForConv("group_222_u1", "u3")
    expect(ok).toBe(false)
    expect(reason).toContain("他人")
  })

  it("cannot fetch dm", () => {
    const [ok, reason] = buf.getForConv("dm_u1", "u1")
    expect(ok).toBe(false)
    expect(reason).toContain("私聊")
  })

  it("buffer not merged into writable transcript", () => {
    const store = path.join(base, "data", "group_buffers.json")
    expect(readFileSync(store, "utf8")).toContain("你好")
    expect(store.split(path.sep)).not.toContain("records")
  })

  it("instruction header", () => {
    const h = buf.instructionHeader("u1", "张三")
    expect(h).toContain("请响应这条")
    expect(h).toContain("u1")
    expect(h).toContain("仅供参考")
  })
})

describe("tool audit", () => {
  it("appends jsonl", () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-audit-"))
    audit({
      requesterId: "u1", convKey: "group_111_u1", tool: "group_recent_context",
      data: "111", allowed: true, detail: "ok", runId: "abc", baseDir: base,
    })
    const p = auditPath(base)
    const body = readFileSync(p, "utf8")
    expect(body).toContain("u1")
    expect(body).toContain("group_recent_context")
    expect(body).toContain("abc")
  })
})
