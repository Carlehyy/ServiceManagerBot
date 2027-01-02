import { lstatSync, readSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { AccountCipher } from "../config/account-storage.js"
import { exact, indexHash, physical, put, regular, requireBackup } from "./folder-backup-files.js"
import { checkBytes, digest, directory, MiB, safePath } from "./folder-store-fs.js"
import { boundIndex } from "./folder-store-index.js"
import { winFiles } from "./folder-store-win.js"

export const hash = z.string().regex(/^[0-9a-f]{64}$/)
const member = z.object({ member: z.int().positive(), slot: z.uuidv4(), owner: hash, roots: z.string().min(1) })
export type Member = z.infer<typeof member>
const slotTables = ["keycheck", "requests", "refs", "snapshots", "bin"]
const tables = new Set(["members", "folder_identity", ...slotTables])
const layout = ["originals", "trash", "staging", "versions", "index.sqlite"]

function validate(db: DatabaseSync, original: string) {
  requireBackup(db.prepare("PRAGMA user_version").get()?.user_version === 1 &&
    db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok")
  const list = db.prepare("PRAGMA table_list").all().filter(t => t.schema === "main" && t.name !== "sqlite_schema")
  requireBackup(list.length === tables.size && list.every(t => t.type === "table" && t.strict === 1 && tables.has(String(t.name))) &&
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get() &&
    boundIndex(db, original) && db.prepare("SELECT COUNT(*) AS n FROM folder_identity").get()?.n === 1)
  for (const table of slotTables)
    requireBackup(!db.prepare(`SELECT 1 FROM ${table} WHERE member NOT IN (SELECT member FROM members) LIMIT 1`).get())
  requireBackup(!db.prepare("SELECT 1 FROM requests WHERE request='@recovery' LIMIT 1").get(),
    "请先完成个人目录异常恢复，再停服备份。")
  for (const row of db.prepare("SELECT result FROM requests WHERE result IS NOT NULL").iterate()) {
    const value = JSON.parse(String(row.result))
    requireBackup(value && typeof value === "object" && !("pending" in value) &&
      (typeof value.error === "string" || safePath(value.entry?.path) && hash.safeParse(value.entry?.version).success))
  }
  const rows = db.prepare("SELECT member,owner,slot,roots FROM members ORDER BY member").all().map(row => member.parse(row))
  requireBackup(rows.length && new Set(rows.map(row => row.owner)).size === rows.length &&
    new Set(rows.map(row => row.slot)).size === rows.length)
  return rows
}

// Hold the service's Windows mutex and a SQLite writer reservation for the
// entire offline source scan. The archive itself is always opened immutable.
export function withIndex<T>(dir: string, original: string, kind: "source" | "archive" | "restore",
    run: (db: DatabaseSync, rows: Member[]) => T, expectedHash?: string) {
  return directory(dir, () => {
    exact(dir, layout)
    const file = join(dir, "index.sqlite")
    const st = lstatSync(file, { bigint: true })
    requireBackup(st.isFile() && st.nlink === 1n && st.size >= 100n)
    const readOnly = kind === "archive"
    const pin = winFiles()?.pin(file, false, false, !readOnly)
    try {
      requireBackup(!pin || pin.inode === st.ino)
      if (expectedHash) requireBackup(indexHash(dir) === expectedHash, "备份索引校验值不匹配。")
      // Reject WAL format before SQLite can create or recover any sidecar.
      regular(file, Number.MAX_SAFE_INTEGER, fd => {
        const header = Buffer.alloc(20)
        requireBackup(readSync(fd, header) === header.length && header.toString("latin1", 0, 16) === "SQLite format 3\0" &&
          header[18] === 1 && header[19] === 1)
      })
      const unlock = winFiles()?.acquire(digest(physical(file)))
      try {
        const uri = pathToFileURL(file).href + (readOnly ? "?mode=ro&immutable=1" : "?mode=rw")
        const db = new DatabaseSync(uri, { allowExtension: false, readOnly })
        try {
          db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY")
          requireBackup(db.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete")
          if (!readOnly) db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE")
          const result = run(db, validate(db, original))
          if (!readOnly) db.exec(kind === "restore" ? "COMMIT" : "ROLLBACK")
          exact(dir, layout)
          return result
        } finally { db.close() }
      } finally { unlock?.() }
    } finally { pin?.release() }
  })
}

// SQLite's own copy avoids copying unallocated pages and works even across
// the Win32 byte-range lock at 1 GiB. The source reservation remains held.
export function copyIndex(dir: string, target: string) {
  const file = join(target, "index.sqlite")
  put(file, "")
  const db = new DatabaseSync(pathToFileURL(join(dir, "index.sqlite")).href + "?mode=ro&immutable=1",
    { allowExtension: false, readOnly: true })
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY")
    db.prepare("VACUUM INTO ?").run(file)
  } finally { db.close() }
}

// Decrypt every authenticated chunk and compare against its original content
// digest. A valid master-key marker alone does not prove history is readable.
export function validateHistory(db: DatabaseSync, dir: string, rows: Member[]) {
  const versions = join(dir, "versions")
  const needed = db.prepare("SELECT 1 FROM keycheck LIMIT 1").get()
  return directory(versions, () => {
    exact(versions, needed ? ["master.key"] : [])
    if (!needed) {
      requireBackup(!db.prepare("SELECT 1 FROM snapshots LIMIT 1").get())
      return 0
    }
    return regular(join(versions, "master.key"), 16384, () => {
      const cipher = new AccountCipher(versions, "assistant-attachment")
      const slots = new Map(rows.map(row => [row.member, row.slot]))
      const keys = new Set<number>()
      for (const row of db.prepare("SELECT member,marker FROM keycheck").iterate()) {
        const id = Number(row.member)
        requireBackup(cipher.open(id, String(row.marker)) === slots.get(id))
        keys.add(id)
      }
      let count = 0
      const query = db.prepare(`SELECT s.member,s.version,s.path,s.series,s.size,s.body,r.digest
        FROM snapshots s LEFT JOIN refs r ON r.member=s.member AND r.version=s.version AND r.path=s.path`)
      for (const row of query.iterate()) {
        const id = Number(row.member)
        const path = String(row.path)
        requireBackup(keys.has(id) && safePath(path) && hash.safeParse(row.series).success &&
          hash.safeParse(row.version).success && Number(row.size) <= 8 * MiB)
        const parts = z.array(z.string()).min(1).max(8).parse(JSON.parse(String(row.body)))
        const body = Buffer.concat(parts.map((sealed, i) => {
          const part = cipher.open(id, sealed) as { version: string; i: number; part: string }
          requireBackup(part.version === row.version && part.i === i * MiB)
          return Buffer.from(part.part, "base64")
        }))
        requireBackup(body.length === row.size && digest(body) === row.digest)
        checkBytes(path, body)
        count++
      }
      return count
    })
  })
}
