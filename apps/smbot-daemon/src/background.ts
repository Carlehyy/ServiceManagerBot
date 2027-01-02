import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { lstat, readdir, rm, unlink } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import type { Logger } from "./log.js"

export type DesktopMode = "off" | "sync" | "collaborate"

// A local choice. No RPC, stored agent profile or incoming stream can turn it on.
export function desktopMode(id: string, env = process.env, platform = process.platform): DesktopMode {
  if (platform !== "darwin" || !["codex", "deepseek", "zcode"].includes(id)) return "off"
  const value = env["SMBOT_" + id.toUpperCase() + "_DESKTOP"]
  if (id === "codex" && value === "collaborate") return "collaborate"
  return value === "1" ? "sync" : "off"
}

// Only owner-scoped Codex employee threads can opt into automatic discovery.
// General desktop access and the other adapters retain their local opt-in.
export function employeeDesktopMode(id: string, env = process.env, platform = process.platform): DesktopMode | "auto" {
  if (id === "codex" && platform === "darwin" && env.SMBOT_CODEX_DESKTOP === undefined) return "auto"
  return desktopMode(id, env, platform)
}

export function privateDirectory(parent: string, name: string) {
  const dir = join(parent, name)
  try { mkdirSync(dir, { mode: 0o700 }) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err }
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
    throw Error("助手目录不可用")
  return dir
}

// Only the exact generated child may be created. Never mkdir a user-entered project path.
export function ensureWorkspace(cwd: string, home = homedir()) {
  if (dirname(cwd) !== join(home, "ServiceManagerBot-Workspaces") || !/^assistant-[a-f0-9]{32}$/.test(basename(cwd))) return
  privateDirectory(privateDirectory(home, "ServiceManagerBot-Workspaces"), basename(cwd))
}

export function sessionRoot(home: string, preset: AcpPresetId, scope: string) {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw Error("会话标识无效")
  return privateDirectory(privateDirectory(privateDirectory(home, "agents"), preset), scope)
}

export function zcodeSource(env: NodeJS.ProcessEnv) {
  return env.ZCODE_HOME || join(env.ZCODE_DATA_BASE_DIR || homedir(), ".zcode")
}

export const codexInputs = ["auth.json", "config.toml"]
export const zcodeInputs = ["config.json", "provider_config.json", "setting.json", "credentials.json"]

export function temporaryHome(kind: "acp" | "dsh" | "mac-acp", home?: string) {
  const parent = home ? privateDirectory(home, "agent-tmp") : tmpdir()
  return mkdtempSync(join(parent, `smbot-${kind}-${process.pid}-`))
}

// Only this short name lives outside the private daemon tree. Never follow it
// during cleanup or unlink a path which no longer belongs to this scratch dir.
export function macTempAlias(dir: string) {
  return join("/private/tmp", basename(dir))
}

export function removeMacTempAlias(dir: string) {
  const alias = macTempAlias(dir)
  try {
    const stat = lstatSync(alias)
    if (stat.isSymbolicLink() && stat.uid === process.getuid?.() && readlinkSync(alias) === dir)
      unlinkSync(alias)
  } catch { /* No alias or already removed. */ }
}

// Only walk real directories. Never follow a replaced parent into another profile.
export async function directory(parent: string, ...parts: string[]) {
  let path = parent
  for (const part of parts) {
    path = join(path, part)
    if (!(await lstat(path)).isDirectory()) return
  }
  return path
}

