import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { SESSION_POLICY, type AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import { AcpError, ACP_ERROR, type AcpConnection } from "../../smbot/src/agent/acp/stdio.js"
import type { StreamLaunch } from "./streams.js"

function aliasDirectory() {
  const base = process.env.ZCODE_DATA_BASE_DIR?.trim() || process.env.HOME || process.env.USERPROFILE
  const home = process.env.ZCODE_HOME || (base && join(base, ".zcode"))
  if (!home || !isAbsolute(home)) throw new AcpError("zcode_binding_invalid")
  return join(home, "v2")
}

function readAliases(dir: string): Record<string, unknown> {
  const file = join(dir, "acp-lazy-sessions.json")
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new AcpError("zcode_binding_invalid")
    const table = JSON.parse(readFileSync(file, "utf8"))
    if (!table || typeof table !== "object" || Array.isArray(table)) throw new AcpError("zcode_binding_invalid")
    return table
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new AcpError("zcode_binding_invalid")
  }
}

// ZCode replaces the entire JSON table. Use a separate file per runtime home so independent
// Daemons coordinate without holding a reply database transaction or blocking its event loop.
async function lockAliases(dir: string, signal: AbortSignal) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const sqlite = process.getBuiltinModule("node:sqlite")!
  const lock = new sqlite.DatabaseSync(join(dir, "smbot-bind.lock.sqlite"))
  const deadline = Date.now() + 90_000
  try {
    lock.exec("PRAGMA busy_timeout=0")
    for (;;) {
      signal.throwIfAborted()
      try {
        lock.exec("BEGIN IMMEDIATE")
        break
      } catch (err) {
        if ((err as { errcode?: number }).errcode !== 5) throw err
        if (Date.now() >= deadline) throw new AcpError("acp_host_busy")
        await delay(25 + Math.random() * 50, undefined, { signal })
      }
    }
    // The adapter treats corrupt JSON as an empty map and would overwrite it on session/new.
    readAliases(dir)
    return () => lock.close()
  } catch (err) {
    lock.close()
    throw err
  }
}

function verifyAlias(db: DatabaseSync, dir: string, scope: string, alias: string, cwd: string) {
  const table = readAliases(dir)
  const record = Object.hasOwn(table, alias) ? (table[alias] as { cwd?: unknown; zcodeSid?: unknown }) : null
  const backend = record?.zcodeSid
  if (
    typeof backend !== "string" ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(backend) ||
    Object.hasOwn(table, backend) ||
    typeof record?.cwd !== "string" ||
    !isAbsolute(record.cwd) ||
    relative(realpathSync(record.cwd), realpathSync(cwd)) !== ""
  )
    throw new AcpError("zcode_binding_invalid")
  // A duplicate alias could steal an old, not-yet-pinned conversation during migration.
  for (const [id, value] of Object.entries(table)) {
    if (id !== alias && (value as { zcodeSid?: unknown } | null)?.zcodeSid === backend)
      throw new AcpError("zcode_binding_invalid")
  }
  // Old rows contain the ACP placeholder only. Pin once, never replace an existing owner.
  db.prepare("INSERT INTO zcode_backends(scope,backend) VALUES(?,?) ON CONFLICT DO NOTHING").run(scope, backend)
  if (db.prepare("SELECT backend FROM zcode_backends WHERE scope=?").get(scope)?.backend !== backend)
    throw new AcpError("zcode_binding_invalid")
  return backend
}

export async function openZcodeSession(
  db: DatabaseSync,
  connection: AcpConnection,
  signal: AbortSignal,
  scope: string,
  cwd: string,
  alias: string | undefined,
  bind: (session: string) => void,
) {
  try {
    const dir = aliasDirectory()
    // Never load a previously used placeholder: ZCode silently creates a new thread if
    // zcodeSid was lost. A raw backend ID bypasses that code path and the alias writer.
    if (alias) return await connection.loadSession(verifyAlias(db, dir, scope, alias, cwd), signal)
    const release = await lockAliases(dir, signal)
    try {
      const id = await connection.newSession(signal)
      signal.throwIfAborted()
      bind(id)
      await connection.loadSession(id, signal)
      signal.throwIfAborted()
      verifyAlias(db, dir, scope, id, cwd)
      return id
    } finally {
      release()
    }
  } catch (err) {
    if (err instanceof AcpError) throw err
    throw new AcpError("zcode_binding_invalid")
  }
}

export async function prepareProbe(preset: AcpPresetId, launch: StreamLaunch, signal: AbortSignal) {
  const policy = SESSION_POLICY[preset].probe
  if (policy === "serialized") return { launch, release: await lockAliases(aliasDirectory(), signal) }
  if (policy !== "temporary-storage") return { launch, release: () => {} }
  // Keep the local providers and skills. DSH 0.4.x needs a bundle patch in addition to
  // DSH_SESSION_ROOT. The directory and patch are entirely controlled by this process.
  // A user patch is applied after --bundle. Do not risk writing to an overridden root.
  const home = launch.env.DSH_HOME || process.env.DSH_HOME || join(homedir(), ".dsh")
  if (!isAbsolute(home)) throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
  const patch = join(home, "cordis.patch.yml")
  try {
    const stat = lstatSync(patch)
    if (!stat.isFile() || stat.size > 1024 * 1024 || readFileSync(patch, "utf8").includes("session-persistence-jsonl"))
      throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  const dir = mkdtempSync(join(tmpdir(), "smbot-dsh-probe-"))
  const release = () => {
    void rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  try {
    const root = join(dir, "sessions")
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dsh: { bundle: { patch: "probe.yml" } } }))
    writeFileSync(
      join(dir, "probe.yml"),
      "- id: session-persistence-jsonl\n  config:\n    root: " + JSON.stringify(root) + "\n",
    )
    return {
      launch: { ...launch, args: [...launch.args, "--bundle", dir], env: { ...launch.env, DSH_SESSION_ROOT: root } },
      release,
    }
  } catch (err) {
    release()
    throw err
  }
}
