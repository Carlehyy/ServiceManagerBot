import { realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, linkSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join, parse, relative, sep } from "node:path"
import { tmpdir } from "node:os"
import { expect, it } from "vitest"
import { workspaceRpc } from "../src/workspace.js"

it("附件按偏移分块传输，可下载且不能覆盖、越级或跟随链接", async () => {
  const root = mkdtempSync(join(tmpdir(), "employee-files-"))
  const path = "附件/" + randomUUID() + "/音频.wav"
  const args = { root, offset: 0, path, action: "upload", data: "YWJj" }
  try {
    expect(await workspaceRpc(args)).toEqual({ size: 3 })
    await expect(workspaceRpc(args)).rejects.toThrow()
    await expect(workspaceRpc({ ...args, offset: 2 })).rejects.toThrow()
    expect(await workspaceRpc({ ...args, offset: 3 })).toEqual({ size: 6 })
    expect(await workspaceRpc({ ...args, action: "read" })).toEqual({ data: "YWJjYWJj", size: 6 })
    expect((await workspaceRpc({ ...args, action: "list", path: "" })).entries).toEqual([{ name: "附件", directory: true }])
    writeFileSync(join(root, "test"), "data")
    linkSync(join(root, "test"), join(root, "hard"))
    if (process.platform !== "win32") symlinkSync(tmpdir(), join(root, "outside"))
    for (const invalid of ["../", "/etc", "hard", "outside", "a\\b"]) {
      await expect(workspaceRpc({ ...args, action: "read", path: invalid })).rejects.toThrow()
      await expect(workspaceRpc({ ...args, action: "list", path: invalid })).rejects.toThrow()
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it("允许从卷根逐级读取，不能在卷根写入附件", async () => {
  const volume = parse(realpathSync(tmpdir())).root
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "employee-volume-")))
  const path = relative(volume, dir).split(sep).join("/")
  try {
    writeFileSync(join(dir, "notes.txt"), "abc")
    const args = { root: volume, path, offset: 0 }
    expect((await workspaceRpc({ ...args, action: "list" })).entries).toEqual([{ name: "notes.txt", directory: false }])
    expect((await workspaceRpc({ ...args, path: path + "/notes.txt", action: "read" })).data).toBe("YWJj")
    await expect(workspaceRpc({ ...args, action: "upload", path: "附件/" + randomUUID() + "/a.txt", data: "YWJj" })).rejects.toThrow()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it("区分目录消失和非法路径，聚合仓库子目录变更", async () => {
  const { execFileSync } = await import("node:child_process")
  const { mkdirSync } = await import("node:fs")
  const root = mkdtempSync(join(tmpdir(), "workspace-git-"))
  const list = (path: string) => workspaceRpc({ action: "list", root, path, offset: 0 })
  try {
    await expect(list("gone")).resolves.toMatchObject({ missing: true })
    await expect(list("..")).rejects.toThrow()
    try { execFileSync("git", ["init", "-q", root]) } catch { return }
    mkdirSync(join(root, "docs"))
    writeFileSync(join(root, "docs/a b.txt"), "A")
    execFileSync("git", ["add", "docs"], { cwd: root })
    expect((await list("")).entries).toContainEqual({ name: "docs", directory: true, git: "A" })
    rmSync(join(root, "docs/a b.txt"))
    expect((await list("docs")).entries).toContainEqual({ name: "a b.txt", directory: false, git: "D", deleted: true })
    expect((await workspaceRpc({ action: "list", root, path: "docs", offset: 0, skipGit: true })).entries).toEqual([])
    writeFileSync(join(root, "docs/new.txt"), "B")
    expect((await list("docs")).entries).toContainEqual({ name: "new.txt", directory: false, git: "?" })
  } finally { rmSync(root, { recursive: true, force: true }) }
})