// Run only after taking the daemon's single-instance lock. An upgrade may
// overlap the old process, so leave its live scratch space alone.
export async function recoverAgentInputs(home: string, log: Logger) {
  const report = (e: unknown) => {
    const err = e as { code?: string; errcode?: number }
    if (err.code !== "ENOENT" && err.errcode !== 5) log.warn("stream", "助手临时文件暂未清理")
  }
  try {
    const scratch = await directory(home, "agent-tmp")
    if (scratch) for (const entry of await readdir(scratch, { withFileTypes: true })) {
      const match = /^smbot-(?:mac-acp|acp|dsh)-([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/.exec(entry.name)
      if (!entry.isDirectory() || !match) continue
      try { process.kill(Number(match[1]), 0) } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") {
          const dir = join(scratch, entry.name)
          if (process.platform === "darwin" && entry.name.startsWith("smbot-acp-")) removeMacTempAlias(dir)
          await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(report)
        }
      }
    }
  } catch (e) { report(e) }

  // On abnormal termination close handlers did not remove provider snapshots.
  // Use the same allowlist as launch, and never race a newly started writer.
  for (const preset of ["codex", "zcode"] as const) {
    const inputs = preset === "codex" ? codexInputs : zcodeInputs
    const parts = preset === "codex" ? [".codex"] : [".zcode", "v2"]
    try {
      const base = await directory(home, "agents", preset)
      if (!base) continue
      for (const entry of await readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
        try {
          const root = await directory(base, entry.name)
          const folder = root && await directory(root, ...parts)
          if (!root || !folder || !(await readdir(folder)).some(name => inputs.includes(name))) continue
          const lease = await acquireHome(root, "if-idle")
          try {
            if (!await directory(home, "agents", preset, entry.name, ...parts)) continue
            for (const name of inputs) {
              const file = join(folder, name)
              const stat = lstatSync(file, { throwIfNoEntry: false })
              if (stat?.isFile() && stat.nlink === 1) await unlink(file)
            }
          } finally { lease.release() }
        } catch (e) { report(e) }
      }
    } catch (e) { report(e) }
  }
}

// A stable directory per binding, an unlinked temporary one for an ACP stream or probe.
// A previous child can still be shutting down when the next turn starts.
export async function acquireHome(root: string | undefined, signal: AbortSignal | "if-idle", home?: string) {
  if (!root) {
    if (signal === "if-idle") throw Error("会话目录不可用")
    const dir = temporaryHome("acp", home)
    return { dir, release: () => { void rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}) } }
  }
  const sqlite = process.getBuiltinModule("node:sqlite")!
  const file = join(root, "writer.sqlite")
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat && signal === "if-idle") throw Error("未找到会话锁")
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("会话锁不可用")
  const db = new sqlite.DatabaseSync(file)
  try {
    db.exec("PRAGMA busy_timeout=0")
    const deadline = Date.now() + 5000
    for (;;) {
      if (signal !== "if-idle") signal.throwIfAborted()
      try { db.exec("BEGIN IMMEDIATE"); break }
      catch (err) {
        if (signal === "if-idle" || (err as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw err
        await delay(50, undefined, { signal })
      }
    }
    return { dir: root, release: () => db.close() }
  } catch (err) { db.close(); throw err }
}

// Copy only client inputs. Links would give the child a way to overwrite personal defaults.
// Remove snapshots even when the adapter exits before initialization.
export function snapshot(source: string, target: string, names: string[],
  sanitize?: (name: string, data: Buffer) => string | Buffer) {
  if (!isAbsolute(source) || !isAbsolute(target)) throw Error("助手配置目录无效")
  try {
    if (!relative(realpathSync(source), realpathSync(target))) throw Error("助手配置目录无效")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const directory = lstatSync(target)
  if (!directory.isDirectory()) throw Error("助手配置目录无效")
  const files: string[] = []
  const clear = () => {
    try {
      const current = lstatSync(target)
      if (current.dev !== directory.dev || current.ino !== directory.ino || !current.isDirectory()) return
    } catch { return }
    for (const file of files) {
      try { unlinkSync(file) } catch { /* The client may already have removed it. */ }
    }
  }
  try {
    for (const name of names) {
      const file = join(source, name)
      const dest = join(target, name)
      const existing = lstatSync(dest, { throwIfNoEntry: false })
      if (existing) {
        if (!existing.isFile() || existing.nlink !== 1) throw Error("助手配置异常")
        unlinkSync(dest)
      }
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!stat) { files.push(dest); continue }
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error("助手配置异常")
      const data = readFileSync(file)
      const content = sanitize ? sanitize(name, data) : data
      files.push(dest)
      writeFileSync(dest, content, { mode: 0o600, flag: "wx" })
    }
    return clear
  } catch (error) { clear(); throw error }
}
