import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, type BigIntStats } from "node:fs"
import { isAbsolute, join, parse, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { readMemberIdentities } from "../admin/auth.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import type { WorkspaceScope } from "./folder-pilot.js"
import { denied, digest, directory, fold, identity } from "./folder-store-fs.js"
import { boundIndex, folderFingerprint } from "./folder-store-index.js"
import { winFiles } from "./folder-store-win.js"

const areas = ["originals", "staging", "trash"]
const layout = new Set(["index.sqlite", ...areas, "versions"])
const slotId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function exactEntries(dir: string, expected: ReadonlySet<string>) {
  const names = readdirSync(dir)
  if (names.length !== expected.size || names.some(name => !expected.has(name))) denied()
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
      boundIndex(db, identity(st))
      return { before, rows: db.prepare("SELECT member,owner,slot,roots FROM members ORDER BY member").all() }
    } finally { db.close() }
  } finally { pin?.release() }
}

type Account = { id: number; owner: string }
export type WorkspaceBinding = Account & { slot: string; roots: string }
type Selection = { count: number; fingerprint: string; pair: WorkspaceBinding[] }

// Inspect every physical slot, including disabled members. Only current
// identities matching both member ID and owner are eligible for a live check.
// No store is constructed and no names or content inside a slot are read.
export function checkPilotBindings(scope: WorkspaceScope, accounts: Account[]): Selection {
  try {
    const { root, mode } = scope
    if ((mode !== "isolated" && mode !== "shared") || !isAbsolute(root) ||
        resolve(root) !== root || parse(root).root === root || /^[\\/]{2}/.test(root)) denied()
    const empty = { count: 0, fingerprint: "", pair: [] }
    winFiles()?.checkVolume(root)
    return directory(root, () => {
      if (identity(lstatSync(root, { bigint: true })) !== scope.volumeEntry) denied()
      // Ignore unrelated files outside the configured data mode.
      const dir = join(root, mode)
      const matches = readdirSync(root).filter(name => fold(name).replace(/[. ]+$/, "") === mode)
      if (!matches.length && !lstatSync(dir, { throwIfNoEntry: false })) return empty
      if (matches.length !== 1 || matches[0] !== mode) denied()
      return directory(dir, () => {
        if (!readdirSync(dir).length) return empty
        exactEntries(dir, layout)
        const index = join(dir, "index.sqlite")
        const { before, rows } = readBindings(index)
        if (!rows.length) return denied()
        const slots = new Set<string>()
        const owners = new Set<string>()
        const current = new Map(accounts.map(a => [a.id, a]))
        const byOwner = new Map(accounts.map(a => [digest(a.owner), a.id]))
        const pair: WorkspaceBinding[] = []
        const active: number[] = []
        let last = 0
        for (const { member, owner, slot, roots } of rows) {
          if (typeof member !== "number" || !Number.isSafeInteger(member) || member <= last ||
              typeof owner !== "string" || !/^[a-f0-9]{64}$/.test(owner) || owners.has(owner) ||
              typeof slot !== "string" || !slotId.test(slot) || slots.has(slot) ||
              typeof roots !== "string" || roots !== folderFingerprint(dir, slot)) return denied()
          last = member
          slots.add(slot)
          owners.add(owner)
          const account = current.get(member)
          if (account || byOwner.has(owner)) {
            if (!account || byOwner.get(owner) !== member) return denied()
            active.push(member)
            if (pair.length < 2) pair.push({ id: member, owner: account.owner, slot, roots })
          }
        }
        for (const name of areas) {
          const area = join(dir, name)
          directory(area, () => exactEntries(area, slots))
        }
        exactEntries(dir, layout)
        const st = lstatSync(index, { bigint: true })
        if (stamp(st) !== before) denied()
        // Activity elsewhere can update the index without changing membership.
        const fingerprint = digest(JSON.stringify([identity(st), rows, active]))
        return { count: active.length, fingerprint, pair }
      })
    })
  } catch {
    throw new Error("个人目录绑定核验未通过，请检查账号归属、目录和索引，避开写入时段重试。")
  }
}

export function readWorkspaceBindings(baseDir: string, scope: WorkspaceScope) {
  return checkPilotBindings(scope, readMemberIdentities(join(baseDir, CONFIG_DIR_NAME)))
}
