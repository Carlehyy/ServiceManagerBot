import { acquireHome, codexInputs, privateDirectory, snapshot, temporaryHome, zcodeInputs, zcodeSource } from "./background.js"
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { parseEnv } from "node:util"
import { parse } from "yaml"
import { z } from "zod"
import { parse as parseToml, stringify as stringifyToml } from "smol-toml"
import { employeeMode, safeModelProvider, type AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import { AcpError, ACP_ERROR, type AcpConnection } from "../../smbot/src/agent/acp/stdio.js"
import { harnessRunner } from "./mac-harness.js"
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

function resolveAlias(dir: string, alias: string) {
  const table = readAliases(dir)
  const record = Object.hasOwn(table, alias) ? (table[alias] as { cwd?: unknown; zcodeSid?: unknown }) : null
  const backend = record?.zcodeSid
  if (
    typeof backend !== "string" ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(backend) ||
    Object.hasOwn(table, backend) ||
    typeof record?.cwd !== "string" ||
    !isAbsolute(record.cwd)
  )
    throw new AcpError("zcode_binding_invalid")
  // A duplicate alias could steal an old, not-yet-pinned conversation during migration.
  for (const [id, value] of Object.entries(table)) {
    if (id !== alias && (value as { zcodeSid?: unknown } | null)?.zcodeSid === backend)
      throw new AcpError("zcode_binding_invalid")
  }
  return { backend, cwd: record.cwd }
}

export function recoveryAlias(root: string, alias: string) {
  return resolveAlias(join(root, ".zcode", "v2"),alias)
}

export function desktopAlias(alias: string, cwd: string) {
  const original = resolveAlias(aliasDirectory(),alias)
  if (relative(realpathSync(original.cwd), realpathSync(cwd)) !== "") throw new AcpError("zcode_binding_invalid")
  return original.backend
}

function verifyAlias(db: DatabaseSync, dir: string, scope: string, alias: string, cwd: string) {
  const {backend, cwd: original} = resolveAlias(dir,alias)
  if (relative(realpathSync(original), realpathSync(cwd)) !== "") throw new AcpError("zcode_binding_invalid")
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
  root?: string,
) {
  try {
    const dir = root ? join(root, ".zcode", "v2") : aliasDirectory()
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

// Only an explicitly linked personal turn may reference the desktop history.
// The profile, patches and credentials remain disposable in both modes.
function prepareDshHome(home: string, dir: string, store: string, linked: boolean, personal: boolean) {
  const local = privateDirectory(dir, "home")
  snapshot(home, local, ["acp-standalone-model.json", "acp-standalone-permission.json",
    ".credentials.yaml", ".env", "settings.yaml"], (name, data) => {
    if (name === ".env") {
      // Never import launch hooks or a personal storage root from a provider's dotenv.
      return Object.entries(parseEnv(data.toString()))
        .filter(([key]) => /_(API_KEY|API_TOKEN|ACCESS_TOKEN|BASE_URL)$/.test(key))
        .map(([key, value]) => {
          if (!value || /['\r\n]/.test(value)) throw Error("提供商配置无效")
          return key + "='" + value + "'"
        }).join("\n")
    }
    if (name !== "settings.yaml") return data
    const settings = parse(data.toString(), { maxAliasCount: 0, logLevel: "silent" })
    return JSON.stringify({
      permission: personal ? settings?.permission : { defaultPreset: settings?.permission?.defaultPreset },
      "agent-default-model": settings?.["agent-default-model"],
    })
  })
  for (const name of ["sessions", "storages"]) {
    const source = join(store, name)
    if (linked) mkdirSync(source, { recursive: true, mode: 0o700 })
    else privateDirectory(store, name)
    symlinkSync(source, join(local, name), process.platform === "win32" ? "junction" : "dir")
  }
  return local
}

// Only accept the provider declaration generated by deploy/cloud/install.sh.
// Never forward arbitrary Cordis insert instructions into the isolated process.
const cloudMiniMax = z.strictObject({
  id: z.literal("llm-pi-ai-minimax"),
  name: z.literal("@deepseek-ai/dsh-llm-pi-ai/provider"),
  config: z.strictObject({
    provider: z.literal("minimax"),
    displayName: z.literal("MiniMax"),
    apiKeyEnv: z.literal("MINIMAX_API_KEY"),
    api: z.literal("openai-completions"),
    baseURL: z.url({ protocol: /^https$/ }).regex(/^https:\/\/[a-zA-Z0-9.-]+(?:\/[a-zA-Z0-9._/-]*)?$/),
    compat: z.strictObject({ maxTokensField: z.literal("max_tokens") }),
    models: z.array(z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/) })).min(1).max(64),
  }),
})

// The desktop profile is a Cordis patch list, including executable plugins and
// storage settings. Import only the model catalog and the three selection fields.
function harnessModels(path: string) {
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
    const inserts = rows.flatMap(row => !row?.disabled && Array.isArray(row?.insert) ? row.insert : [])
      .filter(item => item?.id === "llm-pi-ai-minimax" && !item.disabled)
    if (inserts.length > 1 || (inserts.length && providers && Object.hasOwn(providers, "minimax"))) throw Error()
    const miniMax = inserts.length ? cloudMiniMax.parse(inserts[0]) : undefined
    const selection = config("agent-default-model")
    if (!selection) return { providers, miniMax, choice: undefined }
    const { provider, model, reasoningEffort } = selection
    if (![provider, model].every(v => typeof v === "string" && v.trim()) ||
        (reasoningEffort !== undefined && typeof reasoningEffort !== "string")) throw Error()
    return { providers, miniMax, choice: { provider, model, reasoningEffort } }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
  }
}

// Filled only by the native launcher in a single verified employee turn.
export interface NativeHarnessMode {
  verify?: (sessionId: string) => boolean
  cursor?: (sessionId: string) => string
  offset?: () => number | undefined
}

// The disposable ACP profile owns this plugin. It never runs in the GUI.
const harnessStartup = (autonomous: boolean) => `
import { writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
export const inject = ["credentials", "llm"${autonomous ? ', "permissionPresets"' : ""}]
export function apply(ctx, { choice, employee, cursor }) {
  // Resume does not replay past events on ACP. Read the durable log once and
  // observe only this process's main session from then on.
  let main
  const relevant = event => event.type === "turn/start" || event.type === "user/message"
  function checkpoint(session, event) {
    const digest = createHash("sha256").update(JSON.stringify([session.id, event?.seq, event?.type, event?.data])).digest("hex")
    writeFileSync(cursor, JSON.stringify([session.id, digest]), { mode: 0o600 })
  }
  if (cursor) ctx.on("session/event", (session, event) => {
    if (session === main && relevant(event)) checkpoint(session, event)
  }, { global: true })
  ctx.on("agent/created", async ({ agent, source }) => {
    if (agent.session.header.origin === "subagent") return
    if (cursor) {
      main = agent.session
      let end = main.seq
      if (!Number.isSafeInteger(end) || end < 0) throw Error("invalid_session")
      let last
      for (let i = 0; end && !last && i < 64; i++) {
        const start = Math.max(0, end - 256)
        const events = await main.readEvents(start, end)
        if (events.length !== end - start) throw Error("missing_events")
        last = events.findLast(relevant)
        end = start
      }
      if (end && !last) throw Error("missing_events")
      checkpoint(main, last)
    }
    if (employee) {
      // Both new and resumed sessions arrive here. Never change user defaults.
      const presets = ctx.permissionPresets
      const spec = presets?.resolve(employee.mode)
      if (spec?.sandbox === employee.mode && spec.approval === "never") {
        presets.set(agent.session, employee.mode)
        if (presets.current(agent.session) === employee.mode)
          writeFileSync(employee.receipt, agent.session.id, { flag: "wx", mode: 0o600 })
        if (Number.isSafeInteger(agent.session.seq))
          writeFileSync(employee.receipt + ".seq", String(agent.session.seq), { flag: "wx", mode: 0o600 })
      }
    }
    if (source !== "startup" || !choice.reasoningEffort) return
    const current = agent.model.current()
    if (current?.provider !== choice.provider || current.model !== choice.model) return
    const resolved = await ctx.llm.resolveCallConfig(choice)
    if (resolved.reasoningEffort !== choice.reasoningEffort) throw Error("thought_unavailable")
    agent.model.select(choice)
  }, { global: true })
  ctx.provide("smbotStartup", true)
}
`

// Owner turns keep native policies and tools. Probes and other callers only
// receive the model and sandbox settings. Storage stays local to the session.
function codexConfig(config: unknown, personal = false) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw Error("Codex 配置无效")
  const allowed = ["model", "model_provider", "model_providers", "model_reasoning_effort", "model_context_window",
    "approval_policy", "sandbox_mode", "sandbox_workspace_write", "forced_login_method", "forced_chatgpt_workspace_id"]
  if (personal) return Object.fromEntries(Object.entries(config).filter(([key]) =>
    !["sqlite_home", "log_dir", "history", "session_store"].includes(key)))
  return Object.fromEntries(Object.entries(config).filter(([key]) => allowed.includes(key)))
}

