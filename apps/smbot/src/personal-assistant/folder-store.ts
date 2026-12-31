import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, parse, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { FolderChange, FolderEntry, FolderResult } from "./folder-contract.js"
import {
  allowExtension, changed, checkBytes, denied, digest, directory, fold, locate, MiB,
  readItem, relocate, safePath, scan, textFile, unused, type Item,
} from "./folder-store-fs.js"
import { FolderIndex } from "./folder-store-index.js"
import { winFiles } from "./folder-store-win.js"
import { TurnError } from "./registry.js"

const parent = (path: string) => path.split("/").slice(0, -1).join("/")
function alternate(path: string, label: string) {
  const { name, ext } = parse(path)
  const file = name.slice(0, 90) + "-" + label + "-" + randomUUID().slice(0, 8) + ext
  return [parent(path), file].filter(Boolean).join("/")
}
function problem(e: unknown) {
  return e instanceof TurnError ? e : new TurnError("个人目录暂不可用，文件可能被占用。请刷新核对。")
}
function capacity(tree: Item, count: number, bytes: number) {
  if (tree.entry.size + count > 256 || tree.bytes + bytes > 64 * MiB)
    throw new TurnError("个人目录已满，最多 256 项、共 64 MiB，请先整理。")
}
function stamp(item: Item) {
  if (item.blocked) throw new TurnError("目录中有不可处理的文件或链接，未执行。")
  return item.entry.version
}

// An I/O error or a busy workspace must never count as a rejected foreign version.
export class FolderVersionRefused extends TurnError {
  constructor(readonly operation: "read" | "edit" | "trash") {
    super(operation === "edit" ? "目录或文件不可用，请刷新后重试。" : "文件或目录已变化，请刷新后重新选择。")
  }
}

interface PilotRun {
  db: DatabaseSync
  stage: (file: string, target: string, write: () => void) => void
}

export class FolderStore {
  private readonly index: FolderIndex
  constructor(root: string, member: number, owner: string, private readonly probe?: PilotRun) {
    try {
      if (!Number.isSafeInteger(member) || member <= 0 || !owner?.trim() || !isAbsolute(root) ||
          resolve(root) === parse(root).root) denied()
      winFiles()?.checkVolume(root)
      // macOS temp directories commonly begin with the system alias /var.
      const base = process.platform === "darwin" && /^\/(var|tmp)\//.test(root)
        ? join(realpathSync("/" + root.split("/")[1]), ...root.split("/").slice(2)) : resolve(root)
      this.index = directory(base, () => new FolderIndex(base, member, digest(owner), probe?.db), !probe)
    } catch (error) { throw problem(error) }
  }
  close() { if (!this.probe) this.index.db.close() }

  private guarded<T>(fn: () => T): T {
    try {
      return directory(this.index.originals, () => directory(this.index.staging, () =>
        directory(this.index.bin, () => this.index.guarded(fn))))
    } catch (error) { throw problem(error) }
  }
  private tree() { return scan(this.index.slot, this.index.originals) }
  private item(path: string) { return locate(this.tree(), path) ?? changed() }

  list(path: string) { return this.entries(path) }
  search(path: string, query: string) { return this.entries(path, fold(query)) }

