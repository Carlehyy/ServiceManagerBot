import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { parse } from "yaml"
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
  thought?: string,
) {
  try {
    const dir = aliasDirectory()
    // Never load a previously used placeholder: ZCode silently creates a new thread if
    // zcodeSid was lost. A raw backend ID bypasses that code path and the alias writer.
    if (alias) return await connection.loadSession(verifyAlias(db, dir, scope, alias, cwd), signal)
    const release = await lockAliases(dir, signal)
    try {
      const id = await connection.newPlaceholder(signal)
      signal.throwIfAborted()
      await connection.loadSession(id, signal)
      // Setting a level also rewrites the lazy alias file. Keep it under the same lock.
      if (thought) await connection.applyThought(id, thought, signal)
      signal.throwIfAborted()
      bind(id)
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

export function isolatedZcodeProbe() {
  return process.platform === "darwin" && !process.env.SMBOT_ACP_ZCODE && !process.env.ZCODE_BIN
}

function prepareZcodeProbe(launch: StreamLaunch) {
  const dir = mkdtempSync(join(tmpdir(), "smbot-zcode-"))
  const release = () => { void rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}) }
  try {
    const source = aliasDirectory()
    const home = join(dir, ".zcode")
    mkdirSync(join(home, "v2"), { recursive: true, mode: 0o700 })
    // Keep the CLI data, task index, aliases and history private to this probe.
    for (const name of ["config.json", "provider_config.json", "setting.json", "credentials.json"]) {
      const file = join(source, name)
      try {
        if (!lstatSync(file).isFile()) throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
        symlinkSync(file, join(home, "v2", name))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
    const env: Record<string, string> = { ...launch.env, ZCODE_HOME: home, ZCODE_DATA_BASE_DIR: dir }
    return { launch: { ...launch, env }, release }
  } catch (error) {
    release()
    throw error
  }
}

// DSH persists every ACP model/effort change as a product default. Each child
// gets its own preferences. Only live sessions share the native history.
function prepareDshHome(home: string, dir: string, probe: boolean) {
  const local = join(dir, "home")
  mkdirSync(local, { mode: 0o700 })
  const entries = [
    "acp-standalone-model.json", "acp-standalone-permission.json",
    "settings.yaml", "cordis.patch.yml", ".credentials.yaml", ".env",
    "skills", "agents", "agent-presets", "plugins", "presets",
  ]
  if (!probe) {
    for (const name of ["sessions", "storages"]) {
      mkdirSync(join(home, name), { recursive: true, mode: 0o700 })
      entries.push(name)
    }
  }
  for (const name of entries) {
    const source = join(home, name)
    const target = join(local, name)
    let stat
    try {
      stat = lstatSync(source)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    if (name.startsWith("acp-standalone-")) {
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
      writeFileSync(target, readFileSync(source), { mode: 0o600, flag: "wx" })
    } else if (process.platform !== "win32") {
      symlinkSync(source, target)
    } else if (stat.isDirectory()) {
      symlinkSync(source, target, "junction")
    } else {
      // File symlinks require privileges on Windows. Keep links on the same volume.
      if (!stat.isFile()) throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
      linkSync(source, target)
    }
  }
  return local
}

// The desktop profile is a Cordis patch list, including executable plugins and
// storage settings. Import only the model catalog and the three selection fields.
function desktopModels(home: string) {
  const path = join(home, "profiles", "desktop", "cordis.patch.yml")
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error()
    const rows = parse(readFileSync(path, "utf8"), { maxAliasCount: 0, logLevel: "silent" })
    if (!Array.isArray(rows)) throw Error()
    const config = (id: string) => {
      const entries = rows.filter(row => row?.id === id)
      if (entries.length > 1) throw Error()
      const row = entries[0]
      if (!row || row.disabled) return
      if (row.name && row.name !== "@deepseek-ai/dsh-" + id) throw Error()
      if (!row.config || typeof row.config !== "object" || Array.isArray(row.config)) throw Error()
      return row.config
    }
    const providers = config("llm-pi-ai")?.providers
    if (providers !== undefined && (!providers || typeof providers !== "object" || Array.isArray(providers))) throw Error()
    const selection = config("agent-default-model")
    if (!selection) return { providers, choice: undefined }
    const { provider, model, reasoningEffort } = selection
    if (![provider, model].every(v => typeof v === "string" && v.trim()) ||
        (reasoningEffort !== undefined && typeof reasoningEffort !== "string")) throw Error()
    return { providers, choice: { provider, model, reasoningEffort } }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
  }
}

// Native ACP takes provider/model but omits effort at creation. Register
// before ACP starts accepting requests, after the credential store is ready.
// This plugin lives only in the disposable ACP profile, never in the GUI.
const HARNESS_STARTUP = `
export const inject = ["credentials", "llm"]
export function apply(ctx, { choice }) {
  ctx.on("agent/created", async ({ agent, source }) => {
    if (source !== "startup" || agent.session.header.origin === "subagent" || !choice.reasoningEffort) return
    const current = agent.model.current()
    if (current?.provider !== choice.provider || current.model !== choice.model) return
    const resolved = await ctx.llm.resolveCallConfig(choice)
    if (resolved.reasoningEffort !== choice.reasoningEffort) throw Error("thought_unavailable")
    agent.model.select(choice)
  }, { global: true })
  ctx.provide("smbotStartup", true)
}
`

export async function prepareLaunch(preset: AcpPresetId, launch: StreamLaunch, signal: AbortSignal, probe: boolean) {
  const policy = SESSION_POLICY[preset].probe
  if (probe && preset === "zcode" && isolatedZcodeProbe()) return prepareZcodeProbe(launch)
  if (probe && policy === "serialized") return { launch, release: await lockAliases(aliasDirectory(), signal) }
  if (policy !== "temporary-storage") return { launch, release: () => {} }
  // Keep the local providers and skills. DSH 0.4.x needs a bundle patch in addition to
  // DSH_SESSION_ROOT. The directory and patch are entirely controlled by this process.
  // A user patch is applied after --bundle. Do not risk writing to an overridden root.
  const home = launch.env.DSH_HOME || process.env.DSH_HOME || join(homedir(), ".dsh")
  if (!isAbsolute(home)) throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
  if (probe) {
    try {
      const patch = join(home, "cordis.patch.yml")
      const stat = lstatSync(patch)
      if (!stat.isFile() || stat.size > 1024 * 1024 || readFileSync(patch, "utf8").includes("session-persistence-jsonl"))
        throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
  }
  const parent = process.platform === "win32" ? home : tmpdir()
  if (process.platform === "win32") mkdirSync(parent, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(parent, "smbot-dsh-"))
  const release = () => {
    void rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  try {
    const local = prepareDshHome(home, dir, probe)
    const env: Record<string, string> = { ...launch.env, DSH_HOME: local }
    const profile = launch.dshDesktopCli ? desktopModels(home) : undefined
    const patches: object[] = []
    if (probe) {
      const root = join(dir, "sessions")
      env.DSH_SESSION_ROOT = root
      patches.push({ id: "session-persistence-jsonl", config: { root } })
    }
    if (profile?.providers) patches.push({ id: "llm-pi-ai", config: { providers: profile.providers } })
    if (profile?.choice && launch.dshDesktopCli) {
      const folder = join(local, "profiles", "acp")
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const startup = join(folder, "startup.mjs")
      writeFileSync(startup, HARNESS_STARTUP, { mode: 0o600, flag: "wx" })
      const { choice } = profile
      patches.push(
        { id: "agent-default-model", config: choice },
        { insert: [{ id: "smbot-startup", name: startup, config: { choice } }] },
        { id: "acp", inject: ["acpAppStartup", "smbotStartup"], config: { provider: choice.provider, model: choice.model } },
      )
      writeFileSync(join(folder, "cordis.patch.yml"), JSON.stringify(patches), { mode: 0o600, flag: "wx" })
      return { launch: { file: launch.dshDesktopCli, args: ["--profile", "acp"], env }, release }
    }
    if (!patches.length) return { launch: { ...launch, env }, release }
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dsh: { bundle: { patch: "runtime.yml" } } }))
    writeFileSync(join(dir, "runtime.yml"), JSON.stringify(patches), { mode: 0o600, flag: "wx" })
    return { launch: { ...launch, args: [...launch.args, "--bundle", dir], env }, release }
  } catch (err) {
    release()
    throw err
  }
}
