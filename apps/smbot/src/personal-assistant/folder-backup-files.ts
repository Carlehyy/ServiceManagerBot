import { createHash } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, readSync, writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { prepareWorkspaceRoot } from "./folder-pilot.js"
import { directory, fold, identity, MiB, safePath } from "./folder-store-fs.js"
import { winFiles } from "./folder-store-win.js"

// Failures exposed by the CLI never include filesystem paths, SQL or account data.
export class BackupError extends Error {}
export function requireBackup(ok: unknown, message = "目录内容、密钥或索引核验失败。"): asserts ok {
  if (!ok) throw new BackupError(message)
}

export const physical = (path: string) => identity(lstatSync(path, { bigint: true }))
export const absent = (path: string) => !lstatSync(path, { throwIfNoEntry: false })
export const put = (path: string, bytes: Buffer | string) =>
  writeFileSync(path, bytes, { flag: "wx", flush: true, mode: 0o600 })

export function absolute(path: string) {
  const root = parse(path).root
  requireBackup(isAbsolute(path) && path !== root && resolve(path) === path && !/^[\\/]{2}/.test(path) &&
    path.slice(root.length).split(sep).every(safePath), "请提供规范的本地绝对路径。")
  winFiles()?.checkVolume(path)
}

export function separate(a: string, b: string) {
  const outside = (parent: string, child: string) => {
    const rel = relative(fold(parent), fold(child))
    return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)
  }
  requireBackup(outside(a, b) && outside(b, a), "运行目录、备份和恢复目标不能互相嵌套。")
}

export function exact(dir: string, expected: string[]) {
  const names = readdirSync(dir)
  const allowed = new Set(expected)
  requireBackup(names.length === allowed.size && names.every(name => allowed.has(name)),
    "目录结构异常，可能存在暂存文件、链接或未完成的操作。")
}

export function protectedRoot<T>(root: string, fresh: boolean, run: () => T): T {
  absolute(root)
  return directory(dirname(root), () => {
    if (fresh) requireBackup(absent(root), "目标已存在，请指定尚未创建的独立目录。")
    prepareWorkspaceRoot(root, fresh)
    return directory(root, () => {
      if (fresh) exact(root, [])
      if (process.platform !== "win32") requireBackup((lstatSync(root).mode & 0o077) === 0, "请限制目录访问权限。")
      return run()
    })
  })
}

// Open the exact regular file. Windows pins it against replacement and writing.
// Keep both the descriptor and pin while parsing or copying its contents.
export function regular<T>(file: string, limit: number, read: (fd: number) => T) {
  const st = lstatSync(file, { bigint: true })
  requireBackup(st.isFile() && st.nlink === 1n && st.size <= limit)
  const pin = winFiles()?.pin(file, false, false)
  try {
    requireBackup(!pin || pin.inode === st.ino)
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const check = () => {
        for (const curr of [fstatSync(fd, { bigint: true }), lstatSync(file, { bigint: true })])
          requireBackup(identity(curr) === identity(st) && curr.nlink === 1n && curr.ctimeNs === st.ctimeNs &&
            curr.mtimeNs === st.mtimeNs && curr.size === st.size)
      }
      check()
      const value = read(fd)
      check()
      return value
    } finally { closeSync(fd) }
  } finally { pin?.release() }
}

export const readBounded = (path: string, limit: number) => regular(path, limit, fd => readFileSync(fd))

// Always authenticate the SQLite bytes before letting SQLite parse an archive.
export function indexHash(dir: string, copy?: string) {
  return regular(join(dir, "index.sqlite"), Number.MAX_SAFE_INTEGER, fd => {
    const hash = createHash("sha256")
    const block = Buffer.alloc(MiB)
    const out = copy && openSync(join(copy, "index.sqlite"), "wx", 0o600)
    try {
      for (;;) {
        const n = readSync(fd, block)
        if (!n) break
        const bytes = block.subarray(0, n)
        hash.update(bytes)
        if (typeof out === "number") writeFileSync(out, bytes)
      }
      if (typeof out === "number") fsyncSync(out)
      return hash.digest("hex")
    } finally { if (typeof out === "number") closeSync(out) }
  })
}
