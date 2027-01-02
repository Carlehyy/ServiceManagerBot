import { lstatSync, readFileSync, rmdirSync, rmSync, unlinkSync, type BigIntStats } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import type { FolderResult } from "./folder-contract.js"
import { denied, digest, directory, readItem, relocate, safePath, scan, unused, type Item } from "./folder-store-fs.js"
import type { FolderIndex } from "./folder-store-index.js"
import { winFiles } from "./folder-store-win.js"
import { TurnError } from "./registry.js"

// One synchronous writer per member. This key cannot be supplied as an API
// request ID. Use the existing ledger so recovery needs no schema migration.
const key = "@recovery"
const path = z.string().refine(safePath)
const id = z.string().regex(/^\d+\/\d+$/)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const plan = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("allocate"), stage: z.uuid(), directory: z.boolean() }),
  z.strictObject({ kind: z.literal("publish"), path, stage: z.uuid(), id, hash, directory: z.boolean(),
    old: z.strictObject({ stage: z.uuid(), id, hash, version: hash }).optional() }),
  z.strictObject({ kind: z.literal("move"), path, dest: path, id, hash }),
  z.strictObject({ kind: z.literal("trash"), path, slot: z.uuid(), id, hash }),
  z.strictObject({ kind: z.literal("restore"), path, dest: path, slot: z.uuid(), id, hash }),
])
type Plan = z.infer<typeof plan>
const envelope = z.strictObject({ pending: plan, request: z.string().regex(/^[\w:.-]{1,128}$/) })
export const objectId = (s: BigIntStats) => s.dev + "/" + s.ino
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })

// Independent of the item's top-level name and rename timestamps. In
// particular, never undo a publication whose contents have since changed.
export function contentHash(item: Item): string {
  if (item.blocked) return denied()
  if (!item.entry.directory) return digest(readItem(item))
  return digest(JSON.stringify(item.children.map(c => [c.entry.path.split("/").at(-1), c.entry.directory, contentHash(c)])))
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new TurnError("上一次文件操作中断，现场已保留。请联系维护者核对。")
}

function checkItem(index: FolderIndex, file: string, path: string, id: string, hash: string) {
  const item = scan(index.slot, file, path)
  check(objectId(item.stat) === id && contentHash(item) === hash)
  return item
}

// A POSIX file move uses link + unlink to avoid replacing an existing name.
// Only a verified pair belonging to this exact move can be collapsed.
function undoLink(from: string, to: string, id: string) {
  const a = stat(from), b = stat(to)
  if (process.platform !== "win32" && a?.isFile() && b?.isFile() && a.nlink === 2n && b.nlink === 2n &&
      objectId(a) === id && objectId(b) === id) unlinkSync(to)
}

function removeFile(file: string, id: string, hash?: string) {
  const before = stat(file)
  check(before && before.isFile() && before.nlink === 1n && objectId(before) === id && before.size <= 8388608n)
  const pin = winFiles()?.pin(file, false, true)
  try {
    check(!pin || pin.inode === before.ino)
    if (hash) check(digest(readFileSync(file)) === hash)
    const after = stat(file)
    check(after && objectId(after) === id && after.ctimeNs === before.ctimeNs && after.nlink === 1n)
    if (pin) pin.removeFile()
    else unlinkSync(file)
  } finally { pin?.release() }
}

function undoPublish(index: FolderIndex, p: Extract<Plan, {kind: "publish"}>, committed: boolean) {
  const target = join(index.originals, p.path)
  const stage = join(index.staging, p.stage)
  const backup = p.old && join(index.staging, p.old.stage)
  if (committed) {
    // The snapshot and receipt committed together. Only the superseded
    // staging file could remain, never roll the user's new version back.
    if (p.old && backup && stat(backup)) {
      checkItem(index, target, p.path, p.id, p.hash)
      const previous = index.snapshot(p.path, p.old.version)
      check(previous && digest(previous) === p.old.hash)
      removeFile(backup, p.old.id, p.old.hash)
    }
    return
  }
  undoLink(stage, target, p.id)
  if (backup && p.old) undoLink(target, backup, p.old.id)
  const current = stat(target)
  if (current && objectId(current) === p.id) {
    const item = checkItem(index, target, p.path, p.id, p.hash)
    check(item.entry.directory === p.directory && unused(stage))
    if (p.old && backup) checkItem(index, backup, p.path, p.old.id, p.old.hash)
    relocate(target, stage, () => {}, item)
  }
  if (p.old && backup) {
    if (stat(backup)) {
      const prior = checkItem(index, backup, p.path, p.old.id, p.old.hash)
      check(unused(target))
      relocate(backup, target, () => {}, prior)
    } else {
      checkItem(index, target, p.path, p.old.id, p.old.hash)
    }
  }
  const staged = stat(stage)
  if (!staged) return
  check(objectId(staged) === p.id)
  // Only the private, exclusively created staging inode may be partial.
  if (p.directory) {
    const tree = scan(index.slot, stage, p.path)
    check(tree.entry.directory && !tree.blocked && objectId(tree.stat) === p.id)
    rmSync(stage, { recursive: true })
  } else removeFile(stage, p.id)
}

