import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService } from "../src/admin/auth.js"
import { createPilot, pilotFile, type Pilot } from "../src/personal-assistant/folder-pilot.js"
import { verifyLivePilot } from "../src/personal-assistant/folder-pilot-live.js"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import { digest } from "../src/personal-assistant/folder-store-fs.js"
import { TurnError } from "../src/personal-assistant/registry.js"

afterEach(() => { vi.restoreAllMocks() })

function fixture(mode: Pilot["mode"] = "shared", count = 2) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "smbot-live-")))
  onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const base = join(home, "app")
  const dir = join(base, "eabot_config")
  const root = join(home, "试用 目录#1%20")
  mkdirSync(dir, { recursive: true })
  mkdirSync(root)
  const auth = new AuthService({ dir, env: { [ADMIN_PASSWORD_ENV]: randomUUID() } })
  const users = ["t00900302", "t00900301"].map(username => {
    const created = auth.createPlatformUser({ username, name: "合成", email: username + "@example.invalid" })
    if (!created.ok) throw Error(created.code)
    expect(auth.changePassword(created.user.id, created.initialPassword, randomUUID())).toBe("ok")
    return created.user
  })
  const pilot = createPilot(base, mode, root, users.map(u => u.username).reverse())
  const dbFile = join(root, mode, "index.sqlite")
  writeFileSync(pilotFile(base), JSON.stringify(pilot))
  function open(n: number) {
    const id = pilot.members[n]!.id
    return new FolderStore(join(root, mode), id, auth.pluginIdentity(id)!.owner)
  }
  for (let n = 0; n < count; n++) open(n).close()
  const snapshot = () => readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map(entry => {
    const file = join(home, entry)
    return [entry, lstatSync(file).isFile() ? digest(readFileSync(file)) : null]
  })
  return { root, base, open, pilot, dbFile, snapshot, verify: () => verifyLivePilot(base, pilot) }
}

it.each(["isolated", "shared"] as const)("在 %s 的两个实际绑定内同名读写，历史、回执和账号保持原样", mode => {
  const { verify, open, root, snapshot } = fixture(mode)
  const fresh = snapshot()
  verify()
  expect(snapshot()).toEqual(fresh)
  for (const n of [0, 1]) {
    const store = open(n)
    try { store.apply({ op: "create", path: "保留.txt", data: Buffer.from(randomUUID()) }, "user-file") }
    finally { store.close() }
  }
  const before = snapshot()
  const original = FolderStore.prototype.read
  const found = new Set<string>()
  const probe = vi.spyOn(FolderStore.prototype, "read").mockImplementation(function (this: FolderStore, path, version) {
    const slots = join(root, mode, "originals")
    const values = readdirSync(slots).map(slot => readFileSync(join(slots, slot, path), "utf8"))
    expect(new Set(values).size).toBe(2)
    found.add(path)
    return original.call(this, path, version)
  })
  verify()
  expect(found.size).toBe(1)
  expect(probe).toHaveBeenCalledTimes(6)
  expect(snapshot()).toEqual(before)
})

it.each([0, 1])("仅有 %i 份绑定时不创建缺失的存储", count => {
  const { snapshot, verify } = fixture("shared", count)
  const before = snapshot()
  expect(verify).toThrow()
  expect(snapshot()).toEqual(before)
})

it("身份改变、试用封存、索引繁忙时均拒绝，不接管或补建", () => {
  const { verify, snapshot, dbFile, base, pilot } = fixture()
  const db = new DatabaseSync(dbFile)
  try {
    db.exec("BEGIN EXCLUSIVE")
    expect(verify).toThrow()
    db.exec("ROLLBACK")
    db.exec("UPDATE members SET owner='different'")
  } finally { db.close() }
  const before = snapshot()
  expect(verify).toThrow()
  expect(snapshot()).toEqual(before)
  writeFileSync(pilotFile(base) + ".disabled", JSON.stringify(pilot))
  expect(verify).toThrow()
})

it.each(["leak", "unavailable", "write"] as const)("跨成员调用返回 %s 时不能误报，并移除本轮测试文件", failure => {
  const { verify, snapshot } = fixture()
  const before = snapshot()
  if (failure === "write") {
    const apply = FolderStore.prototype.apply
    vi.spyOn(FolderStore.prototype, "apply").mockImplementation(function (this: FolderStore, change, id) {
      if (change.op === "trash") return { entry: this.stat(change.path) }
      return apply.call(this, change, id)
    })
  } else {
    const read = FolderStore.prototype.read
    vi.spyOn(FolderStore.prototype, "read").mockImplementation(function (this: FolderStore, path, version) {
      if (this.stat(path, false).version === version) return read.call(this, path, version)
      if (failure === "leak") return Buffer.from("wrong response")
      throw new TurnError("storage offline")
    })
  }
  expect(verify).toThrow("真实目录隔离或测试文件清理未通过。")
  expect(snapshot()).toEqual(before)
})

it("中断后仅恢复本次试用原文件，标记对应的内容有变化则保留并报错", () => {
  const { root, pilot, dbFile, verify, snapshot } = fixture()
  const before = snapshot()
  const db = new DatabaseSync(dbFile)
  const id = pilot.members[0].id
  const row = db.prepare("SELECT * FROM members WHERE member=?").get(id)!
  db.close()
  const run = randomUUID(), nonce = randomUUID()
  const file = join(root, pilot.mode, "originals", String(row.slot), "smbot-check-" + run + ".txt")
  writeFileSync(file, "保留")
  const st = lstatSync(file, { bigint: true })
  const marker = join(root, ".smbot-check-0.json")
  const record = JSON.stringify({
    binding: digest(JSON.stringify([pilot.volumeEntry, pilot.mode, pilot.members, id, row.slot, row.roots])),
    run, stage: randomUUID(), nonce,
  })
  writeFileSync(marker, record + "\n" + st.dev + "/" + st.ino)
  expect(verify).toThrow()
  expect(readFileSync(file, "utf8")).toBe("保留")
  writeFileSync(file, "SMBot isolation check " + nonce)
  writeFileSync(marker, record + "\n" + st.dev + "/0")
  expect(verify).toThrow()
  expect(readFileSync(file, "utf8")).toBe("SMBot isolation check " + nonce)
  writeFileSync(marker, record + "\n" + st.dev + "/" + st.ino)
  verify()
  expect(snapshot()).toEqual(before)
  writeFileSync(marker, record + "\n" + st.dev + "/" + st.ino)
  verify()
  expect(snapshot()).toEqual(before)
})
