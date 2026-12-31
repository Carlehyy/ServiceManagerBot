import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, type BigIntStats } from "node:fs"
import { isAbsolute, join, parse, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import type { Pilot } from "./folder-pilot.js"
import { denied, directory, fold, identity } from "./folder-store-fs.js"
import { folderFingerprint } from "./folder-store-index.js"
import { winFiles } from "./folder-store-win.js"

const areas = ["originals", "staging", "trash"]
const layout = ["index.sqlite", ...areas, "versions"]
const slotId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function exactEntries(dir: string, expected: string[]) {
  const names = readdirSync(dir)
  if (names.length !== expected.length || names.some(name => !expected.includes(name))) denied()
}

function stamp(st: BigIntStats) {
  if (!st.isFile() || st.nlink !== 1n || st.size < 100n) denied()
  return [identity(st), st.size, st.mtimeNs, st.ctimeNs].join("/")
}

function readBindings(file: string) {
  // A read-only SQLite connection can still create WAL/SHM files. Use an
  // immutable URI only after excluding journals and WAL format. An unstable
  // index is a failed check, never a reason to attempt recovery here.
  const pin = winFiles()?.pin(file, false, false, true)
  try {
    const st = lstatSync(file, { bigint: true })
    if (pin && pin.inode !== st.ino) denied()
    const before = stamp(st)
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const header = Buffer.alloc(20)
      if (stamp(fstatSync(fd, { bigint: true })) !== before ||
          readSync(fd, header, 0, header.length, 0) !== header.length ||
          header.toString("latin1", 0, 16) !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) denied()
    } finally { closeSync(fd) }
    const uri = pathToFileURL(file).href + "?mode=ro&immutable=1"
    const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false })
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY")
      const table = db.prepare("PRAGMA table_list('members')").get()
      if (db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
          table?.type !== "table" || table.strict !== 1 || table.ncol !== 4) denied()
      return { before, rows: db.prepare("SELECT member,owner,slot,roots FROM members LIMIT 3").all() }
    } finally { db.close() }
  } finally { pin?.release() }
}

/** Check existing pilot bindings without constructing a store or looking inside a member's folders. */
export function checkPilotBindings(pilot: Pilot): 0 | 1 | 2 {
  try {
    const { root, mode, members } = pilot
    if ((mode !== "isolated" && mode !== "shared") || !isAbsolute(root) ||
        resolve(root) !== root || parse(root).root === root || /^[\\/]{2}/.test(root)) denied()
    winFiles()?.checkVolume(root)
    return directory(root, () => {
      if (identity(lstatSync(root, { bigint: true })) !== pilot.volumeEntry) denied()
      // Ignore unrelated files outside the configured data mode.
      const dir = join(root, mode)
      const matches = readdirSync(root).filter(name => fold(name).replace(/[. ]+$/, "") === mode)
      if (!matches.length && !lstatSync(dir, { throwIfNoEntry: false })) return 0
      if (matches.length !== 1 || matches[0] !== mode) denied()
      return directory(dir, () => {
        if (!readdirSync(dir).length) return 0
        exactEntries(dir, layout)
        const index = join(dir, "index.sqlite")
        const { before, rows } = readBindings(index)
        if (rows.length !== 1 && rows.length !== 2) return denied()
        const slots: string[] = []
        const seen = new Set<number>()
        for (const row of rows) {
          const account = members.find(m => m.id === row.member && m.owner === row.owner)
          const slot = row.slot
          if (!account || seen.has(account.id) || typeof slot !== "string" || !slotId.test(slot) ||
              slots.includes(slot) || row.roots !== folderFingerprint(dir, slot)) return denied()
          seen.add(account.id)
          slots.push(slot)
        }
        for (const name of areas) {
          const area = join(dir, name)
          directory(area, () => exactEntries(area, slots))
        }
        exactEntries(dir, layout)
        if (stamp(lstatSync(index, { bigint: true })) !== before) denied()
        return rows.length
      })
    })
  } catch {
    throw new Error("试用目录绑定核验未通过，请检查账号归属、目录和索引，避开写入时段重试。")
  }
}