  private entries(path: string, query?: string) {
    return this.guarded(() => {
      const dir = this.item(path)
      if (!dir.entry.directory) return denied()
      const found: FolderEntry[] = []
      const visit = (root: Item) => {
        for (const item of root.children) {
          if (!item.entry.directory && item.blocked) continue
          if (query === undefined || fold(parse(item.full).base).includes(query)) {
            if (!item.entry.directory) this.index.remember(item)
            found.push(item.entry)
          }
          if (query !== undefined && item.entry.directory) visit(item)
        }
      }
      this.index.db.exec("BEGIN")
      try { visit(dir); this.index.db.exec("COMMIT") }
      catch (error) { this.index.db.exec("ROLLBACK"); throw error }
      return found.sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path))
    })
  }
  stat(path: string, verifyContent = true) {
    return this.guarded(() => {
      const item = this.item(path)
      if (!item.entry.directory) this.index.remember(item, verifyContent ? readItem(item) : undefined)
      return item.entry
    })
  }
  read(path: string, version: string) {
    return this.guarded(() => {
      if (!safePath(path)) return denied()
      const item = locate(this.tree(), path)
      if (item?.entry.version === version) {
        const bytes = readItem(item)
        this.index.remember(item, bytes)
        return bytes
      }
      const previous = this.index.snapshot(path, version, item)
      if (!previous) throw new FolderVersionRefused("read")
      return previous
    })
  }
  versions(path: string) {
    return this.guarded(() => {
      const item = this.item(path)
      if (item.entry.directory) return denied()
      return this.index.history(item)
    })
  }
  trash(): FolderEntry[] {
    return this.guarded(() => this.index.db.prepare("SELECT * FROM bin WHERE member=? ORDER BY rowid DESC")
      .all(this.index.member).map(row => ({
        path: String(row.path), version: String(row.version), size: Number(row.size),
        directory: !!row.directory, modified: Number(row.modified),
      })))
  }

  reserveTurn(requestId: string, binding: string) {
    this.guarded(() => {
      const key = "turn:" + requestId
      // There is no executor for a replay. Results live under requestId:index.
      this.index.receipt(key, binding)
      this.index.begin(key, binding)
    })
  }

  receipt(requestId: string) { return this.guarded(() => this.index.receipt(requestId)) }
  apply(change: FolderChange, requestId: string, source?: string): FolderResult {
    return this.guarded(() => {
      const binding = digest(JSON.stringify([source, change.op, change.path, "version" in change && change.version,
        "destination" in change && change.destination, "data" in change && digest(change.data)]))
      const previous = this.index.receipt(requestId, binding)
      if (previous) return previous
      this.index.begin(requestId, binding)
      try {
        const result = this.perform(change)
        this.index.done(requestId, result)
        return result
      } catch (e) {
        const error = problem(e)
        this.index.done(requestId, { error: error.message })
        throw error
      }
    })
  }

  private destination(tree: Item, path: string) {
    if (!safePath(path)) return denied()
    const dir = locate(tree, parent(path))
    if (!dir?.entry.directory) throw new TurnError("目标目录已变化，请重新选择。")
    const file = join(this.index.originals, path)
    if (!directory(dir.full, () => unused(file))) throw new TurnError("已有同名文件或目录，请换一个名称。")
    return file
  }

  private perform(change: FolderChange): FolderResult {
    const { path, op } = change
    if (!safePath(path)) throw new TurnError("请检查个人目录中的名称和路径。")
    const tree = this.tree()
    if (op === "restore") return this.restore(tree, path, change.version)
    if (op === "mkdir") {
      const dir = this.destination(tree, path)
      capacity(tree, 1, 0)
      directory(dirname(dir), () => mkdirSync(dir, { mode: 0o700 }))
      return { entry: this.item(path).entry }
    }
    if (op === "create") return this.publish(tree, path, change.data)
    const source = locate(tree, path)
    if (op === "edit") {
      if (!textFile(path) || source?.entry.directory) return denied()
      if (!this.index.known(path, change.version)) throw new FolderVersionRefused("edit")
      if (!source || source.entry.version !== change.version) {
        if (!source) this.destination(tree, path)
        return this.conflict(tree, path, change.data)
      }
      return this.publish(tree, path, change.data, source)
    }
    if (!source || stamp(source) !== change.version) {
      if (op === "trash" && source) throw new FolderVersionRefused(op)
      return changed()
    }
    if (op === "trash") return this.hide(source)
    if (op !== "copy" && op !== "move") return denied()
    const dest = change.destination
    if (fold(dest).startsWith(fold(path) + "/")) return denied()
    const full = this.destination(tree, dest)
    if (!source.entry.directory) allowExtension(path, dest)
    if (op === "copy") {
      if (!source.entry.directory) return this.publish(tree, dest, readItem(source))
      capacity(tree, 1 + source.entry.size, source.bytes)
      this.stageCapacity(1 + source.entry.size, source.bytes)
      const tmp = join(this.index.staging, randomUUID())
      try {
        this.copyTree(source, tmp, dest)
        relocate(tmp, full, () => { if (stamp(this.item(path)) !== change.version) changed() })
      } finally { rmSync(tmp, { recursive: true, force: true }) }
    } else {
      return { entry: this.transfer(source, full, dest) }
    }
    return { entry: this.item(dest).entry }
  }

  private validateTree(source: Item, dest: string) {
    if (!safePath(dest)) return denied()
    for (const child of source.children) this.validateTree(child, dest + "/" + parse(child.full).base)
  }
  private transfer(source: Item, full: string, dest: string, binVersion?: string) {
    this.validateTree(source, dest)
    const data = source.entry.directory ? undefined : readItem(source)
    if (data) {
      this.index.remember(source, data)
      this.index.reserve(source.entry.size)
    }
    this.move(source, full)
    const next = this.item(dest)
    if (next.stat.dev !== source.stat.dev || next.stat.ino !== source.stat.ino) return changed()
    if (data) {
      if (!readItem(next).equals(data)) return changed()
      try { this.index.capture(next, data, this.index.series(source)) }
      catch (error) {
        this.move(next, source.full)
        if (binVersion) {
          const previous = scan(this.index.slot, source.full, source.entry.path)
          this.index.db.prepare("UPDATE bin SET stamp=? WHERE member=? AND version=?")
            .run(stamp(previous), this.index.member, binVersion)
        }
        throw error
      }
    }
    return next.entry
  }
  private stageCapacity(entries: number, bytes: number) {
    const stage = scan(this.index.slot, this.index.staging)
    if (stage.bytes + bytes > 64 * MiB || stage.entry.size + entries > 256)
      throw new TurnError("个人暂存区已满，请联系维护者核对未完成的操作。")
  }
  private copyTree(source: Item, to: string, dest: string) {
    if (!safePath(dest)) return denied()
    if (source.entry.directory) {
      mkdirSync(to, { mode: 0o700 })
      for (const child of source.children) {
        const name = parse(child.full).base
        this.copyTree(child, join(to, name), dest + "/" + name)
      }
    } else writeFileSync(to, readItem(source), { flag: "wx", mode: 0o600, flush: true })
  }

  private move(item: Item, dest: string) {
    relocate(item.full, dest, () => {
      // The source itself is already checked via its exclusive rename handle.
      // Reopening it while we hold DELETE can cause a sharing violation.
      for (const child of item.children)
        if (stamp(scan(this.index.slot, child.full, child.entry.path)) !== child.entry.version) changed()
    }, item)
  }
  private conflict(tree: Item, path: string, data: Buffer): FolderResult {
    return { ...this.publish(tree, alternate(path, "冲突副本"), data), conflict: true }
  }

  private publish(tree: Item, path: string, data: Buffer, original?: Item): FolderResult {
    checkBytes(path, data)
    const target = original?.full ?? this.destination(tree, path)
    capacity(tree, original ? 0 : 1, data.length - (original?.entry.size ?? 0))
    const prior = original && readItem(original)
    if (original && prior) this.index.capture(original, prior)
    this.index.reserve(data.length)
    this.stageCapacity(original ? 2 : 1, data.length + (prior?.length ?? 0))
    const file = join(this.index.staging, randomUUID())
    const backup = join(this.index.staging, randomUUID())
    return directory(dirname(target), () => {
      let claimed = false, installed = false
      try {
        const write = () => writeFileSync(file, data, { flag: "wx", flush: true, mode: 0o600 })
        if (this.probe) this.probe.stage(file, target, write)
        else write()
        const staged = lstatSync(file, { bigint: true })
        if (original) {
          // Never overwrite a path. Claim the checked original, then publish
          // without replacement. A racing editor keeps its own version.
          try { this.move(original, backup); claimed = true }
          catch { return this.conflict(this.tree(), path, data) }
        }
        try {
          if (prior && !readItem(scan(this.index.slot, backup, path)).equals(prior)) changed()
          relocate(file, target, () => {})
          installed = true
        } catch (error) {
          if (!original) throw error
          if (unused(target)) relocate(backup, target, () => {})
          claimed = false
          return this.conflict(this.tree(), path, data)
        }
        const item = this.item(path)
        // NTFS can inherit the previous name's creation time on a rename.
        if (item.stat.dev !== staged.dev || item.stat.ino !== staged.ino || !readItem(item).equals(data)) return changed()
        try {
          this.index.capture(item, data, original ? this.index.series(original) : undefined)
        } catch (error) {
          // Only roll back our exact publication, never an external edit.
          this.move(item, file)
          installed = false
          throw error
        }
        if (claimed) rmSync(backup)
        claimed = false
        return { entry: item.entry }
      } finally {
        if (claimed && !installed && unused(target)) relocate(backup, target, () => {})
        if (!this.probe) rmSync(file, { force: true })
      }
    })
  }

  private hide(item: Item): FolderResult {
    const { db, member } = this.index
    const usage = db.prepare("SELECT sum(bytes) AS bytes,sum(1+directory*size) AS n FROM bin WHERE member=?").get(member)!
    const count = 1 + (item.entry.directory ? item.entry.size : 0)
    if (Number(usage.bytes) + item.bytes > 128 * MiB || Number(usage.n) + count > 512)
      throw new TurnError("个人回收站已满，请联系维护者。")
    const slot = randomUUID()
    const dest = join(this.index.bin, slot)
    const entry = { ...item.entry, version: digest(slot), modified: Date.now() }
    db.prepare("INSERT INTO bin VALUES(?,?,?,?,NULL,?,?,?,?)")
      .run(member, entry.version, entry.path, slot, +entry.directory, entry.size, item.bytes, entry.modified)
    try {
      this.move(item, dest)
    } catch (error) {
      db.prepare("DELETE FROM bin WHERE member=? AND version=?").run(member, entry.version)
      throw error
    }
    const stored = scan(this.index.slot, dest, entry.path)
    db.prepare("UPDATE bin SET stamp=? WHERE member=? AND version=?").run(stamp(stored), member, entry.version)
    return { entry }
  }

  private restore(tree: Item, path: string, version: string): FolderResult {
    const { db, member } = this.index
    const row = db.prepare("SELECT * FROM bin WHERE member=? AND version=? AND path=?").get(member, version, path)
    if (!row || !/^[a-f0-9-]{36}$/.test(String(row.slot))) return denied()
    const stored = scan(this.index.slot, join(this.index.bin, String(row.slot)), path)
    if (stamp(stored) !== row.stamp) return changed()
    capacity(tree, 1 + (stored.entry.directory ? stored.entry.size : 0), stored.bytes)
    const dir = locate(tree, parent(path))
    if (!dir?.entry.directory) return changed()
    const conflict = !directory(dir.full, () => unused(join(this.index.originals, path)))
    const target = conflict ? alternate(path, "恢复副本") : path
    const full = this.destination(tree, target)
    const entry = this.transfer(stored, full, target, version)
    db.prepare("DELETE FROM bin WHERE member=? AND version=?").run(member, version)
    return { entry, ...conflict && { conflict } }
  }
}
