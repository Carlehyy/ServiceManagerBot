import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, onTestFinished } from "vitest"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import { withPilotIndex } from "../src/personal-assistant/folder-store-index.js"
import { TurnError } from "../src/personal-assistant/registry.js"

const path = "同名.txt"
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-ownership-")))
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const file = join(root, "index.sqlite")
  function open<T>(id: number, owner: string, run: (store: FolderStore) => T) {
    const store = new FolderStore(root, id, owner)
    try { return run(store) } finally { store.close() }
  }
  function sql<T>(run: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(file)
    try { return run(db) } finally { db.close() }
  }
  function populate(id: number, owner: string) {
    return open(id, owner, store => {
      const first = store.apply({ op: "create", path, data: Buffer.from(owner) }, "create").entry
      const latest = store.apply({ op: "edit", path, version: first.version, data: Buffer.from(owner + "2") }, "edit").entry
      const bin = store.apply({ op: "trash", path, version: latest.version }, "trash").entry
      return { first, latest, bin }
    })
  }
  return { root, file, open, sql, populate }
}

it.each(["keycheck", "requests", "refs", "snapshots", "bin"])("仅有 %s 孤儿记录也不能登记复用的成员 ID", table => {
  const { root, file, populate, sql, open } = fixture()
  populate(1, "甲")
  const changes = sql(db => db.prepare(`UPDATE ${table} SET member=2 WHERE member=1`).run().changes)
  expect(Number(changes)).toBeGreaterThan(0)
  const entries = readdirSync(root, { recursive: true }).sort()
  const before = readFileSync(file)
  expect(() => open(2, "乙", store => store.list(""))).toThrow(TurnError)
  expect(readdirSync(root, { recursive: true }).sort()).toEqual(entries)
  expect(readFileSync(file).equals(before)).toBe(true)
})

it("删除成员行后原空目录不能被视为首次开户，也不能自动补建", () => {
  const { root, open, sql } = fixture()
  open(1, "甲", store => store.list(""))
  open(2, "乙", store => store.list(""))
  sql(db => db.exec("DELETE FROM members WHERE member=1"))
  const before = readdirSync(root, { recursive: true }).sort()
  expect(() => open(1, "重建", store => store.list(""))).toThrow(TurnError)
  expect(readdirSync(root, { recursive: true }).sort()).toEqual(before)
  expect(open(2, "乙", store => store.list(""))).toEqual([])
})

it("登记事务失败后不遗留空槽位，其他账号仍可正常开户", () => {
  const { root, open, sql } = fixture()
  open(1, "甲", store => store.list(""))
  sql(db => db.exec("CREATE TRIGGER busy BEFORE INSERT ON members BEGIN SELECT raise(FAIL,'simulated failure'); END"))
  const before = readdirSync(root, { recursive: true }).sort()
  expect(() => open(2, "乙", store => store.list(""))).toThrow(TurnError)
  expect(readdirSync(root, { recursive: true }).sort()).toEqual(before)
  sql(db => db.exec("DROP TRIGGER busy"))
  expect(open(3, "丙", store => store.list(""))).toEqual([])
})

it("同 ID 换人或运行中绑定被撤回后，原件、版本、回执和回收站均拒绝访问", () => {
  const { open, populate, sql } = fixture()
  const old = populate(1, "初始身份")
  expect(() => open(1, "重建身份", store => store.trash())).toThrow(TurnError)
  open(1, "初始身份", store => {
    sql(db => db.exec("UPDATE members SET owner='different' WHERE member=1"))
    expect(() => store.list("")).toThrow(TurnError)
    expect(() => store.read(path, old.first.version)).toThrow(TurnError)
    expect(() => store.receipt("create")).toThrow(TurnError)
    expect(() => store.trash()).toThrow(TurnError)
    expect(() => store.apply({ op: "restore", path, version: old.bin.version }, "restore")).toThrow(TurnError)
  })
})

it("快照丢失槽位校验记录时拒绝读取，新增成员也不能为遗留密文补建主密钥", () => {
  const { root, open, populate, sql } = fixture()
  const old = populate(1, "甲")
  sql(db => db.exec("DELETE FROM keycheck"))
  expect(() => open(1, "甲", store => store.read(path, old.first.version))).toThrow(TurnError)
  const key = join(root, "versions", "master.key")
  rmSync(key)
  expect(() => populate(2, "乙")).toThrow(TurnError)
  expect(existsSync(key)).toBe(false)
})

it("新增成员不能接管缺失或替换的公共版本目录", () => {
  const { root, open, populate } = fixture()
  populate(1, "甲")
  const versions = join(root, "versions")
  renameSync(versions, versions + ".saved")
  expect(() => open(2, "乙", store => store.list(""))).toThrow(TurnError)
  expect(existsSync(versions)).toBe(false)
  mkdirSync(versions)
  expect(() => open(2, "乙", store => store.list(""))).toThrow(TurnError)
  expect(readdirSync(versions)).toEqual([])
})

it("两人同名同请求编号，旧消息、历史版本、回收站与回执仍各自独立", () => {
  const { open, populate } = fixture()
  const a = populate(1, "甲"), b = populate(2, "乙")
  for (const [id, owner, own, other] of [[1, "甲", a, b], [2, "乙", b, a]] as const) {
    open(id, owner, store => {
      expect(store.read(path, own.first.version).toString()).toBe(owner)
      expect(store.receipt("create")?.entry).toEqual(own.first)
      expect(store.trash()).toEqual([own.bin])
      expect(() => store.read(path, other.first.version)).toThrow(TurnError)
      expect(() => store.apply({ op: "restore", path, version: other.bin.version }, "foreign")).toThrow(TurnError)
      const restored = store.apply({ op: "restore", path, version: own.bin.version }, "restore").entry
      expect(store.read(path, restored.version).toString()).toBe(owner + "2")
      expect(store.versions(path)).toContainEqual(own.first)
      expect(store.versions(path)).not.toContainEqual(other.first)
      expect(() => store.read(path, other.latest.version)).toThrow(TurnError)
      expect(store.trash()).toEqual([])
    })
  }
})

it("旧索引只读核验不迁移，正常访问后保持历史，替换或丢失索引时不再自动初始化", () => {
  const { root, file, open, populate, sql } = fixture()
  const old = populate(1, "甲")
  sql(db => db.exec("DROP TABLE IF EXISTS folder_identity"))
  const legacy = readFileSync(file)
  withPilotIndex(root, db => {
    const store = new FolderStore(root, 1, "甲", { db, stage() { throw Error() } })
    expect(store.receipt("create")).toBeUndefined()
    expect(store.trash()).toEqual([])
    expect(() => store.read(path, old.first.version)).toThrow(TurnError)
    expect(() => new FolderStore(root, 2, "乙", { db, stage() { throw Error() } })).toThrow(TurnError)
  })
  expect(readFileSync(file).equals(legacy)).toBe(true)
  open(1, "甲", store => {
    expect(store.trash()).toEqual([old.bin])
    expect(store.read(path, old.first.version).toString()).toBe("甲")
  })
  open(2, "乙", store => expect(store.list("")).toEqual([]))
  renameSync(file, file + ".saved")
  copyFileSync(file + ".saved", file)
  expect(() => open(1, "甲", store => store.trash())).toThrow(TurnError)
  expect(() => open(3, "丙", store => store.list(""))).toThrow(TurnError)
  expect(() => withPilotIndex(root, () => {})).toThrow()
  rmSync(file)
  rmSync(file + ".saved")
  expect(() => open(3, "丙", store => store.list(""))).toThrow(TurnError)
  expect(existsSync(file)).toBe(false)
})