// A local shell cannot decide approvals or interpret custom permission profiles.
// Leave those configurations to the original CLI, including explicit read-only.
function permitsWorkspaceShell(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const c = value as Record<string, unknown>
  return (c.sandbox_mode === undefined || c.sandbox_mode === "workspace-write") &&
    (c.approval_policy === undefined || c.approval_policy === "on-request") &&
    c.default_permissions === undefined && c.permissions === undefined
}

// ZCode ships separate file-production skills and panel viewers in the
// same plugin. Point the CLI at each production skill (including its original
// relative scripts), not the parent directory that also contains the viewer.
const officeSkills = { documents: "docx", presentations: "pptx", spreadsheets: "xlsx", pdf: "pdf" }
const interactive = ["computer-use", "browser-use", "node-repl-host", "android-emulator", "ios-simulator"]

function officeRoot(packages: string | undefined, plugin: string, skill: string) {
  if (!packages || !isAbsolute(packages)) return
  const root = join(packages, plugin + "-plugin", "skills", skill)
  const path = join(root, "SKILL.md")
  try {
    if (lstatSync(packages).isDirectory() && lstatSync(path).isFile() &&
        realpathSync(path) === join(realpathSync(packages), plugin + "-plugin", "skills", skill, "SKILL.md"))
      return root
  } catch { /* Unknown or incomplete bundle: keep this plugin's native default. */ }
}

