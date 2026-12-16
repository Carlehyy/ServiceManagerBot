/**
 * 工作区与凭据密文的两文件事务：成功不留痕，失败同步恢复，中断后按日志自动收尾。
 * 全部在临时目录里用合成文件完成，不接触任何真实配置。
 */
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { commitWorkspaceFiles, journalPath, recoverWorkspaceCommit } from "../src/agent/acp/workspace-journal.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 只有这三份正式文件名能进事务：助手配置、凭据密文、迁移时删除的旧机主登记。 */
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-journal-"))
  dirs.push(dir)
  const a = path.join(dir, "acp-workspace.json")
  const b = path.join(dir, "acp-secrets.json")
  const c = path.join(dir, "acp-agents.json")
  writeFileSync(a, "a-before", "utf8")
  writeFileSync(b, "b-before", "utf8")
  writeFileSync(c, "c-before", "utf8")
  return { dir, a, b, c }
}

const text = (file: string) => readFileSync(file, "utf8")
const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.includes("journal"))
const REJECTED = { ok: false, status: 500, error: "acp_workspace_write_failed", partial: false }

function handJournal(dir: string, files: Array<{ path: string; staging?: string | null; before: string | null; after: string | null }>) {
  writeFileSync(journalPath(dir), JSON.stringify({
    version: 1, id: "synthetic",
    files: files.map((file) => ({ path: file.path, staging: file.staging ?? null, before: file.before === null ? null : Buffer.from(file.before).toString("base64"), after: file.after === null ? null : Buffer.from(file.after).toString("base64") })),
  }), "utf8")
}

describe("两文件事务提交", () => {
  it("两个文件一起替换，提交后不留日志与暂存文件", () => {
    const { dir, a, b } = fixture()
    expect(commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-after") }, { path: b, next: Buffer.from("b-after") }])).toEqual({ ok: true })
    expect([text(a), text(b)]).toEqual(["a-after", "b-after"])
    expect(leftovers(dir)).toEqual([])
  })

  it("第二步替换失败：恢复第一个文件的旧字节，返回失败且不留日志", () => {
    const { dir, a, b } = fixture()
    const result = commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-after") }, { path: b, next: Buffer.from("b-after") }], (index) => {
      if (index !== 1) return
      // 把第二个目标换成非空目录：rename 必然失败。
      rmSync(b, { force: true })
      mkdirSync(b)
      mkdirSync(path.join(b, "blocker"))
    })
    expect(result).toEqual({ ok: false, status: 503, error: "acp_workspace_write_failed", partial: false })
    expect(text(a)).toBe("a-before")
    expect(leftovers(dir)).toEqual([])
  })

  it("提交前就写不了（目标是目录）：任何文件都不变，返回失败", () => {
    const { dir, a, b } = fixture()
    rmSync(b, { force: true })
    mkdirSync(path.join(b, "blocker"), { recursive: true })
    const result = commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-after") }, { path: b, next: Buffer.from("b-after") }])
    expect(result).toEqual({ ok: false, status: 503, error: "acp_workspace_write_failed", partial: false })
    expect(text(a)).toBe("a-before")
    expect(leftovers(dir)).toEqual([])
  })

  it("删除文件与写入在同一事务里；未变化的目标自动跳过", () => {
    const { dir, a, b } = fixture()
    expect(commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-before") }, { path: b, next: null }])).toEqual({ ok: true })
    expect(text(a)).toBe("a-before")
    expect(existsSync(b)).toBe(false)
  })

  it("删除作为第二步失败时，第一步的改动同样被恢复", () => {
    const { dir, a, c } = fixture()
    const result = commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-after") }, { path: c, next: null }], (index) => {
      if (index !== 1) return
      rmSync(c, { force: true })
      mkdirSync(c)
      mkdirSync(path.join(c, "blocker"))
    })
    expect(result).toMatchObject({ ok: false, partial: false })
    expect(text(a)).toBe("a-before")
    expect(existsSync(path.join(c, "blocker"))).toBe(true)
  })

  it("只接受配置目录下清单内的正式文件：其它文件、子目录、目录外路径、重复目标一律拒绝，不写也不删", () => {
    const { dir, a, b, c } = fixture()
    const outside = path.join(dir, "..", `outside-${path.basename(dir)}.json`)
    writeFileSync(outside, "outside", "utf8")
    const nested = path.join(dir, "nested", "acp-workspace.json")
    mkdirSync(path.dirname(nested), { recursive: true })
    writeFileSync(nested, "nested", "utf8")
    const other = path.join(dir, "other.json")
    writeFileSync(other, "other", "utf8")
    for (const bad of [outside, nested, other, journalPath(dir), path.join(dir, "acp-workspace.json.")]) {
      expect(commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-after") }, { path: bad, next: null }])).toEqual(REJECTED)
    }
    expect(commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-after") }, { path: a, next: null }])).toEqual(REJECTED)
    expect(commitWorkspaceFiles(dir, [{ path: b, next: "not-bytes" as never }])).toEqual(REJECTED)
    expect([text(a), text(b), text(c)]).toEqual(["a-before", "b-before", "c-before"])
    expect([text(outside), text(nested), text(other)]).toEqual(["outside", "nested", "other"])
    expect(leftovers(dir)).toEqual([])
  })
})

