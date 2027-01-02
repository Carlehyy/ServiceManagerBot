import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { expect, it, onTestFinished } from "vitest"
import { FolderStore } from "../src/personal-assistant/folder-store.js"

const path = "note.txt"
const child = fileURLToPath(new URL("./fixtures/folder-interruption.ts", import.meta.url))
function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-restart-")))
  const open = new Set<FolderStore>()
  onTestFinished(() => {
    for (const store of open) store.close()
    rmSync(root, { recursive: true, force: true })
  })
  function connect(id = 1) {
    const store = new FolderStore(root, id, id === 1 ? "alpha" : "bravo")
    open.add(store)
    return store
  }
  const a = connect()
  const first = a.apply({ op: "create", path, data: Buffer.from("before") }, "create").entry
  const slot = readdirSync(join(root, "originals"))[0]!
  const b = connect(2)
  const other = b.apply({ op: "create", path, data: Buffer.from("other") }, "create").entry
  function interrupt(point: string, op: string) {
    const p = spawnSync(process.execPath, ["--import", "tsx", child, root, point, op],
      { encoding: "utf8", timeout: 30000 })
    expect(p.status, p.stderr).toBe(87)
    expect(b.read(path, other.version).toString()).toBe("other")
    expect(() => b.read(path, first.version)).toThrow()
    expect(b.receipt("interrupted")).toBeUndefined()
  }
  return { root, a, b, first, connect, interrupt, originals: join(root, "originals", slot),
    stage: join(root, "staging", slot), bin: join(root, "trash", slot) }
}

it.each([["allocated", "edit"], ["space", "edit"], ["partial", "edit"], ["receipt", "create"], ["receipt", "mkdir"],
  ...(process.platform === "win32" ? [] : [["link", "edit"]]), ["move", "edit"], ["receipt", "edit"], ["receipt", "move"], ["receipt", "trash"], ["receipt", "restore"]])(
  "%s / %s 中断后同一账号恢复到上次提交，原请求不重放，其他账号不受影响", (point, op) => {
    const { a, first, connect, interrupt, stage, bin } = setup()
    const removed = op === "restore" && a.apply({ op: "trash", path, version: first.version }, "trash").entry
    interrupt(point!, op!)
    const reopened = connect()
    if (removed) {
      expect(reopened.list("")).toEqual([])
      expect(reopened.trash()).toEqual([removed])
      reopened.apply({ op: "restore", path, version: removed.version }, "recover")
    }
    const current = reopened.stat(path)
    expect(reopened.read(path, current.version).toString()).toBe("before")
    expect(reopened.read(path, first.version).toString()).toBe("before")
    expect(() => reopened.receipt("interrupted")).toThrow()
    expect(() => a.apply({ op: "edit", path, version: first.version, data: Buffer.from("after") }, "interrupted")).toThrow()
    expect(connect().list("")).toEqual([current])
    expect(a.trash()).toEqual([])
    expect(readdirSync(stage)).toEqual([])
    expect(readdirSync(bin)).toEqual([])
  }, 60000)

it("提交后清理前退出，保留新原件、旧快照和幂等回执", () => {
  const { a, first, interrupt, stage, connect } = setup()
  interrupt("commit", "edit")
  const result = connect().receipt("interrupted")!
  expect(a.read(path, result.entry.version).toString()).toBe("after")
  expect(a.read(path, first.version).toString()).toBe("before")
  expect(a.apply({ op: "edit", path, version: first.version, data: Buffer.from("after") }, "interrupted")).toEqual(result)
  expect(a.versions(path)).toEqual([first])
  expect(readdirSync(stage)).toEqual([])
}, 60000)

it("恢复期间又一次退出，下一次访问继续恢复", () => {
  const { a, interrupt, stage } = setup()
  interrupt("receipt", "edit")
  interrupt("again", "edit")
  expect(a.read(path, a.stat(path).version).toString()).toBe("before")
  expect(readdirSync(stage)).toEqual([])
}, 60000)