function pluginDefaults(names: string[]) {
  return { enabledPlugins: Object.fromEntries(names.map(name => [name + "@zcode-plugins-official", false])) }
}

function prepareMacZcodeDefaults(local: string, packages: string | undefined, probe: boolean) {
  const cli = join(local, "cli")
  const existing = lstatSync(cli, { throwIfNoEntry: false })
  if (!existing) privateDirectory(local, "cli")
  else if (!existing.isDirectory()) throw Error("助手目录不可用")
  const file = join(cli, "config.json")
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1) throw Error("助手配置异常")
    // Only migrate the exact bytes seeded by the earlier 0.22 candidate.
    const legacy = JSON.stringify({ plugins: pluginDefaults([...interactive, ...Object.keys(officeSkills), "zcode-site"]) })
    if (stat.size !== legacy.length || readFileSync(file, "utf8") !== legacy) return
    unlinkSync(file)
  }
  const disabled = [...interactive, "zcode-site"]
  const roots: string[] = []
  for (const [plugin, skill] of Object.entries(officeSkills)) {
    const root = !probe && officeRoot(packages, plugin, skill)
    if (root) roots.push(root)
    if (root || probe) disabled.push(plugin)
  }
  const data = JSON.stringify({ plugins: pluginDefaults(disabled), ...(roots.length ? { skills: { roots } } : {}) })
  writeFileSync(file, data, { mode: 0o600, flag: "wx" })
  // A different client/installation may be selected on the next turn.
  // Keep changes made in the private profile, never touch a replaced path.
  const folder = lstatSync(cli)
  return () => {
    try {
      const parent = lstatSync(cli)
      if (parent.dev !== folder.dev || parent.ino !== folder.ino || !parent.isDirectory()) return
      const current = lstatSync(file)
      if (current.isFile() && current.nlink === 1 && current.size === Buffer.byteLength(data) &&
          readFileSync(file, "utf8") === data) unlinkSync(file)
    } catch { /* The CLI may have removed it already. */ }
  }
}

