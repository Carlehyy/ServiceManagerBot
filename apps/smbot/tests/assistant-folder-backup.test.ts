import { randomUUID } from "node:crypto"
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, onTestFinished } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, USERS_FILE } from "../src/admin/auth.js"
import { backupWorkspace, restoreWorkspace, verifyWorkspaceBackup } from "../src/personal-assistant/folder-backup.js"
import { assistantPolicy, pilotFile, recordPilotRuntime } from "../src/personal-assistant/folder-pilot.js"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import { identity } from "../src/personal-assistant/folder-store-fs.js"

function fixture(mode: "shared" | "isolated" = "isolated") {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-backup-")))
  onTestFinished(() => rmSync(home, { force: true, recursive: true }))
  const base = join(home, "source")
  const target = join(home, "other")
  const root = join(home, "个人目录 #1%")
  const destination = join(home, "restore")
  const archive = join(home, "backup")
  const dir = join(base, "eabot_config")
  const config = join(target, "eabot_config")
  mkdirSync(dir, { recursive: true })
  mkdirSync(config, { recursive: true })
  const auth = new AuthService({ dir, env: { [ADMIN_PASSWORD_ENV]: randomUUID() } })
  function register(username: string) {
    const result = auth.createPlatformUser({ username, name: "合成成员", email: username + "@example.com" })
    if (!result.ok) throw Error(result.code)
    const { id } = result.user
    expect(auth.changePassword(id, result.initialPassword, randomUUID())).toBe("ok")
    return { id, owner: auth.workspaceIdentity(id)! }
  }
  const a = register("t00900011")
  const b = register("t00900012")
  const users = join(config, USERS_FILE)
  copyFileSync(join(dir, USERS_FILE), users)
  const { access } = assistantPolicy(base, mode, { SMBOT_ASSISTANT_WORKSPACE_ROOT: root }, auth)
  const data = join(root, mode)
  const index = join(data, "index.sqlite")
  const use = <T>(location: string, user: typeof a, fn: (store: FolderStore) => T) => {
    const store = new FolderStore(join(location, mode), user.id, user.owner)
    try { return fn(store) } finally { store.close() }
  }
  const path = "同名.md"
  const create = { op: "create" as const, path, data: Buffer.from("甲-初稿") }
  const first = use(root, a, store => store.apply(create, "same"))
  access!.workspace!.bindIndex!()
  const second = use(root, b, store => store.apply({ ...create, data: Buffer.from("乙") }, "same"))
  const binding = join(config, "assistant-workspace." + mode + ".json")
  const backup = () => backupWorkspace(base, mode, archive)
  const restore = (sha256: string) => restoreWorkspace(target, archive, sha256, destination)
  return { base, mode, access, a, b, data, root, target, config, destination, archive, users, index, path, create,
    first, second, use, binding, backup, restore }
}

it.each(["isolated", "shared"] as const)("在新物理目录恢复 %s 的双方文件、历史、回收站与回执", mode => {
  const { a, b, root, target, config, destination, archive, index, path, create, first, second, use, backup, restore } = fixture(mode)
  const removed = use(root, a, store => {
    store.apply({ op: "edit", path, version: first.entry.version, data: Buffer.from("甲-定稿") }, "edit")
    const dir = "多级"
    const child = dir + "/草稿.txt"
    store.apply({ op: "mkdir", path: dir }, "dir")
    const old = store.apply({ ...create, path: child }, "child").entry
    store.apply({ op: "edit", path: child, data: Buffer.from("回收"), version: old.version }, "again")
    const trash = store.apply({ op: "trash", path: dir, version: store.stat(dir).version }, "remove").entry
    store.reserveTurn("registered", "synthetic")
    return { old, trash }
  })
  const before = readFileSync(index)
  const info = backup()
  expect(info.members).toBe(2)
  expect(info.sha256).toMatch(/^[a-f0-9]{64}$/)
  expect(verifyWorkspaceBackup(archive, info.sha256)).toEqual(info)
  expect(readdirSync(archive, { recursive: true }).some(name => String(name).endsWith(USERS_FILE))).toBe(false)
  if (process.platform !== "win32") expect(lstatSync(archive).mode & 0o077).toBe(0)
  expect(restore(info.sha256)).toEqual(info)
  expect(readFileSync(index)).toEqual(before)
  const physical = (file: string) => identity(lstatSync(file, { bigint: true }))
  expect(physical(join(destination, mode, "index.sqlite"))).not.toBe(physical(index))
  const auth = new AuthService({ dir: config, env: { [ADMIN_PASSWORD_ENV]: randomUUID() } })
  const policy = assistantPolicy(target, mode, { SMBOT_ASSISTANT_WORKSPACE_ROOT: destination }, auth)
  expect(policy.root).toBe(destination)
  expect(policy.access!.workspace!.allows(a.id, a.owner)).toBe(true)
  expect(policy.access!.workspace!.allows(b.id, a.owner)).toBe(false)
  expect(() => use(destination, { id: a.id, owner: b.owner }, () => {})).toThrow()
  use(destination, a, store => {
    expect(store.apply(create, "same")).toEqual(first)
    expect(() => store.reserveTurn("registered", "synthetic")).toThrow()
    expect(store.read(path, store.stat(path).version).toString()).toBe("甲-定稿")
    expect(store.versions(path)).toContainEqual(first.entry)
    expect(store.read(path, first.entry.version)).toEqual(create.data)
    expect(() => store.read(path, second.entry.version)).toThrow()
    expect(store.trash()).toEqual([removed.trash])
    store.apply({ op: "restore", path: removed.trash.path, version: removed.trash.version }, "restore")
    expect(store.versions(removed.old.path)).toContainEqual(removed.old)
    expect(store.read(removed.old.path, store.stat(removed.old.path).version).toString()).toBe("回收")
  })
  use(destination, b, store => {
    expect(store.read(path, store.stat(path).version).toString()).toBe("乙")
    expect(() => store.read(path, first.entry.version)).toThrow()
    expect(store.trash()).toEqual([])
    expect(() => store.apply({ op: "restore", path: removed.trash.path, version: removed.trash.version }, "bad")).toThrow()
  })
  expect(verifyWorkspaceBackup(archive, info.sha256)).toEqual(info)
  expect(use(root, a, store => store.trash())).toEqual([removed.trash])
}, 120_000)

