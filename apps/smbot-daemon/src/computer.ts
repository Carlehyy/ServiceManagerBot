import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, realpath, open, unlink, link, readdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  chunkSize,
  computerRequest,
  fileLimit,
  location,
  type ComputerRequest,
  type ComputerResult,
} from "../../smbot/src/agent/acp/computer.js"
import { daemonHome } from "./paths.js"
import { killProcessTree } from "./streams.js"

const win = process.platform === "win32"
const ok = { state: "succeeded" } as const
const unknown = { state: "unknown" } as const
const denied = { state: "denied" } as const
type Job = { result: ComputerResult; stop: (reason: "timeout" | "cancelled") => void }
type Upload = {
  file: string
  tmp: string
  size: number
  offset: number
  digest: string
  inode: number
  device: number
  timer: NodeJS.Timeout
}
function absolute(value: string) {
  if (value.split(/[\\/]/).includes("..")) throw Error()
  if (value === "~" || value.startsWith("~/") || (win && value.startsWith("~\\")))
    value = path.join(os.homedir(), value.slice(2))
  if (
    !path.isAbsolute(value) ||
    (win &&
      (!/^[A-Za-z]:[\\/]/.test(value) ||
        /[:*?"<>|~]|[. ]([\\/]|$)|(?:^|[\\/])(?:con|nul|aux|prn|com\d|lpt\d)(?:\.|[\\/]|$)/i.test(value.slice(2))))
  )
    throw Error()
  return path.resolve(value)
}
const key = (s: string) => s.normalize("NFC").toLowerCase()
function permitted(file: string, exclude: string[]) {
  if (path.basename(file).startsWith(".smbot-part-")) return false
  return ![daemonHome(), ...exclude].some((item) => {
    const delta = path.relative(key(absolute(item)), key(file))
    return delta === "" || (!path.isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + path.sep))
  })
}
async function checked(file: string, exclude: string[]) {
  if (!permitted(file, exclude)) throw Error()
  let current = path.parse(file).root
  for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw Error()
  }
  if (key(await realpath(file)) !== key(file)) throw Error()
  return lstat(file)
}
function identity(s: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join("/")
}

export class ComputerOperations {
  private jobs = new Map<string, Job>()
  private uploads = new Map<string, Upload>()
  private closed = false
  close() {
    this.closed = true
    for (const job of this.jobs.values()) job.stop("cancelled")
    for (const id of this.uploads.keys()) void this.discard(id)
  }
  private async discard(id: string) {
    const item = this.uploads.get(id)
    if (!item) return
    this.uploads.delete(id)
    clearTimeout(item.timer)
    await unlink(item.tmp).catch(() => {})
  }
  private start(p: Extract<ComputerRequest, { op: "start" }>): ComputerResult {
    const prior = this.jobs.get(p.id)
    if (prior) return prior.result
    if (this.jobs.size >= 256 || [...this.jobs.values()].filter((j) => j.result.state === "running").length >= 3)
      return { state: "busy" }
    const cwd = absolute(p.cwd)
    const program = win
      ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "/bin/sh"
    const args = win
      ? ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + p.command]
      : ["-c", p.command]
    const env: NodeJS.ProcessEnv = {}
    for (const name of [
      "PATH",
      "Path",
      "USER",
      "USERNAME",
      "USERPROFILE",
      "HOME",
      "SystemRoot",
      "ComSpec",
      "TEMP",
      "TMP",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "LOCALAPPDATA",
      "APPDATA",
      "PATHEXT",
      "ProgramFiles",
      "SystemDrive",
    ])
      if (process.env[name]) env[name] = process.env[name]
    const child = spawn(program, args, {
      cwd,
      env,
      windowsHide: true,
      detached: !win,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let reason: "cancelled" | "timeout" | undefined
    const result: ComputerResult = { state: "running", output: "" }
    let treeSignalled = false
    let closed = false
    function checkStopped() {
      if (!closed || !treeSignalled || result.state !== "running" || !reason) return
      if (!win && child.pid) {
        try {
          process.kill(-child.pid, 0)
          setTimeout(checkStopped, 100).unref()
          return
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") return
        }
      }
      result.state = reason
    }
    const job: Job = {
      result,
      stop: (r) => {
        if (reason || result.state !== "running" || !child.pid) return
        reason = r
        killProcessTree(child.pid, child, process.platform, () => {
          treeSignalled = true
          checkStopped()
        })
        setTimeout(() => {
          if (result.state === "running") result.state = "unknown"
        }, 5000).unref()
      },
    }
    this.jobs.set(p.id, job)
    const timer = setTimeout(() => job.stop("timeout"), 120000).unref()
    const append = (s: string) => {
      const text = (result.output ?? "") + s
      if (text.length > 32768) result.truncated = true
      result.output = text.slice(0, 32768)
    }
    child.stdout.setEncoding("utf8").on("data", append)
    child.stderr.setEncoding("utf8").on("data", append)
    child.on("error", () => {
      result.state = reason ? "unknown" : "failed"
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      result.code = code
      closed = true
      if (reason) checkStopped()
      else if (result.state === "running") result.state = code === 0 ? "succeeded" : "failed"
      setTimeout(() => this.jobs.delete(p.id), 15 * 60_000).unref()
    })
    return { ...result }
  }
  async run(input: unknown): Promise<ComputerResult> {
    const parsed = computerRequest.safeParse(input)
    if (!parsed.success || this.closed) return denied
    const p = parsed.data
    try {
      if (p.op === "start") return this.start(p)
      if (p.op === "status" || p.op === "cancel") {
        const job = this.jobs.get(p.id)
        if (p.op === "cancel") job?.stop("cancelled")
        return job ? { ...job.result } : unknown
      }
      if (p.op === "system")
        return {
          ...ok,
          output:
            os.type() +
            " " +
            os.release() +
            " · " +
            os.arch() +
            " · " +
            os.cpus().length +
            " 核 · " +
            Math.round(os.totalmem() / 1024 ** 3) +
            " GiB",
        }
      if (p.op === "abort") {
        await this.discard(p.id)
        return { state: "cancelled" }
      }
      const file = absolute(p.path)
      if (p.op === "put") {
        if (!permitted(file, p.exclude)) return denied
        const dir = path.dirname(file)
        if (!(await checked(dir, p.exclude)).isDirectory()) return denied
        const data = Buffer.from(p.data, "base64")
        if (data.length > chunkSize || p.offset + data.length > p.size || (!data.length && p.size)) throw Error()
        let u = this.uploads.get(p.id)
        if (!u) {
          if (p.offset || this.uploads.size >= 16 || this.closed) return denied
          if (
            await lstat(file).catch((e) => {
              if (e.code !== "ENOENT") throw e
            })
          )
            return { state: "conflict" }
          const tmp = path.join(dir, ".smbot-part-" + randomUUID())
          const handle = await open(tmp, "wx", 0o600)
          const info = await handle.stat().finally(() => handle.close())
          u = {
            tmp,
            file,
            offset: 0,
            size: p.size,
            digest: p.digest,
            inode: info.ino,
            device: info.dev,
            timer: setTimeout(() => void this.discard(p.id), 60000).unref(),
          }
          this.uploads.set(p.id, u)
        }
        if (u.offset !== p.offset || u.file !== file || u.size !== p.size || u.digest !== p.digest) throw Error()
        u.timer.refresh()
        const handle = await open(u.tmp, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0))
        try {
          const stat = await handle.stat()
          if (
            stat.size !== p.offset ||
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.dev !== u.device ||
            stat.ino !== u.inode ||
            key(await realpath(u.tmp)) !== key(u.tmp)
          )
            throw Error()
          await handle.writeFile(data)
          if (p.offset + data.length === p.size) {
            const hash = createHash("sha256")
            const buffer = Buffer.alloc(chunkSize)
            for (let offset = 0; offset < p.size; ) {
              const { bytesRead } = await handle.read(buffer, 0, Math.min(chunkSize, p.size - offset), offset)
              if (!bytesRead) throw Error()
              hash.update(buffer.subarray(0, bytesRead))
              offset += bytesRead
            }
            if (hash.digest("hex") !== p.digest) throw Error()
          }
        } finally {
          await handle.close()
        }
        u.offset += data.length
        if (u.offset < p.size) return { state: "running", size: u.offset }
        await checked(dir, p.exclude)
        const final = await lstat(u.tmp)
        if (
          this.closed ||
          this.uploads.get(p.id) !== u ||
          !final.isFile() ||
          final.nlink !== 1 ||
          final.size !== p.size ||
          final.dev !== u.device ||
          final.ino !== u.inode
        )
          throw Error()
        // Atomic no-replace, including if another writer won the race.
        try {
          await link(u.tmp, file)
        } finally {
          await this.discard(p.id)
        }
        return { ...ok, size: p.size, digest: p.digest }
      }
      const stat = await checked(file, p.exclude)
      if (p.op === "list") {
        if (!stat.isDirectory()) return denied
        const names = (await readdir(file)).sort()
        const entries: NonNullable<ComputerResult["entries"]> = []
        for (const name of names.slice(p.offset, p.offset + 100)) {
          const item = path.join(file, name)
          if (!location.safeParse(name).success || !permitted(item, p.exclude)) continue
          const info = await lstat(item).catch(() => null)
          if (!info || !(info.isDirectory() || (info.isFile() && info.nlink === 1))) continue
          entries.push({ name, directory: info.isDirectory(), size: info.size, modified: info.mtimeMs })
        }
        return { ...ok, entries, more: names.length > p.offset + 100 }
      }
      if (!stat.isFile() || stat.nlink !== 1) return denied
      if (stat.size > fileLimit) return { ...denied, output: "文件超过 32 MiB。" }
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const version = identity(stat)
        if (identity(await handle.stat()) !== version || key(await realpath(file)) !== key(file)) return denied
        if (p.op === "stat") return { ...ok, version, size: stat.size }
        if (version !== p.version || p.offset > stat.size) return { state: "changed" }
        const bytes = Buffer.alloc(Math.min(chunkSize, stat.size - p.offset))
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, p.offset)
        if (bytesRead !== bytes.length || identity(await handle.stat()) !== version) return { state: "changed" }
        return { ...ok, size: stat.size, version, data: bytes.toString("base64") }
      } finally {
        await handle.close()
      }
    } catch (err) {
      if (p.op === "put") await this.discard(p.id)
      const code = (err as NodeJS.ErrnoException).code
      if (code === "EEXIST" && p.op === "put") return { state: "conflict" }
      if (code === "EPERM" || code === "EACCES")
        return { ...denied, output: "操作系统拒绝访问，请检查目标电脑的账号和文件访问权限。" }
      if (code === "ENOENT") return { ...denied, output: "找不到指定文件或目录。" }
      return denied
    }
  }
}