function undoMove(index: FolderIndex, p: Exclude<Plan, {kind: "publish" | "allocate"}>) {
  const from = p.kind === "restore" ? join(index.bin, p.slot) : join(index.originals, p.path)
  const to = p.kind === "trash" ? join(index.bin, p.slot) : join(index.originals, p.dest)
  directory(dirname(from), () => directory(dirname(to), () => {
    undoLink(from, to, p.id)
    if (!stat(from)) {
      const moved = checkItem(index, to, p.path, p.id, p.hash)
      relocate(to, from, () => {}, moved)
    }
    const prior = checkItem(index, from, p.path, p.id, p.hash)
    if (p.kind === "restore") {
      const updated = index.db.prepare("UPDATE bin SET stamp=? WHERE member=? AND slot=? AND path=?")
        .run(prior.entry.version, index.member, p.slot, p.path)
      check(updated.changes === 1)
    }
  }))
}

function binding(index: FolderIndex, result: string, requestBinding: string) {
  return digest(JSON.stringify([index.member, index.slot, requestBinding, result]))
}
function clear(index: FolderIndex) {
  check(index.db.prepare("DELETE FROM requests WHERE member=? AND request=?").run(index.member, key).changes === 1)
}

// Run only inside the same owner, root, key and Windows mutex checks as
// ordinary access. Every step can be repeated after a second interruption.
export function recover(index: FolderIndex, error = "上一次操作中断，已回滚，未自动重试。") {
  const { db, member } = index
  const read = db.prepare("SELECT binding,result FROM requests WHERE member=? AND request=?")
  const seen = read.get(member, key)
  if (!seen) return false
  db.exec("BEGIN IMMEDIATE")
  try {
    // A different connection could have finished between the fast-path
    // lookup and acquiring the writer reservation. Never act on stale state.
    const row = read.get(member, key)
    if (!row) {
      db.exec("ROLLBACK")
      return false
    }
    check(row.binding === seen.binding)
    const raw = String(row.result)
    const { request, pending } = envelope.parse(JSON.parse(raw))
    const receipt = read.get(member, request)
    check(receipt && row.binding === binding(index, raw, String(receipt.binding)))
    const committed = receipt.result !== null
    if (committed) {
      const result = JSON.parse(String(receipt.result))
      check(pending.kind === "publish" && pending.old && result?.entry?.path === pending.path &&
        hash.safeParse(result.entry.version).success && !result.error)
    }
    if (pending.kind === "allocate") {
      // Only an empty, exclusively reserved name in the private staging slot
      // can exist before we have committed its physical identity.
      check(!committed)
      const file = join(index.staging, pending.stage)
      const st = stat(file)
      if (st && pending.directory) {
        check(st.isDirectory())
        directory(file, () => {})
        rmdirSync(file)
      } else if (st) removeFile(file, objectId(st), digest(""))
    } else if (pending.kind === "publish")
      directory(dirname(join(index.originals, pending.path)), () => undoPublish(index, pending, committed))
    else if (!committed) undoMove(index, pending)
    if (!committed) index.done(request, { error })
    clear(index)
    db.exec("COMMIT")
    return true
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK")
    throw e
  }
}

export class FolderMutation {
  private cleanup = false
  private reserved?: string
  constructor(private index: FolderIndex, private request: string, private requestBinding: string) {}

  allocate(stage: string, directory: boolean) {
    check(unused(join(this.index.staging, stage)))
    this.prepare({ kind: "allocate", stage, directory })
    this.reserved = stage
  }

  // Commit the bound intent and any prior history before moving an original.
  // All new metadata, including the final receipt, then shares one commit.
  prepare(pending: Plan) {
    const { db, member } = this.index
    if (this.reserved) {
      check(pending.kind === "publish" && pending.stage === this.reserved)
      clear(this.index)
    }
    const raw = JSON.stringify({ pending, request: this.request })
    const expected = binding(this.index, raw, this.requestBinding)
    db.prepare("INSERT INTO requests VALUES(?,?,?,?)").run(member, key, expected, raw)
    db.exec("COMMIT")
    this.cleanup = pending.kind === "publish" && !!pending.old
    db.exec("BEGIN IMMEDIATE")
    check(db.prepare("SELECT binding FROM requests WHERE member=? AND request=?").get(member, key)?.binding === expected)
  }

  run(fn: () => FolderResult) {
    const index = this.index
    const { db } = index
    db.exec("BEGIN IMMEDIATE")
    try {
      index.begin(this.request, this.requestBinding)
      const result = fn()
      index.done(this.request, result)
      if (!this.cleanup) clear(index)
      db.exec("COMMIT")
      if (this.cleanup) recover(index)
      return result
    } catch (error) {
      // SQLITE_FULL may already have rolled the transaction back.
      if (db.isTransaction) db.exec("ROLLBACK")
      const message = error instanceof TurnError ? error.message : "个人目录暂不可用，文件可能被占用。请刷新核对。"
      if (!recover(index, message) && !index.receipt(this.request, this.requestBinding)) {
        db.prepare("INSERT INTO requests VALUES(?,?,?,?)")
          .run(index.member, this.request, this.requestBinding, JSON.stringify({ error: message }))
      }
      throw error
    }
  }
}