describe("中断后的恢复", () => {
  it("第一个文件已替换、第二个未替换：恢复成事务之前的内容并清理日志", () => {
    const { dir, a, b } = fixture()
    writeFileSync(a, "a-after", "utf8")
    handJournal(dir, [{ path: a, before: "a-before", after: "a-after" }, { path: b, before: "b-before", after: "b-after" }])
    expect(recoverWorkspaceCommit(dir)).toEqual({ ok: true, action: "rolled-back" })
    expect([text(a), text(b)]).toEqual(["a-before", "b-before"])
    expect(existsSync(journalPath(dir))).toBe(false)
  })

  it("两个文件都已是新内容：视为已完成，只清理日志", () => {
    const { dir, a, b } = fixture()
    writeFileSync(a, "a-after", "utf8")
    writeFileSync(b, "b-after", "utf8")
    handJournal(dir, [{ path: a, before: "a-before", after: "a-after" }, { path: b, before: "b-before", after: "b-after" }])
    expect(recoverWorkspaceCommit(dir)).toEqual({ ok: true, action: "completed" })
    expect([text(a), text(b)]).toEqual(["a-after", "b-after"])
    expect(existsSync(journalPath(dir))).toBe(false)
  })

  it("事务前不存在的文件被创建了一半：恢复时把它删掉", () => {
    const { dir, a, c } = fixture()
    rmSync(c)
    writeFileSync(c, "c-after", "utf8")
    handJournal(dir, [{ path: a, before: "a-before", after: "a-after" }, { path: c, before: null, after: "c-after" }])
    expect(recoverWorkspaceCommit(dir)).toEqual({ ok: true, action: "rolled-back" })
    expect(existsSync(c)).toBe(false)
    expect(text(a)).toBe("a-before")
  })

  it("日志损坏或内容对不上：返回失败，不改动任何文件", () => {
    const { dir, a, b } = fixture()
    writeFileSync(journalPath(dir), "{ not json", "utf8")
    expect(recoverWorkspaceCommit(dir)).toEqual({ ok: false, error: "acp_journal_invalid" })
    expect(existsSync(journalPath(dir))).toBe(true)

    writeFileSync(a, "someone-else", "utf8")
    handJournal(dir, [{ path: a, before: "a-before", after: "a-after" }, { path: b, before: "b-before", after: "b-after" }])
    expect(recoverWorkspaceCommit(dir).ok).toBe(false)
    expect(text(a)).toBe("someone-else")
    expect(existsSync(journalPath(dir))).toBe(true)
  })

  it("第三方改动：先核对全部条目，有一项对不上就一个字节都不动（前面的条目不会被先恢复）", () => {
    const { dir, a, b } = fixture()
    writeFileSync(a, "a-after", "utf8")
    writeFileSync(b, "edited-by-someone", "utf8")
    handJournal(dir, [{ path: a, before: "a-before", after: "a-after" }, { path: b, before: "b-before", after: "b-after" }])
    expect(recoverWorkspaceCommit(dir)).toEqual({ ok: false, error: "acp_journal_recovery_failed" })
    expect([text(a), text(b)]).toEqual(["a-after", "edited-by-someone"])
    expect(existsSync(journalPath(dir))).toBe(true)
  })

  it("伪造的日志：路径或暂存文件不在约定位置时按损坏处理，不碰任何文件", () => {
    const { dir, a, b } = fixture()
    const outside = path.join(dir, "..", `outside-${path.basename(dir)}.json`)
    const nested = path.join(dir, "nested", "acp-workspace.json")
    mkdirSync(path.dirname(nested), { recursive: true })
    writeFileSync(nested, "nested", "utf8")
    // 目录外的文件已是“事务后”的内容：若不校验路径，收尾会把它改写成 before。
    writeFileSync(outside, "x", "utf8")
    const outsideStaging = `${outside}.${randomUUID()}.tmp`
    writeFileSync(outsideStaging, "keep-outside", "utf8")
    const forged = [
      [{ path: outside, before: "outside", after: "x" }],
      [{ path: nested, before: "nested", after: "x" }],
      [{ path: path.join(dir, "other.json"), before: "a", after: "b" }],
      // 暂存文件必须是自己那份正式文件的 .UUID.tmp；乱指的暂存文件不能被清理删除。
      [{ path: a, staging: path.join(dir, "acp-secrets.json.tmp"), before: "a-before", after: "a-after" }],
      [{ path: a, staging: `${a}.not-a-uuid.tmp`, before: "a-before", after: "a-after" }],
      [{ path: a, staging: outsideStaging, before: "a-before", after: "a-after" }],
      [{ path: a, staging: `${b}.${randomUUID()}.tmp`, before: "a-before", after: "a-after" }],
      [{ path: a, before: "a-before", after: "a-after" }, { path: a, before: "a-after", after: "a-before" }],
      [{ path: b, before: null, after: null }],
    ]
    writeFileSync(path.join(dir, "acp-secrets.json.tmp"), "keep", "utf8")
    writeFileSync(a, "a-after", "utf8")
    for (const files of forged) {
      handJournal(dir, files)
      expect(recoverWorkspaceCommit(dir)).toEqual({ ok: false, error: "acp_journal_invalid" })
      expect(existsSync(journalPath(dir))).toBe(true)
    }
    expect([text(outside), text(nested), text(a), text(b)]).toEqual(["x", "nested", "a-after", "b-before"])
    expect(text(path.join(dir, "acp-secrets.json.tmp"))).toBe("keep")
    expect(text(outsideStaging)).toBe("keep-outside")
  })

  it("日志未收尾前拒绝新的提交，避免叠加到不确定的状态上", () => {
    const { dir, a } = fixture()
    handJournal(dir, [{ path: a, before: "a-before", after: "a-missing" }])
    writeFileSync(a, "unknown", "utf8")
    const result = commitWorkspaceFiles(dir, [{ path: a, next: Buffer.from("a-next") }])
    expect(result).toEqual({ ok: false, status: 500, error: "acp_journal_recovery_failed", partial: true })
    expect(text(a)).toBe("unknown")
  })
})
