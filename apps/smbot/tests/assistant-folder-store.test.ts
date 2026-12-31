import { randomUUID } from "node:crypto"
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, onTestFinished } from "vitest"
import { winFiles } from "../src/personal-assistant/folder-store-win.js"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import type { FolderChange, FolderEntry } from "../src/personal-assistant/folder-contract.js"
import { TurnError } from "../src/personal-assistant/registry.js"

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-test-")))
  const open = new Set<FolderStore>()
  const connect = (id = 1, owner = "first") => {
    const store = new FolderStore(root, id, owner)
    open.add(store)
    return store
  }
  onTestFinished(() => {
    open.forEach(s => s.close())
    rmSync(root, { recursive: true, force: true })
  })
  const store = connect()
  const base = join(root, "originals", readdirSync(join(root, "originals"))[0]!)
  const apply = (c: FolderChange) => store.apply(c, randomUUID()).entry
  const create = (path: string, text = "甲") => apply({ op: "create", path, data: Buffer.from(text) })
  const read = (e: FolderEntry) => store.read(e.path, e.version).toString()
  return { root, store, base, apply, create, read, connect }
}
const ref = ({ path, version }: FolderEntry) => ({ path, version })

it("按账号保留真实原件、历史与回执，外部同名重建不会重绑历史", () => {
  const { root, store, base, apply, create, connect, read } = fixture()
  const first = create("工单.csv", "合计,3")
  expect(readFileSync(join(base, first.path), "utf8")).toBe("合计,3")
  const second = apply({ op: "edit", ...ref(first), data: Buffer.from("合计,5") })
  expect(store.versions(first.path)).toEqual([first])
  expect(read(first)).toBe("合计,3")
  const other = connect(2, "second")
  const otherItem = other.apply({ op: "create", path: first.path, data: Buffer.from("合计,17") }, randomUUID()).entry
  expect(() => other.read(first.path, first.version)).toThrow(TurnError)
  expect(() => other.apply({ op: "edit", ...ref(first), data: Buffer.from("无权") }, randomUUID())).toThrow()
  expect(other.read(otherItem.path, otherItem.version).toString()).toBe("合计,17")
  expect(() => connect(1, "rebuilt")).toThrow(TurnError)
  const reopened = connect()
  expect(reopened.list("")).toEqual([second])
  rmSync(join(base, first.path))
  writeFileSync(join(base, first.path), "新原件")
  expect(read(first)).toBe("合计,3")
  expect(read(second)).toBe("合计,5")
  expect(read(reopened.stat(first.path))).toBe("新原件")
  expect(reopened.versions(first.path)).toEqual([])
  expect(readFileSync(join(root, "index.sqlite")).includes(Buffer.from("合计,17"))).toBe(false)
})

it("外部等长改动或删除后，另存冲突副本且重试不重复写入", () => {
  const { store, base, create, read, connect } = fixture()
  const e = create("记录.txt", "甲")
  const file = join(base, e.path)
  writeFileSync(file, "乙")
  utimesSync(file, 1234, e.modified / 1000)
  const change = { op: "edit" as const, ...ref(e), data: Buffer.from("丙") }
  const rid = randomUUID()
  const result = store.apply(change, rid)
  expect(result.conflict).toBe(true)
  expect(read(result.entry)).toBe("丙")
  expect(readFileSync(file, "utf8")).toBe("乙")
  const next = connect()
  expect(next.receipt(rid)).toEqual(result)
  expect(next.apply(change, rid)).toEqual(result)
  expect(() => next.apply({ ...change, data: Buffer.from("丁") }, rid)).toThrow(/编号/)
  expect(next.list("")).toHaveLength(2)
  rmSync(file)
  expect(store.apply(change, randomUUID()).conflict).toBe(true)
  expect(existsSync(file)).toBe(false)
})

it("目录操作绑定整棵树，回收与恢复遇重名保留双方，不能跨账号恢复", () => {
  const { store, base, apply, create, connect, read } = fixture()
  apply({ op: "mkdir", path: "资料" })
  const file = create("资料/数据.txt")
  const original = store.stat("资料")
  expect(original.size).toBe(1)
  writeFileSync(join(base, file.path), "乙")
  expect(() => apply({ op: "trash", ...ref(original) })).toThrow()
  const copy = apply({ op: "copy", ...ref(store.stat("资料")), destination: "副本" })
  const moved = apply({ op: "move", ...ref(copy), destination: "归档" })
  expect(store.list("归档")[0]!.path).toBe("归档/数据.txt")
  const deleted = apply({ op: "trash", ...ref(moved) })
  expect(store.trash()).toEqual([deleted])
  const other = connect(2, "other")
  expect(other.trash()).toEqual([])
  expect(() => other.apply({ op: "restore", ...ref(deleted) }, randomUUID())).toThrow()
  apply({ op: "mkdir", path: "归档" })
  const restored = store.apply({ op: "restore", ...ref(deleted) }, randomUUID())
  expect(restored.conflict).toBe(true)
  expect(read(store.list(restored.entry.path)[0]!)).toBe("乙")
  expect(store.list("归档")).toEqual([])
  expect(store.trash()).toEqual([])
  expect(() => apply({ op: "restore", ...ref(deleted) })).toThrow()
})

