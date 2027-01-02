import { createHmac, randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from "node:fs"
import { extname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { AccountCipher } from "../config/account-storage.js"
import type { FolderEntry, FolderResult } from "./folder-contract.js"
import { changed, denied, digest, directory, fold, identity, MiB, type Item } from "./folder-store-fs.js"
import { winFiles } from "./folder-store-win.js"
import { TurnError } from "./registry.js"

type Receipt = { binding: string; result: string | null }
const areas = ["originals", "staging", "trash"]
const slotId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const activity = `
  CREATE TABLE keycheck (member INTEGER PRIMARY KEY, marker TEXT NOT NULL) STRICT;
  CREATE TABLE requests (member INTEGER NOT NULL, request TEXT NOT NULL, binding TEXT NOT NULL, result TEXT,
    PRIMARY KEY(member,request)) STRICT;
  CREATE TABLE refs (member INTEGER NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, digest TEXT,
    PRIMARY KEY(member,version)) STRICT;
  CREATE TABLE snapshots (member INTEGER NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, object TEXT NOT NULL,
    series TEXT NOT NULL, modified INTEGER NOT NULL, size INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(member,version)) STRICT;
  CREATE INDEX snapshot_object ON snapshots(member, object);
  CREATE INDEX snapshot_series ON snapshots(member, series);
  CREATE TABLE bin (member INTEGER NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, slot TEXT NOT NULL,
    stamp TEXT, directory INTEGER NOT NULL, size INTEGER NOT NULL, bytes INTEGER NOT NULL, modified INTEGER NOT NULL,
    PRIMARY KEY(member, version)) STRICT;`
const schema = `
  CREATE TABLE members (member INTEGER PRIMARY KEY, owner TEXT NOT NULL, slot TEXT UNIQUE NOT NULL, roots TEXT NOT NULL) STRICT;
  ${activity}
  PRAGMA user_version=1;`

// Version 1 stores predate this physical file binding. Do not write it from
// the read-only probe. An existing binding must match even on a new connection.
export function boundIndex(db: DatabaseSync, id: string) {
  const table = db.prepare("SELECT type FROM main.sqlite_schema WHERE name='folder_identity'").get()
  if (!table) return false
  if (table.type !== "table" || db.prepare("SELECT file FROM main.folder_identity WHERE singleton=1").get()?.file !== id)
    denied()
  return true
}

// Only during initial upgrade or enrollment. Never take over a detached slot
// after a partial restore, even if its member had no snapshots or receipts.
function checkLayout(db: DatabaseSync, root: string, upgrading: boolean) {
  const rows = db.prepare("SELECT slot,roots FROM main.members").all()
  if (!rows.length) denied()
  const versions = ":" + directoryId(join(root, "versions"))
  const slots = new Set<string>()
  for (const row of rows) {
    const slot = String(row.slot)
    if (!slotId.test(slot) || slots.has(slot) || !String(row.roots).endsWith(versions) ||
        upgrading && row.roots !== folderFingerprint(root, slot)) denied()
    slots.add(slot)
  }
  for (const area of areas) {
    const dir = join(root, area)
    const names = directory(dir, () => readdirSync(dir))
    if (names.length !== slots.size || names.some(name => !slots.has(name))) denied()
  }
}

// Keep the real members table and the exact per-member directories. Shadow
// activity tables on this connection only. No receipts, keys or versions are
// persisted. Hold the lock only around the synchronous filesystem checks.
export function withPilotIndex(root: string, run: (db: DatabaseSync) => void) {
  const file = join(root, "index.sqlite")
  const pin = winFiles()?.pin(file, false, false, true)
  try {
    const st = lstatSync(file, { bigint: true })
    if (!st.isFile() || st.nlink !== 1n || (pin && pin.inode !== st.ino)) denied()
    const unlock = winFiles()?.acquire(digest(identity(st)))
    try {
      const db = new DatabaseSync(pathToFileURL(file).href + "?mode=ro", { readOnly: true, allowExtension: false })
      try {
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY")
        if (db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
            identity(st) !== identity(lstatSync(file, { bigint: true }))) denied()
        boundIndex(db, identity(st))
        db.exec(activity.replaceAll("CREATE TABLE ", "CREATE TEMP TABLE "))
        run(db)
      } finally { db.close() }
    } finally { unlock?.() }
  } finally { pin?.release() }
}

function open(root: string) {
  const file = join(root, "index.sqlite")
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  // Do not adopt a detached originals tree if its index was lost.
  if (info ? !info.isFile() || info.nlink !== 1n || !info.size : readdirSync(root).length) denied()
  // Existing SQLite connections share writes. Check this entry for reparse
  // points while allowing the database to remain open in other requests.
  const pin = info && winFiles()?.pin(file, false, false, true)
  try {
    if (pin && pin.inode !== info?.ino) denied()
    const db = new DatabaseSync(info ? pathToFileURL(file).href + "?mode=rw" : file, { allowExtension: false })
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL")
      if (!info) db.exec("BEGIN IMMEDIATE;" + schema)
      if (db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
          info && identity(info) !== identity(lstatSync(file, { bigint: true }))) denied()
      return { db, fresh: !info }
    } catch (error) { db.close(); throw error }
  } finally { pin?.release() }
}

function directoryId(dir: string) {
  return directory(dir, () => identity(lstatSync(dir, { bigint: true })))
}

// Only after a confirmed rollback. Never recurse into a slot or remove an
// existing, replaced or nonempty directory, even if registration failed.
function rollbackSlots(db: DatabaseSync, created: [string, string][]) {
  try { db.exec("ROLLBACK") } catch { return }
  for (const [dir, id] of created) {
    try {
      directory(join(dir, ".."), () => {
        if (directoryId(dir) === id) rmdirSync(dir)
      })
    } catch { /* Keep uncertain slots for operator review. */ }
  }
}

export function folderFingerprint(root: string, slot: string) {
  return [join(root, "originals", slot), join(root, "staging", slot), join(root, "trash", slot), join(root, "versions")]
    .map(directoryId).join(":")
}

export class FolderIndex {
  readonly slot: string
  readonly originals: string
  readonly staging: string
  readonly bin: string
  readonly db: DatabaseSync
  private readonly cipher: AccountCipher
  private readonly roots: string
  private readonly indexId: string

  constructor(private root: string, readonly member: number, private owner: string, probe?: DatabaseSync) {
    const { db, fresh } = probe ? { db: probe, fresh: false } : open(root)
    const created: [string, string][] = []
    this.db = db
    try {
      this.indexId = identity(lstatSync(join(root, "index.sqlite"), { bigint: true }))
      const bound = boundIndex(db, this.indexId)
      let row = this.account()
      const register = !probe && (!bound || !row)
      // Serialize the absence check and INSERT. Closing on failure rolls back
      // the whole enrollment, including any pending initial schema creation.
      if (register && !fresh) {
        db.exec("BEGIN IMMEDIATE")
        row = this.account()
      }
      if (row ? row.owner !== this.owner : probe) denied()
      if (register && !fresh) checkLayout(db, root, !bound)
      this.slot = row ? String(row.slot) : randomUUID()
      if (!slotId.test(this.slot)) denied()
      this.originals = join(root, "originals", this.slot)
      this.staging = join(root, "staging", this.slot)
      this.bin = join(root, "trash", this.slot)
      const keyDir = join(root, "versions")
      this.cipher = new AccountCipher(probe ? null : keyDir, "assistant-attachment")
      if (!row) {
        // These records use the numeric ID. Not one of them may be inherited
        // by an account whose owner/slot binding is absent.
        if (!register) denied()
        for (const table of ["keycheck", "requests", "refs", "snapshots", "bin"])
          if (db.prepare(`SELECT 1 FROM main.${table} WHERE member=? LIMIT 1`).get(member)) denied()
        if (fresh) for (const part of [...areas, "versions"]) directory(join(root, part), () => {}, true)
        for (const dir of [this.originals, this.staging, this.bin])
          directory(join(dir, ".."), () => {
            mkdirSync(dir, { mode: 0o700 })
            created.push([dir, directoryId(dir)])
          })
      }
      this.roots = folderFingerprint(root, this.slot)
      if (!row)
        this.db.prepare("INSERT INTO members VALUES(?,?,?,?)").run(member, owner, this.slot, this.roots)
      else if (row.roots !== this.roots) denied()
      if (register) {
        if (!bound) {
          db.exec("CREATE TABLE folder_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), file TEXT NOT NULL) STRICT")
          db.prepare("INSERT INTO folder_identity VALUES(1,?)").run(this.indexId)
        }
        db.exec("COMMIT")
      }
    } catch (error) {
      if (created.length) rollbackSlots(db, created)
      if (!probe) db.close()
      throw error
    }
  }

  private account() { return this.db.prepare("SELECT * FROM members WHERE member=?").get(this.member) }

  guarded<T>(fn: () => T): T {
    const unlock = winFiles()?.acquire(digest(this.indexId))
    try {
      return directory(this.originals, () => directory(this.staging, () =>
        directory(this.bin, () => this.verifyAndRun(fn))))
    } finally { unlock?.() }
  }

  private verifyAndRun<T>(fn: () => T): T {
    const versions = join(this.root, "versions")
    return directory(versions, () => {
      const index = lstatSync(join(this.root, "index.sqlite"), { bigint: true })
      // The four directories are already checked and held by the surrounding
      // synchronous guards. Recheck their identities without reopening every ancestor.
      const roots = [this.originals, this.staging, this.bin, versions]
        .map(dir => identity(lstatSync(dir, { bigint: true }))).join(":")
      const row = this.account()
      if (!index.isFile() || index.nlink !== 1n || identity(index) !== this.indexId ||
          !row || row.owner !== this.owner || row.slot !== this.slot || row.roots !== this.roots ||
          roots !== this.roots) denied()
      const key = join(versions, "master.key")
      const st = lstatSync(key, { throwIfNoEntry: false })
      if (st && (!st.isFile() || st.nlink !== 1)) denied()
      const pin = st && winFiles()?.pin(key, false, false)
      try { return fn() } finally { pin?.release() }
    })
  }

  // Each operation is durable before touching an original. Never replay an
  // interrupted write, even if the web receipt or its conversation was lost.
  receipt(request: string, binding?: string): FolderResult | undefined {
    if (typeof request !== "string" || !/^[\w:.-]{1,128}$/.test(request)) throw new TurnError("操作编号无效。")
    const row = this.db.prepare("SELECT binding,result FROM requests WHERE member=? AND request=?")
      .get(this.member, request) as Receipt | undefined
    if (!row) return
    if (binding && row.binding !== binding) throw new TurnError("该编号已用于其他操作，请刷新后再试。")
    if (request.startsWith("turn:")) throw new TurnError("此请求已登记，请查看原会话，未重复执行。")
    if (!row.result) throw new TurnError("上一次操作未能确认，请核对个人目录，未自动重试。")
    const result = JSON.parse(row.result)
    if (result.error) throw new TurnError(result.error)
    return result
  }

  begin(request: string, binding: string) {
    this.db.prepare("INSERT INTO requests(member, request, binding) VALUES(?,?,?)").run(this.member, request, binding)
  }
  done(request: string, result: FolderResult | {error: string}) {
    const updated = this.db.prepare("UPDATE requests SET result=? WHERE member=? AND request=? AND result IS NULL")
      .run(JSON.stringify(result), this.member, request)
    if (updated.changes !== 1) denied()
  }

  remember(item: Item, bytes?: Buffer) {
    const { path, version } = item.entry
    const hash = bytes ? digest(bytes) : null
    const row = this.db.prepare("SELECT path,digest FROM refs WHERE member=? AND version=?").get(this.member, version)
    if (!row) this.db.prepare("INSERT INTO refs VALUES(?,?,?,?)").run(this.member, version, path, hash)
    else if (row.path !== path || hash && row.digest && row.digest !== hash) changed()
    else if (!row.digest && hash) this.db.prepare("UPDATE refs SET digest=? WHERE member=? AND version=?")
      .run(hash, this.member, version)
  }

  known(path: string, version: string) {
    return !!this.db.prepare("SELECT 1 FROM refs WHERE member=? AND version=? AND path=?").get(this.member, version, path)
  }

  series(item: Item): string {
    const id = identity(item.stat)
    const row = this.db.prepare("SELECT series FROM snapshots WHERE member=? AND object=? ORDER BY rowid DESC LIMIT 1")
      .get(this.member, id)
    return row ? String(row.series) : digest(this.slot + id)
  }

  // A rename preserves history but an old message reference must only work
  // with its own path. Derive a separate reference at the new name.
  private historyRows(item: Item) {
    const { path } = item.entry
    return this.db.prepare("SELECT version,path,size,modified FROM snapshots WHERE member=? AND series=? AND version<>? ORDER BY rowid DESC")
      .all(this.member, this.series(item), item.entry.version)
      .filter(row => fold(extname(path)) === fold(extname(String(row.path))))
      .map(row => ({
        row,
        version: row.path === path ? String(row.version) :
          createHmac("sha256", this.slot).update(JSON.stringify([path, row.version])).digest("hex"),
      }))
  }

  history(item: Item): FolderEntry[] {
    return this.historyRows(item).map(({ row, version }) => ({
      path: item.entry.path, version, size: Number(row.size), modified: Number(row.modified), directory: false,
    }))
  }

  private hasSnapshotKey() {
    const marker = this.db.prepare("SELECT marker FROM keycheck WHERE member=?").get(this.member)
    if (!marker) return false
    if (this.cipher.open(this.member, String(marker.marker)) !== this.slot) denied()
    return true
  }

  reserve(size: number) {
    const row = this.db.prepare("SELECT sum(size) AS bytes, count(*) AS n FROM snapshots WHERE member=?").get(this.member)!
    if (Number(row.bytes) + size > 256 * MiB || Number(row.n) >= 16384)
      throw new TurnError("个人目录版本空间不足，未修改原件。")
    // Before publishing a file, prove the original snapshot key is present
    // and usable. An empty key directory beside existing history is not new.
    if (!this.hasSnapshotKey()) {
      if (row.n) denied()
      const fresh = !this.db.prepare("SELECT 1 FROM keycheck LIMIT 1").get() &&
        !this.db.prepare("SELECT 1 FROM snapshots LIMIT 1").get()
      const sealed = this.cipher.seal(this.member, this.slot, fresh)
      this.db.prepare("INSERT INTO keycheck VALUES(?,?)").run(this.member, sealed)
    }
  }

  // The same cipher as attachments, with a separate master key. Keep each
  // authenticated piece below AccountCipher's document limit.
  capture(item: Item, bytes: Buffer, series = this.series(item)) {
    const { version, path, modified, size } = item.entry
    this.remember(item, bytes)
    if (this.db.prepare("SELECT 1 FROM snapshots WHERE member=? AND version=?").get(this.member, version)) {
      if (!this.snapshot(path, version)?.equals(bytes)) denied()
      return
    }
    this.reserve(size)
    const parts = []
    for (let i = 0; i === 0 || i < bytes.length; i += MiB)
      parts.push(this.cipher.seal(this.member,
        { version, i, part: bytes.subarray(i, i + MiB).toString("base64") }, false))
    this.db.prepare("INSERT INTO snapshots VALUES(?,?,?,?,?,?,?,?)")
      .run(this.member, version, path, identity(item.stat), series, modified, size, JSON.stringify(parts))
  }

  snapshot(path: string, version: string, current?: Item) {
    const select = this.db.prepare("SELECT size,body FROM snapshots WHERE member=? AND version=? AND path=?")
    let row = select.get(this.member, version, path)
    if (!row && current && !current.entry.directory) {
      const alias = this.historyRows(current).find(entry => entry.version === version)
      if (!alias) return
      version = String(alias.row.version)
      row = select.get(this.member, version, alias.row.path!)
    }
    if (!row) return
    if (!this.hasSnapshotKey()) denied()
    const bytes = Buffer.concat(JSON.parse(String(row.body)).map((part: string, n: number) => {
      const payload = this.cipher.open(this.member, part) as { version: string; i: number; part: string }
      if (payload.version !== version || payload.i !== n * MiB) denied()
      return Buffer.from(payload.part, "base64")
    }))
    if (bytes.length !== row.size) denied()
    return bytes
  }
}
