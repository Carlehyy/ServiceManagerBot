import { randomUUID } from "node:crypto"
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, onTestFinished } from "vitest"
import type { WorkspaceScope } from "../src/personal-assistant/folder-pilot.js"
import { checkPilotBindings } from "../src/personal-assistant/folder-pilot-bindings.js"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import { identity } from "../src/personal-assistant/folder-store-fs.js"

function fixture(mode: WorkspaceScope["mode"] = "shared") {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "pilot-bindings-")))
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, "试用 空间#%20")
  mkdirSync(root)
  const dir = join(root, mode)
  const index = join(dir, "index.sqlite")
  const accounts = [1, 2, 3, 4].map(id => ({ id, owner: String(randomUUID()) }))
  const scope: WorkspaceScope = {
    id: randomUUID(), mode, root,
    volumeEntry: identity(lstatSync(root, { bigint: true })),
  }
  const init = (n: number) => new FolderStore(dir, n + 1, accounts[n]!.owner).close()
  const change = (sql: string) => {
    const db = new DatabaseSync(index)
    try { db.exec(sql) } finally { db.close() }
  }
  const select = () => checkPilotBindings(scope, accounts)
  const check = () => select().count
  return { tmp, root, dir, index, scope, accounts, init, check, change, select }
}

function layout(root: string) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const st = lstatSync(join(root, String(name)), { bigint: true })
    return [name, identity(st), st.ctimeNs, st.mtimeNs, st.size]
  })
}

it.each(["shared", "isolated"] as const)("只核验 %s 模式下已建的绑定，不建目录、不补成员、不打开成员文件", mode => {
  const { root, dir, index, init, check } = fixture(mode)
  writeFileSync(join(root, "保留.txt"), "合成")
  mkdirSync(join(root, mode === "shared" ? "isolated" : "shared"))
  const before = layout(root)
  expect(check()).toBe(0)
  expect(layout(root)).toEqual(before)
  mkdirSync(dir)
  expect(check()).toBe(0)
  expect(readdirSync(dir)).toEqual([])
  init(1)
  const slot = join(dir, "originals", readdirSync(join(dir, "originals"))[0]!)
  writeFileSync(join(slot, "合成.txt"), Buffer.from([0xff]))
  for (const expected of [1, 2]) {
    if (expected === 2) init(0)
    const old = layout(root)
    const data = readFileSync(index)
    expect(check()).toBe(expected)
    expect(layout(root)).toEqual(old)
    expect(readFileSync(index).equals(data)).toBe(true)
    expect(readdirSync(join(dir, "versions"))).toEqual([])
  }
})

it("拒绝散落数据、缺失索引及未登记的槽位，不尝试重建", () => {
  const { root, dir, index, init, check } = fixture()
  const alias = join(root, "SHARED")
  mkdirSync(alias)
  expect(check).toThrow(/绑定/)
  rmSync(alias, { recursive: true })
  mkdirSync(dir)
  const stray = join(dir, "散落.txt")
  writeFileSync(stray, "合成")
  expect(check).toThrow(/绑定/)
  expect(readdirSync(dir)).toEqual(["散落.txt"])
  rmSync(stray)
  init(0)
  const orphan = join(dir, "trash", randomUUID())
  mkdirSync(orphan)
  expect(check).toThrow(/绑定/)
  rmSync(orphan, { recursive: true })
  rmSync(index)
  expect(check).toThrow(/绑定/)
  expect(readdirSync(dir)).not.toContain("index.sqlite")
})

it("按账号 ID 选两名当前成员，其他绑定完整核验，已停用成员不参与读写", () => {
  const { init, select, root, accounts, change } = fixture()
  for (const n of [2, 3, 1, 0]) init(n)
  const before = layout(root)
  const first = select()
  expect(first.count).toBe(4)
  expect(first.pair.map(row => row.id)).toEqual([1, 2])
  accounts.reverse()
  expect(select()).toEqual(first)
  accounts.pop()
  const next = select()
  expect(next.count).toBe(3)
  expect(next.pair.map(row => row.id)).toEqual([2, 3])
  expect(next.fingerprint).not.toBe(first.fingerprint)
  expect(layout(root)).toEqual(before)
  // Slot 4 is outside the selected pair. It must still be checked.
  change("UPDATE members SET roots='other' WHERE member=4")
  expect(select).toThrow(/绑定/)
})

it("拒绝账号重建、账号编号变化、归属重复、零条记录和非法目录标识", () => {
  const { check, init, change, accounts } = fixture()
  init(0)
  const original = accounts[0]!.owner
  accounts[0]!.owner = randomUUID()
  expect(check).toThrow(/绑定/)
  accounts[0]!.owner = original
  init(2)
  change("UPDATE members SET member=5 WHERE member=3")
  expect(check).toThrow(/绑定/)
  change("UPDATE members SET owner=(SELECT owner FROM members WHERE member=1) WHERE member=5")
  expect(check).toThrow(/绑定/)
  change("DELETE FROM members WHERE member=5; UPDATE members SET slot='../outside'")
  expect(check).toThrow(/绑定/)
  change("DELETE FROM members")
  expect(check).toThrow(/绑定/)
})

it("拒绝硬链接索引、替换后的实体目录、指向原实体的联接以及模式别名", () => {
  const { root, tmp, dir, index, init, check, scope, accounts } = fixture()
  init(0)
  const alias = join(root, "index-alias")
  linkSync(index, alias)
  expect(check).toThrow(/绑定/)
  rmSync(alias)
  expect(check()).toBe(1)
  const slot = join(dir, "staging", readdirSync(join(dir, "staging"))[0]!)
  const moved = join(tmp, "moved")
  renameSync(slot, moved)
  mkdirSync(slot)
  expect(check).toThrow(/绑定/)
  rmSync(slot, { recursive: true })
  symlinkSync(moved, slot, process.platform === "win32" ? "junction" : "dir")
  expect(check).toThrow(/绑定/)
  rmSync(slot)
  renameSync(moved, slot)
  renameSync(dir, moved)
  symlinkSync(moved, dir, process.platform === "win32" ? "junction" : "dir")
  expect(check).toThrow(/绑定/)
  expect(() => checkPilotBindings({ ...scope, volumeEntry: "replaced" }, accounts)).toThrow(/绑定/)
})

it("存在日志或 WAL 格式时拒绝，不恢复数据库也不生成 WAL、SHM", () => {
  const { dir, index, init, check, change } = fixture()
  init(0)
  const journal = index + "-journal"
  writeFileSync(journal, "synthetic")
  expect(check).toThrow(/绑定/)
  expect(readFileSync(journal, "utf8")).toBe("synthetic")
  rmSync(journal)
  change("PRAGMA journal_mode=WAL")
  const before = layout(dir)
  expect(check).toThrow(/绑定/)
  expect(layout(dir)).toEqual(before)
  expect(readdirSync(dir).filter(name => name.startsWith("index.sqlite-"))).toEqual([])
})

it("拒绝被副本替换的新索引，旧版索引只核验且不写入实体绑定", () => {
  const { tmp, index, init, check, change } = fixture()
  init(0)
  const original = join(tmp, "old.sqlite")
  renameSync(index, original)
  writeFileSync(index, readFileSync(original))
  expect(check).toThrow(/绑定/)
  change("DROP TABLE folder_identity")
  const legacy = readFileSync(index)
  expect(check()).toBe(1)
  expect(readFileSync(index).equals(legacy)).toBe(true)
})
