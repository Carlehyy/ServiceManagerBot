import { createHash, createHmac } from "node:crypto"
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, type BigIntStats,
} from "node:fs"
import { dirname, extname, join, parse, relative, sep } from "node:path"
import { TurnError } from "./registry.js"
import type { FolderEntry } from "./folder-contract.js"
import { winFiles } from "./folder-store-win.js"

export const MiB = 1024 * 1024
export const denied = () => { throw new TurnError("目录或文件不可用，请刷新后重试。") }
export const changed = () => { throw new TurnError("文件或目录已变化，请刷新后重新选择。") }
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
export const fold = (s: string) => s.normalize("NFC").toLowerCase()
export const identity = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join("/")
const stamp = (s: BigIntStats) => [identity(s), s.ctimeNs, s.mtimeNs, s.size, s.nlink].join("/")
const device = /^(?:con|prn|nul|aux|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i
const badPart = /[<>:"/\\|?*~\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[. ]$/u
export function safePath(path: string) {
  if (!path || path.length > 480) return false
  const parts = path.split("/")
  return parts.length <= 12 && parts.every(s => !!s && s.length <= 120 && !device.test(s) && !badPart.test(s))
}
export const textFile = (path: string) => /^\.(?:txt|md|csv|tsv|json)$/i.test(extname(path))
const supported = (path: string) => textFile(path) || /^\.(?:png|jpe?g|webp|pdf|docx|xlsx|pptx)$/i.test(extname(path))
const limit = (path: string) => textFile(path) ? 65536 : 8 * MiB
export function checkBytes(path: string, bytes: Buffer) {
  if (!supported(path) || bytes.length > limit(path)) throw new TurnError("文件格式不支持或大小超出限制。")
  if (textFile(path)) {
    if (bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes))
      throw new TurnError("仅支持 UTF-8 文本文件。")
  } else if (!bytes.length) denied()
}

function existing(file: string) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false })
}

// Windows ancestors stay pinned against renaming for the entire callback.
export function directory<T>(dir: string, fn: () => T, create = false): T {
  const root = parse(dir).root
  const handles = []
  try {
    let current = root
    for (const part of relative(root, dir).split(sep).filter(Boolean)) {
      current = join(current, part)
      if (create && !existing(current)) mkdirSync(current, { mode: 0o700 })
      const lock = winFiles()?.pin(current, true, false)
      if (lock) handles.push(lock)
      const st = existing(current)
      if (!st?.isDirectory() || st.isSymbolicLink()) return denied()
      if (lock && lock.inode !== st.ino) denied()
    }
    // Each segment is checked above (and pinned on Windows). Resolve the
    // complete chain once, while all handles are still held.
    if (fold(realpathSync.native(current)) !== fold(current)) denied()
    return fn()
  } finally {
    for (const handle of handles.reverse()) handle.release()
  }
}

class DirectoryLimit extends TurnError {}
function names(dir: string, remaining = 4096) {
  const stream = opendirSync(dir)
  try {
    const result: string[] = []
    for (let entry; (entry = stream.readSync());) {
      if (result.length >= remaining) throw new DirectoryLimit("目录条目过多，请先整理。")
      result.push(entry.name)
    }
    return result.sort()
  } finally { stream.closeSync() }
}

export function unused(file: string) {
  const name = fold(parse(file).base)
  return !existing(file) && !names(dirname(file)).some(n => fold(n) === name)
}