it("拒绝绝对路径、设备名、大小写重名、链接、不可处理内容及成员根替换", () => {
  const { base, root, store, apply, create } = fixture()
  const outside = join(root, "outside")
  mkdirSync(outside)
  writeFileSync(join(outside, "a.txt"), "outside")
  symlinkSync(outside, join(base, "跳转"), process.platform === "win32" ? "junction" : "dir")
  linkSync(join(outside, "a.txt"), join(base, "硬链接.txt"))
  for (const path of ["", "../a.txt", "/x.txt", "C:/a.txt", "a:b.txt", "NUL.txt", "con .md", "COM¹.csv",
    "\\\\server\\u\\a.txt", "x./abc.txt", "a.exe", ".txt", "硬链接.txt", "跳转/a.txt", "跳转/b.txt"])
    expect(() => create(path)).toThrow(TurnError)
  expect(store.list("")).toEqual([])
  create("ok.txt")
  expect(() => create("OK.txt")).toThrow()
  apply({ op: "mkdir", path: "数据" })
  writeFileSync(join(base, "数据", "未知.exe"), "原文件")
  expect(() => apply({ op: "trash", ...ref(store.stat("数据")) })).toThrow()
  expect(readFileSync(join(outside, "a.txt"), "utf8")).toBe("outside")
  renameSync(base, base + "-old")
  mkdirSync(base)
  expect(() => store.list("")).toThrow(TurnError)
})

it("暂存和历史写入失败时保留原件，未知回执不得重做，超额可读可清理", () => {
  const { root, store, base, create, apply, read } = fixture()
  const item = create("正常.txt")
  expect(() => create("大.txt", "x".repeat(65537))).toThrow()
  expect(() => apply({ op: "create", path: "坏.txt", data: Buffer.from([0xff]) })).toThrow()
  expect(() => store.apply({ op: "mkdir", path: "空" }, "")).toThrow()
  const db = new DatabaseSync(join(root, "index.sqlite"))
  try { db.prepare("INSERT INTO requests(member,request,binding) VALUES(1,?,?)").run("waiting", "incomplete") }
  finally { db.close() }
  expect(() => store.receipt("waiting")).toThrow(/未自动重试/)
  for (let n = 0; n < 256; n++) writeFileSync(join(base, n + ".txt"), "")
  expect(() => create("超额.txt")).toThrow(/已满/)
  expect(read(item)).toBe("甲")
  apply({ op: "trash", ...ref(store.stat("0.txt")) })
  rmSync(join(root, "versions", "master.key"))
  expect(() => apply({ op: "edit", ...ref(item), data: Buffer.from("错误") })).toThrow()
  apply({ op: "trash", ...ref(store.stat("1.txt")) })
  expect(() => create("新建.txt")).toThrow()
  expect(existsSync(join(base, "新建.txt"))).toBe(false)
  expect(existsSync(join(root, "versions", "master.key"))).toBe(false)
  expect(readFileSync(join(base, item.path), "utf8")).toBe("甲")
})

it("按名称递归查找不读取正文，读取时再拒绝无效编码，拒绝超额暂存", () => {
  const { root, store, base, create, apply, read } = fixture()
  apply({ op: "mkdir", path: "目录" })
  const one = create("目录/本月.TXT")
  create("本月.txt")
  writeFileSync(join(base, "目录", "乱码.txt"), Buffer.from([0xff]))
  expect(store.search("", "本月").map(e => e.path).sort()).toEqual(["本月.txt", "目录/本月.TXT"])
  const entries = store.search("目录", ".txt")
  expect(entries).toHaveLength(2)
  expect(read(one)).toBe("甲")
  expect(() => read(entries.find(e => e.path.includes("乱码"))!)).toThrow(/UTF-8/)
  const temp = join(root, "staging", readdirSync(join(root, "staging"))[0]!)
  for (let i = 0; i < 256; i++) writeFileSync(join(temp, String(i)), "")
  expect(() => create("另一个.txt")).toThrow(/暂存区/)
})