// `storage` is selected locally by TurnRunner. Wire streams never supply it.
export async function prepareLaunch(preset: AcpPresetId, launch: StreamLaunch, signal: AbortSignal, probe: boolean,
  storage?: string, daemonHome?: string, owner = false, nativeMode?: NativeHarnessMode) {
  const personal = owner && !probe
  if (preset === "codeagent") return { launch, release: () => {} }
  const linked = !probe && storage === "desktop"
  const base: Record<string, string> = personal ? { ...launch.env } : { ...launch.env, NO_BROWSER: "1" }
  if (linked && preset !== "deepseek") return { launch: { ...launch, env: base }, release: () => {} }
  const lease = await acquireHome(probe || linked ? undefined : storage, signal, daemonHome)
  const { dir } = lease
  let clearDefaults: (() => void) | undefined
  try {
    if (preset === "deepseek") {
      const dsh = prepareHarness({ ...launch, env: base }, probe, linked, dir, daemonHome, personal, personal ? nativeMode : undefined)
      return { home: dir, launch: dsh.launch, release() { dsh.release(); lease.release() } }
    }
    const env: Record<string, string> = { ...base }
    let clear: () => void
    if (preset === "codex") {
      const local = privateDirectory(dir, ".codex")
      env.CODEX_HOME = local
      env.CODEX_SQLITE_HOME = local
      env.CODEX_CLI_PATH = ""
      env.DEFAULT_AUTH_REQUEST = ""
      const overrides = launch.env.CODEX_CONFIG ?? process.env.CODEX_CONFIG
      const override = overrides ? JSON.parse(overrides) : {}
      let provider: unknown = override?.model_provider
      env.CODEX_CONFIG = overrides ? JSON.stringify(codexConfig(override, personal)) : ""
      let shell = !personal && process.platform === "darwin" && !!launch.macHome && !probe && !!storage &&
        permitsWorkspaceShell(override)
      clear = snapshot(launch.env.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex"),
        local, codexInputs, (name, data) => {
          if (name !== "config.toml") return data
          const config = parseToml(data.toString())
          provider ??= config.model_provider
          shell = shell && permitsWorkspaceShell(config)
          return stringifyToml(codexConfig(config, personal))
        })
      launch = { ...launch, codexShell: shell, modelProvider: probe && safeModelProvider(provider) ? provider : undefined }
    } else {
      const local = privateDirectory(dir, ".zcode")
      const source = zcodeSource({ ...process.env, ...launch.env })
      if (personal) {
        // Respect an existing session override. Otherwise use a disposable
        // copy of the owner’s CLI policies, MCP servers and plugin settings.
        const cli = join(local, "cli")
        const existing = lstatSync(cli, { throwIfNoEntry:false })
        if (!existing) privateDirectory(local, "cli")
        else if (!existing.isDirectory()) throw Error("助手配置目录无效")
        if (!lstatSync(join(cli, "config.json"), { throwIfNoEntry:false }) &&
            lstatSync(join(source, "cli", "config.json"), { throwIfNoEntry:false })) {
          clearDefaults = snapshot(join(source, "cli"), cli, ["config.json"])
        }
      } else if (process.platform === "darwin") clearDefaults = prepareMacZcodeDefaults(local, launch.zcodePackages, probe)
      // The bridge uses ZCODE_HOME for aliases, but the native CLI also resolves
      // its session DB and rollouts via os.homedir() and separate overrides.
      // Change the child only. Read the source snapshot from the original env below.
      env.HOME = dir
      env.USERPROFILE = dir
      env.ZCODE_STORAGE_DIR = local
      env.ZCODE_LOG_DIR = join(local, "cli", "log")
      env.ZCODE_DATA_BASE_DIR = dir
      env.ZCODE_HOME = local
      // This adapter gives its XDG configuration precedence over environment flags.
      env.XDG_CONFIG_HOME = privateDirectory(dir, ".config")
      env.ZCODE_ACP_REMOTE = "0"
      env.ZCODE_ACP_BACKEND = "zcode"
      env.ZCODE_ACP_PUSH_ENABLED = "0"
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = ""
      clear = snapshot(join(source, "v2"),
        privateDirectory(local, "v2"), zcodeInputs)
    }
    return { home: dir, launch: { ...launch, env }, release() { clear(); clearDefaults?.(); lease.release() } }
  } catch {
    clearDefaults?.()
    lease.release()
    throw new AcpError(ACP_ERROR.PROBE_UNSUPPORTED)
  }
}