export type Item = {
  entry: FolderEntry
  full: string
  stat: BigIntStats
  changeTime?: bigint
  blocked: boolean
  children: Item[]
  bytes: number
}
export function scan(key: string, full: string, path = ""): Item {
  let budget = 4096
  function inspect(file: string, rel: string): Item {
    const stat = lstatSync(file, { bigint: true })
    const directory = stat.isDirectory()
    if (!directory && (!stat.isFile() || stat.nlink !== 1n)) denied()
    const pin = winFiles()?.pin(file, directory, false)
    try {
      if ((pin && pin.inode !== stat.ino) || stat.isSymbolicLink() || fold(realpathSync.native(file)) !== fold(file)) denied()
      const children: Item[] = []
      let blocked = !directory && (!supported(rel) || stat.size > BigInt(limit(rel)))
      let size = directory ? 0 : Number(stat.size)
      let bytes = size
      const hash = createHmac("sha256", key).update(JSON.stringify([rel, stamp(stat), pin?.changed.toString()]))
      if (directory) {
        const list = names(file, budget)
        budget -= list.length
        const counts = new Map<string, number>()
        for (const name of list) counts.set(fold(name), (counts.get(fold(name)) ?? 0) + 1)
        for (const name of list) {
          const path = rel ? rel + "/" + name : name
          size++
          hash.update(JSON.stringify(name))
          if (!safePath(path) || counts.get(fold(name)) !== 1) { blocked = true; continue }
          try {
            const child = inspect(join(file, name), path)
            if (child.entry.directory) size += child.entry.size
            bytes += child.bytes
            blocked ||= child.blocked
            children.push(child)
            hash.update(child.entry.version)
          } catch (error) {
            if (error instanceof DirectoryLimit) throw error
            // Never follow an unsupported or unreadable object. It prevents
            // operations on the entire subtree but does not hide its siblings.
            blocked = true
          }
        }
      }
      if (stamp(stat) !== stamp(lstatSync(file, { bigint: true }))) changed()
      return { entry: { path: rel, size, directory, version: hash.digest("hex"), modified: Number(stat.mtimeMs) },
        full: file, stat, changeTime: pin?.changed, blocked, children, bytes }
    } finally { pin?.release() }
  }
  return inspect(full, path)
}

export function locate(root: Item, path: string): Item | undefined {
  if (path === "") return root
  if (!safePath(path)) return denied()
  let item = root
  for (const segment of path.split("/")) {
    const part = item.entry.path ? item.entry.path + "/" + segment : segment
    const child = item.children.find(c => c.entry.path === part)
    if (!child) return
    item = child
  }
  if (!item.entry.directory && item.blocked) return denied()
  return item
}

export function readItem(item: Item): Buffer {
  if (item.entry.directory || item.blocked) return denied()
  return directory(dirname(item.full), () => {
    const pin = winFiles()?.pin(item.full, false, false)
    try {
      if (pin && (pin.inode !== item.stat.ino || pin.changed !== item.changeTime)) changed()
      const fd = openSync(item.full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const check = () => {
          const st = fstatSync(fd, { bigint: true })
          if (!st.isFile() || st.nlink !== 1n || stamp(item.stat) !== stamp(st) ||
              stamp(lstatSync(item.full, { bigint: true })) !== stamp(st) ||
              fold(realpathSync.native(item.full)) !== fold(item.full)) changed()
        }
        check()
        const bytes = Buffer.alloc(item.entry.size)
        for (let offset = 0; offset < bytes.length;) {
          const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
          if (!n) return changed()
          offset += n
        }
        check()
        checkBytes(item.entry.path, bytes)
        return bytes
      } finally { closeSync(fd) }
    } finally { pin?.release() }
  })
}

// On NTFS, both parents are pinned and the rename applies to the exact source
// handle. The non-Windows branch is for the single-process development fixture.
export function relocate(from: string, to: string, verify: () => void, expected?: Item) {
  directory(dirname(from), () => directory(dirname(to), () => {
    const st = lstatSync(from, { bigint: true })
    if (expected && stamp(st) !== stamp(expected.stat)) changed()
    const handle = winFiles()?.pin(from, st.isDirectory(), true)
    try {
      if (handle && (handle.inode !== st.ino || expected && handle.changed !== expected.changeTime)) changed()
      if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1n))) denied()
      verify()
      if (!unused(to)) throw new TurnError("已有同名文件或目录，请换一个名称。")
      if (handle) handle.rename(to)
      else if (st.isDirectory()) renameSync(from, to)
      else {
        linkSync(from, to) // fails if the destination was created concurrently
        if (identity(lstatSync(from, { bigint: true })) !== identity(st)) changed()
        unlinkSync(from)
      }
    } finally { handle?.release() }
  }))
}

export function allowExtension(from: string, to: string) {
  if (fold(extname(from)) !== fold(extname(to))) throw new TurnError("请保留原文件的扩展名。")
}