it("备份时拒绝在线、未完成操作、散落文件、链接、密钥异常和损坏的索引", () => {
  const { access, base, archive, data, index, a, backup } = fixture()
  const stop = recordPilotRuntime(base, 40991, access)!
  expect(existsSync(pilotFile(base) + ".runtime")).toBe(true)
  expect(backup).toThrow()
  stop()
  const db = new DatabaseSync(index)
  try {
    db.exec("BEGIN IMMEDIATE")
    expect(backup).toThrow()
    db.exec("ROLLBACK")
    db.prepare("INSERT INTO requests VALUES(?, '@recovery', 'synthetic', ?)").run(a.id, '{"pending":{}}')
    expect(backup).toThrow()
    db.exec("DELETE FROM requests WHERE request='@recovery'")
  } finally { db.close() }
  const stage = join(data, "staging")
  const orphan = join(stage, readdirSync(stage)[0]!, "orphan")
  writeFileSync(orphan, "pending")
  expect(backup).toThrow()
  rmSync(orphan)
  const originals = join(data, "originals")
  const slot = join(originals, readdirSync(originals)[0]!)
  const link = join(slot, "linked.txt")
  const original = join(slot, "同名.md")
  const other = join(originals, readdirSync(originals)[1]!, "外来文件.md")
  renameSync(original, other)
  expect(backup).toThrow(/归属/)
  renameSync(other, original)
  linkSync(original, link)
  expect(backup).toThrow()
  rmSync(link)
  const originalBytes = readFileSync(original)
  writeFileSync(original, "modified")
  expect(backup).toThrow()
  writeFileSync(original, originalBytes)
  const key = join(data, "versions", "master.key")
  const good = readFileSync(key)
  writeFileSync(key, Buffer.alloc(32))
  expect(backup).toThrow()
  writeFileSync(key, good)
  expect(existsSync(archive)).toBe(false)
  const wal = new DatabaseSync(index)
  try { wal.exec("PRAGMA journal_mode=WAL") } finally { wal.close() }
  expect(backup).toThrow()
  expect(readdirSync(data).filter(file => file.startsWith("index."))).toEqual(["index.sqlite"])
  writeFileSync(index, "broken")
  expect(backup).toThrow()
}, 120_000)

it("只接受单独保存的校验值、严格匹配的账号和全新目标，篡改后不能创建绑定", () => {
  const { target, users, archive, destination, binding, backup, restore } = fixture()
  const { sha256 } = backup()
  const valid = readFileSync(users, "utf8")
  const mismatched = JSON.parse(valid)
  mismatched.users.find((u: { role: string }) => u.role === "user").createdAt = randomUUID()
  writeFileSync(users, JSON.stringify(mismatched))
  expect(() => restore(sha256)).toThrow()
  writeFileSync(users, valid)
  expect(() => restore("0".repeat(64))).toThrow()
  expect(existsSync(destination)).toBe(false)
  writeFileSync(binding, "reserved")
  expect(() => restore(sha256)).toThrow()
  expect(readFileSync(binding, "utf8")).toBe("reserved")
  rmSync(binding)
  mkdirSync(destination)
  expect(() => restore(sha256)).toThrow()
  rmSync(destination, { recursive: true })
  symlinkSync(target, destination, "junction")
  expect(() => restore(sha256)).toThrow()
  rmSync(destination, { force: true })
  const originals = join(archive, "payload", "originals")
  const sample = join(originals, readdirSync(originals)[0]!, "同名.md")
  const body = readFileSync(sample)
  writeFileSync(sample, Buffer.alloc(body.length, 0x41))
  expect(() => verifyWorkspaceBackup(archive, sha256)).toThrow()
  expect(() => restore(sha256)).toThrow()
  expect(existsSync(binding)).toBe(false)
  expect(existsSync(destination)).toBe(false)
  writeFileSync(sample, body)
  writeFileSync(join(archive, "payload", "index.sqlite"), "damaged")
  expect(() => verifyWorkspaceBackup(archive, sha256)).toThrow()
}, 120_000)