function prepareHarness(launch: StreamLaunch, probe: boolean, linked: boolean, store: string, daemonHome: string | undefined, personal: boolean, nativeMode?: NativeHarnessMode) {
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
  const dir = temporaryHome("dsh", daemonHome)
  const release = () => {
    void rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  try {
    const local = prepareDshHome(home, dir, linked ? home : store, linked, personal)
    const env: Record<string, string> = { ...launch.env, DSH_HOME: local }
    const profile = (launch.dshDesktopCli && harnessModels(join(home, "profiles", "desktop", "cordis.patch.yml")))
      || harnessModels(join(home, "cordis.patch.yml"))
    const patches: object[] = []
    if (!linked) {
      const root = join(store, "sessions")
      env.DSH_SESSION_ROOT = root
      patches.push({ id: "session-persistence-jsonl", config: { root } })
    }
    if (profile?.miniMax) patches.push({ insert: [profile.miniMax] })
    if (profile?.providers) patches.push({ id: "llm-pi-ai", config: { providers: profile.providers } })
    const runner = !personal && !linked && !probe && launch.macHome && process.platform === "darwin"
      ? join(local, "smbot-command.cjs") : undefined
    if (runner) patches.push(harnessRunner(runner))
    if (profile?.choice) patches.push({ id: "agent-default-model", config: profile.choice })
    if (profile?.choice && launch.dshDesktopCli) {
      const folder = join(local, "profiles", "acp")
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const startup = join(folder, "startup.mjs")
      writeFileSync(startup, harnessStartup(!!nativeMode), { mode: 0o600, flag: "wx" })
      const { choice } = profile
      const employee = nativeMode && { mode: employeeMode("deepseek"), receipt: join(folder, "verified-session") }
      const cursor = linked && nativeMode ? join(folder, "cursor") : undefined
      if (nativeMode && cursor) nativeMode.cursor = id => {
        try {
          const stat = lstatSync(cursor)
          if (!stat.isFile() || stat.size > 2048) throw Error()
          const [session, digest] = z.tuple([z.string(), z.string().regex(/^[0-9a-f]{64}$/)])
            .parse(JSON.parse(readFileSync(cursor, "utf8")))
          if (session === id) return digest
        } catch { /* Never continue on missing evidence. */ }
        throw new AcpError("desktop_unconfirmed")
      }
      if (nativeMode && employee) {
        // Fresh, private and disposed with the process. No wire input controls this path.
        nativeMode.offset = () => {
          try {
            const file = employee.receipt + ".seq"
            const stat = lstatSync(file)
            if (stat.isFile() && stat.size > 0 && stat.size <= 12)
              return Number(readFileSync(file, "utf8"))
          } catch { /* Older launchers may lack an event cursor. */ }
        }
        nativeMode.verify = id => {
          try {
            const stat = lstatSync(employee.receipt)
            return stat.isFile() && stat.size <= 1024 && readFileSync(employee.receipt, "utf8") === id
          } catch { return false }
        }
      }
      patches.push(
        { insert: [{ id: "smbot-startup", name: startup, config: { choice, employee, cursor } }] },
        { id: "acp", inject: ["acpAppStartup", "smbotStartup"], config: { provider: choice.provider, model: choice.model } },
      )
      writeFileSync(join(folder, "cordis.patch.yml"), JSON.stringify(patches), { mode: 0o600, flag: "wx" })
      return { launch: { file: launch.dshDesktopCli, args: ["--profile", "acp"], env, harnessRunner: runner }, release }
    }
    if (!patches.length) return { launch: { ...launch, env }, release }
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dsh: { bundle: { patch: "runtime.yml" } } }))
    writeFileSync(join(dir, "runtime.yml"), JSON.stringify(patches), { mode: 0o600, flag: "wx" })
    return { launch: { ...launch, args: [...launch.args, "--bundle", dir], env, harnessRunner: runner }, release }
  } catch (err) {
    release()
    throw err
  }
}