it("中断后出现另一个同名文件，保留现场，其他账号仍可使用", () => {
  const { a, b, interrupt, originals, stage } = setup()
  interrupt("move", "edit")
  const file = join(originals, path)
  writeFileSync(file, "external", { flag: "wx" })
  expect(() => a.list("")).toThrow()
  expect(readFileSync(file, "utf8")).toBe("external")
  expect(readdirSync(stage)).toHaveLength(2)
  expect(b.read(path, b.stat(path).version).toString()).toBe("other")
  rmSync(file)
  expect(a.read(path, a.stat(path).version).toString()).toBe("before")
}, 60000)

it("中断后已发布的同一实体内容变化，不能以旧原件覆盖", () => {
  const { a, interrupt, originals } = setup()
  interrupt("receipt", "edit")
  const file = join(originals, path)
  writeFileSync(file, "later")
  expect(() => a.list("")).toThrow()
  expect(readFileSync(file, "utf8")).toBe("later")
}, 60000)

it("目录复制中断只回滚新副本", () => {
  const { a, interrupt, stage } = setup()
  a.apply({ op: "mkdir", path: "dir" }, "mkdir")
  const file = a.apply({ op: "create", path: "dir/one.txt", data: Buffer.from("one") }, "one").entry
  interrupt("receipt", "copy")
  expect(a.list("").map(x => x.path)).toEqual(["dir", path])
  expect(a.read(file.path, file.version).toString()).toBe("one")
  expect(readdirSync(stage)).toEqual([])
}, 60000)

it("SQLite 实际页数上限触发 SQLITE_FULL 后恢复原件，释放空间后可继续编辑", () => {
  const { a, first, stage, originals, connect } = setup()
  const db: DatabaseSync = Reflect.get(a, "index").db
  const count = db.prepare("PRAGMA page_count").get()!.page_count
  db.exec("PRAGMA max_page_count=" + count)
  const change = { op: "edit" as const, path, version: first.version, data: Buffer.alloc(65536, 65) }
  let full = false
  const index = Reflect.get(a, "index")
  const capture = index.capture.bind(index)
  index.capture = (...args: unknown[]) => {
    try { return capture(...args) } catch (e) { full = (e as {errcode: number}).errcode === 13; throw e }
  }
  expect(() => a.apply(change, "full")).toThrow()
  expect(full).toBe(true)
  expect(readFileSync(join(originals, path), "utf8")).toBe("before")
  expect(readdirSync(stage)).toEqual([])
  db.exec("PRAGMA max_page_count=100000")
  expect(() => connect().apply(change, "full")).toThrow()
  const next = a.apply({ ...change, version: a.stat(path).version }, "ok").entry
  expect(a.read(path, next.version)).toEqual(change.data)
})

it("提交后中断且历史密钥缺失，保留旧原件直至历史可验证", () => {
  const { root, first, connect, stage, interrupt } = setup()
  interrupt("commit", "edit")
  const key = join(root, "versions", "master.key")
  const saved = readFileSync(key)
  rmSync(key)
  expect(() => connect().list("")).toThrow()
  expect(readdirSync(stage)).toHaveLength(1)
  expect(readFileSync(join(stage, readdirSync(stage)[0]!), "utf8")).toBe("before")
  writeFileSync(key, saved, { flag: "wx", mode: 0o600 })
  const store = connect()
  expect(store.read(path, first.version).toString()).toBe("before")
  expect(store.read(path, store.stat(path).version).toString()).toBe("after")
  expect(readdirSync(stage)).toEqual([])
}, 60000)

it("恢复获取写锁前另一连接已处理完毕，不按旧记录再移动文件", () => {
  const { a, connect, interrupt } = setup()
  interrupt("receipt", "edit")
  const contender = connect()
  const db: DatabaseSync = Reflect.get(contender, "index").db
  const exec = db.exec.bind(db)
  let completed = false
  db.exec = sql => {
    if (!completed && sql === "BEGIN IMMEDIATE") {
      a.list("")
      completed = true
    }
    exec(sql)
  }
  expect(contender.read(path, contender.stat(path).version).toString()).toBe("before")
  expect(completed).toBe(true)
}, 60000)