it("快照落库中断时只回滚自己发布的文件，不把失败重放成成功", () => {
  const { root, store, base, create, connect, apply, read } = fixture()
  const first = create("记录.md")
  const deleted = apply({ op: "trash", ...ref(create("回收.md")) })
  const change = { op: "edit" as const, ...ref(first), data: Buffer.from("乙") }
  const request = randomUUID()
  const db = new DatabaseSync(join(root, "index.sqlite"))
  try {
    db.exec("CREATE TRIGGER no_space BEFORE INSERT ON snapshots BEGIN SELECT raise(FAIL,'simulated storage failure'); END")
    expect(() => store.apply(change, request)).toThrow(TurnError)
    expect(() => create("失败.md")).toThrow(TurnError)
    expect(existsSync(join(base, "失败.md"))).toBe(false)
    const previous = store.stat(first.path)
    expect(() => store.apply({ op: "move", ...ref(previous), destination: "新名字.md" }, randomUUID())).toThrow(TurnError)
    expect(existsSync(join(base, "新名字.md"))).toBe(false)
    expect(() => apply({ op: "restore", ...ref(deleted) })).toThrow(TurnError)
    expect(existsSync(join(base, deleted.path))).toBe(false)
    db.exec("DROP TRIGGER no_space")
  } finally { db.close() }
  expect(() => connect().apply(change, request)).toThrow(TurnError)
  expect(readFileSync(join(base, first.path), "utf8")).toBe("甲")
  expect(store.list("")).toHaveLength(1)
  expect(read(apply({ op: "restore", ...ref(deleted) }))).toBe("甲")
})

it("二进制版本跨块、移动、回收恢复后仍可按原消息引用读取", () => {
  const { store, base, apply, create, connect } = fixture()
  const data = Buffer.alloc(1024 * 1024 + 7, 0x41)
  data.write("%PDF-1.4")
  const original = apply({ op: "create", path: "资料.pdf", data })
  expect(() => apply({ op: "move", ...ref(original), destination: "资料.txt" })).toThrow(/扩展名/)
  const moved = apply({ op: "move", ...ref(original), destination: "已归档.pdf" })
  const trash = apply({ op: "trash", ...ref(moved) })
  const restored = apply({ op: "restore", ...ref(trash) })
  const unrelated = create("其他.txt")
  writeFileSync(join(base, restored.path), "%PDF-1.5")
  const second = connect()
  for (const entry of [original, moved, restored])
    expect(second.read(entry.path, entry.version).equals(data)).toBe(true)
  expect(() => store.read(unrelated.path, moved.version)).toThrow(TurnError)
  expect(() => store.read(restored.path, original.version)).toThrow(TurnError)
  const historical = store.versions(restored.path)
  expect(historical).toHaveLength(3)
  expect(historical.map(e => e.version)).not.toContain(original.version)
  const alias = historical.at(-1)!
  expect(second.read(alias.path, alias.version).equals(data)).toBe(true)
  expect(() => store.read(original.path, alias.version)).toThrow(TurnError)
})

it.runIf(process.platform === "win32")("NTFS 写入句柄占用时不动原件，释放后可编辑和重命名", () => {
  const { base, store, create, apply, read } = fixture()
  const item = create("占用.txt")
  const fd = openSync(join(base, item.path), "r+")
  try {
    expect(() => apply({ op: "edit", ...ref(item), data: Buffer.from("错误") })).toThrow()
    expect(readFileSync(join(base, item.path), "utf8")).toBe("甲")
  } finally { closeSync(fd) }
  const next = apply({ op: "edit", ...ref(store.stat(item.path)), data: Buffer.from("乙") })
  const moved = apply({ op: "move", ...ref(next), destination: "新名.txt" })
  expect(read(moved)).toBe("乙")
})

it.runIf(process.platform === "win32")("核对 NTFS 句柄标识和排他改名，已有目标不受影响", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-handle-")))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const windows = winFiles()!
  windows.checkVolume(root)
  const dir = windows.pin(root, true, false)
  try {
    expect(dir.inode).toBe(lstatSync(root, { bigint: true }).ino)
    const src = join(root, "初始.txt"), dst = join(root, "目标.txt"), kept = join(root, "保留.txt")
    writeFileSync(src, "a")
    writeFileSync(kept, "b")
    const before = lstatSync(src, { bigint: true })
    const file = windows.pin(src, false, true)
    try {
      expect(file.inode).toBe(before.ino)
      expect(() => file.rename(kept)).toThrow()
      file.rename(dst)
    } finally { file.release() }
    expect(readFileSync(dst, "utf8")).toBe("a")
    expect(readFileSync(kept, "utf8")).toBe("b")
  } finally { dir.release() }
})
