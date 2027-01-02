import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { basename, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { exact, physical, put, readBounded, requireBackup } from "./folder-backup-files.js"
import { hash, type Member } from "./folder-backup-index.js"
import { digest, directory, identity, readItem, safePath, scan, type Item } from "./folder-store-fs.js"
import { folderFingerprint } from "./folder-store-index.js"

const bin = z.object({ slot: z.uuidv4(), version: hash, stamp: hash, path: z.string().refine(safePath) })
const mkdir = (path: string) => mkdirSync(path, { mode: 0o700 })

// The path hash distinguishes a live file from an unrelated recycled file
// of the same name, even when users share names and identical file contents.
export const objectRef = z.tuple([z.int().positive(), hash, z.string().min(1)])
type ObjectRef = z.infer<typeof objectRef>
type Stamp = { member: number; version: string; stamp: string }
export type Tree = { contents: string; objects: ObjectRef[]; stamps: Stamp[]; originals: number }

export function inspectTree(db: DatabaseSync, dir: string, rows: Member[], bound: boolean, copy?: string): Tree {
  const hash = createHash("sha256")
  const objects: ObjectRef[] = []
  const stamps: Stamp[] = []
  let originals = 0
  const previous = db.prepare(`SELECT r.digest FROM snapshots s JOIN refs r ON r.member=s.member AND r.version=s.version
    WHERE s.member=? AND s.object=? ORDER BY s.rowid DESC LIMIT 1`)
  const areas = ["originals", "trash", "staging"]
  const slots = rows.map(row => row.slot)
  for (const area of areas) {
    const sub = join(dir, area)
    directory(sub, () => exact(sub, slots))
    if (copy) {
      mkdir(join(copy, area))
      for (const slot of slots) mkdir(join(copy, area, slot))
    }
  }
  if (copy) mkdir(join(copy, "versions"))
  const versions = join(dir, "versions")
  directory(versions, () => {
    const needed = db.prepare("SELECT 1 FROM keycheck LIMIT 1").get()
    exact(versions, needed ? ["master.key"] : [])
    if (needed) {
      const key = readBounded(join(versions, "master.key"), 16384)
      hash.update(digest(key))
      if (copy) put(join(copy, "versions", "master.key"), key)
    }
  })

  function visit(member: number, item: Item, name: string) {
    requireBackup(!item.blocked)
    hash.update(JSON.stringify([name, item.entry.directory, item.entry.size]))
    if (item.entry.directory) {
      if (copy && item.entry.path) mkdir(join(copy, name))
      for (const child of item.children) visit(member, child, name + "/" + basename(child.full))
    } else {
      const bytes = readItem(item)
      const content = digest(bytes)
      const id = identity(item.stat)
      const known = bound && previous.get(member, id)
      if (known) requireBackup(known.digest === content, "原件与其历史内容不匹配。")
      objects.push([member, digest(name), id])
      hash.update(content)
      if (copy) put(join(copy, name), bytes)
    }
  }

  for (const { member, slot, roots } of rows) {
    if (bound) requireBackup(folderFingerprint(dir, slot) === roots)
    const stage = join(dir, "staging", slot)
    directory(stage, () => exact(stage, []))
    const originalsDir = join(dir, "originals", slot)
    directory(originalsDir, () => {
      const tree = scan(slot, originalsDir)
      originals += tree.entry.size
      visit(member, tree, "originals/" + slot)
    })
    const trash = join(dir, "trash", slot)
    directory(trash, () => {
      const entries = db.prepare("SELECT * FROM bin WHERE member=? ORDER BY slot").all(member)
      exact(trash, entries.map(row => String(row.slot)))
      for (const row of entries) {
        const record = bin.parse(row)
        const stored = scan(slot, join(trash, record.slot), record.path)
        const stamp = stored.entry.version
        requireBackup(record.version === digest(record.slot) && (!bound || record.stamp === stamp) &&
          +stored.entry.directory === row.directory && stored.entry.size === row.size && stored.bytes === row.bytes)
        stamps.push({ member, version: record.version, stamp })
        visit(member, stored, "trash/" + slot + "/" + record.slot)
      }
    })
  }
  // A file moved between slots outside the service retains its physical
  // identity. Never accept it as an untracked file of the other member.
  if (bound) {
    const owners = new Map(objects.map(([member, , id]) => [id, member]))
    requireBackup(owners.size === objects.length)
    for (const row of db.prepare("SELECT member,object FROM snapshots").iterate()) {
      const owner = owners.get(String(row.object))
      requireBackup(owner === undefined || owner === row.member, "个人目录原件归属不匹配。")
    }
  }
  return { contents: hash.digest("hex"), objects, stamps, originals }
}

// Only the authenticated, private copy is rewritten. Match by logical path
// within each member. Dead physical identities can never match a future file.
export function rebind(db: DatabaseSync, dir: string, rows: Member[], tree: Tree, original: ObjectRef[]) {
  requireBackup(tree.objects.length === original.length)
  db.exec("CREATE TEMP TABLE moved(member INTEGER,old TEXT,new TEXT,PRIMARY KEY(member,old)) STRICT")
  const add = db.prepare("INSERT INTO moved VALUES(?,?,?)")
  for (const [i, [member, path, id]] of tree.objects.entries()) {
    const [priorMember, priorPath, priorId] = original[i]!
    requireBackup(member === priorMember && path === priorPath)
    add.run(member, priorId, id)
  }
  db.exec(`UPDATE snapshots SET object=COALESCE(
    (SELECT new FROM moved WHERE moved.member=snapshots.member AND old=snapshots.object),
    'archived/' || rowid)`)
  for (const { member, version, stamp } of tree.stamps)
    db.prepare("UPDATE bin SET stamp=? WHERE member=? AND version=?").run(stamp, member, version)
  for (const { member, slot } of rows)
    db.prepare("UPDATE members SET roots=? WHERE member=?").run(folderFingerprint(dir, slot), member)
  db.prepare("UPDATE folder_identity SET file=? WHERE singleton=1").run(physical(join(dir, "index.sqlite")))
}
