import { createHash, randomUUID } from "node:crypto"
import { dirname, join, isAbsolute } from "node:path"
import { homedir } from "node:os"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { deserialize } from "node:v8"
import { gunzipSync } from "node:zlib"
import { execFile, execFileSync } from "node:child_process"
import { daemonHome } from "../paths.js"
import { liveDirectory } from "./prepare.js"
import { employeeDesktopMode, zcodeSource } from "../background.js"
import type { Logger } from "../log.js"

declare const SMBOT_TERMINAL_DIGEST: string
type Action = "auto" | "install" | "remove"
const marker = "# SMBot ZCode CLI v1"
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
function owned(dir: string) {
  const s = lstatSync(dir)
  if (!s.isDirectory() || s.uid !== process.getuid?.() || s.mode & 0o022) throw Error("保留现有目录")
}

export function linkTerminal(dir: string, base: string, action: Action, search = "") {
  const disabled = join(dir, "zcode-disabled")
  if (action === "remove") writeFileSync(disabled, "", { flag: "a", mode: 0o600 })
  if (action === "auto" && existsSync(disabled)) return "disabled"
  const bin = join(base, ".local", "bin")
  const link = join(bin, "zcode"),
    target = join(dir, "zcode")
  for (const parent of [dirname(bin), bin]) {
    if (!lstatSync(parent, { throwIfNoEntry: false })) {
      if (action === "remove") return "removed"
      mkdirSync(parent, { mode: 0o700 })
    }
    owned(parent)
  }
  const existing = lstatSync(link, { throwIfNoEntry: false })
  if (existing && (!existing.isSymbolicLink() || readlinkSync(link) !== target)) return "conflict"
  if (action === "remove") {
    if (existing) rmSync(link)
    return "removed"
  }
  if (!existing) {
    // Do not shadow another command, even if it is installed further down PATH.
    if (action === "auto" && search.split(":").some((p) => isAbsolute(p) && existsSync(join(p, "zcode"))))
      return "conflict"
    symlinkSync(target, link)
  }
  if (action === "install") rmSync(disabled, { force: true })
  return "linked"
}

// Some signed macOS Node distributions run --version but cannot load
// OpenTUI's native module. Probe the renderer in a child before exposing it.
export function terminalRuntime(
  root: string,
  base: string,
  node = process.execPath,
  applications = ["/Applications", join(base, "Applications")],
) {
  const candidates = [
    { binary: node, electron: false },
    ...applications.map((dir) => ({
      binary: join(dir, "ZCode.app/Contents/MacOS/ZCode"),
      electron: true,
    })),
  ]
  for (const host of candidates) {
    if (!existsSync(host.binary)) continue
    try {
      const run = (args: string[]) =>
        execFileSync(host.binary, args, {
          cwd: root,
          env: { HOME: root, PATH: "/usr/bin:/bin", ...(host.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
          timeout: 10000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        })
      if (!run([join(root, "zcode.cjs"), "--version"]).includes("0.18.4")) continue
      if (
        run([
          "--input-type=module",
          "-e",
          'import {resolveRenderLib} from "@mbears/opentui-core"; if (resolveRenderLib()) console.log("ready")',
        ]).trim() === "ready"
      )
        return host
    } catch {
      /* Try the standard Node mode of the installed ZCode application. */
    }
  }
  throw Error("无法启动交互式终端")
}

// The archive is covered by the same verified release as the daemon. Stage
// into a new private directory; running terminals keep their original assets.
export function installTerminal(
  home: string,
  base: string,
  action: Action,
  sha: string,
  archive: () => Buffer,
  search = "",
) {
  const { dir } = liveDirectory(home)
  if (action === "remove" || (action === "auto" && existsSync(join(dir, "zcode-disabled"))))
    return linkTerminal(dir, base, action, search)
  if (!/^[a-f0-9]{64}$/.test(sha)) return "unsupported"
  const root = join(dir, "cli-" + sha.slice(0, 16)),
    command = join(dir, "zcode")
  const stat = lstatSync(command, { throwIfNoEntry: false })
  if (
    stat &&
    (!stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.size > 4096 ||
      !readFileSync(command, "utf8").startsWith("#!/bin/sh\n" + marker + "\n"))
  )
    return "conflict"
  let host: ReturnType<typeof terminalRuntime> | undefined
  if (!existsSync(root)) {
    const bytes = archive()
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw Error("组件校验失败")
    const stage = mkdtempSync(join(dir, ".stage-"))
    try {
      const files = deserialize(gunzipSync(bytes, { maxOutputLength: 384 * 1024 * 1024 })) as Record<string, Buffer>
      for (const [name, content] of Object.entries(files)) {
        if (
          name.includes("\\") ||
          name.split("/").some((p) => !p || p === "." || p === "..") ||
          !Buffer.isBuffer(content)
        )
          throw Error()
        const file = join(stage, name)
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(file, content, { flag: "wx", mode: 0o600 })
      }
      host = terminalRuntime(stage, base)
      renameSync(stage, root)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
  owned(root)
  host ??= terminalRuntime(root, base)
  const script =
    "#!/bin/sh\n" +
    marker +
    "\n" +
    (host.electron ? "export ELECTRON_RUN_AS_NODE=1\n" : "") +
    "exec " +
    quote(host.binary) +
    " " +
    quote(join(root, "zcode.cjs")) +
    ' "$@"\n'
  if (!stat || readFileSync(command, "utf8") !== script) {
    const tmp = command + "." + randomUUID()
    try {
      writeFileSync(tmp, script, { mode: 0o700, flag: "wx" })
      renameSync(tmp, command)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  return linkTerminal(dir, base, action, search)
}

export function reconcileTerminal(action: Action) {
  const home = daemonHome()
  const sha = typeof SMBOT_TERMINAL_DIGEST === "string" ? SMBOT_TERMINAL_DIGEST : ""
  return installTerminal(
    home,
    homedir(),
    action,
    sha,
    () => {
      const file = readFileSync(process.argv[1]!, "utf8")
      const prefix = "\n// SMBOT_ZCODE_CLI "
      const offset = file.lastIndexOf(prefix)
      if (offset < 0) throw Error()
      return Buffer.from(file.slice(offset + prefix.length), "base64")
    },
    // launchd can have a shorter PATH than the interactive shell.
    [
      process.env.PATH,
      "/usr/local/bin",
      "/opt/homebrew/bin",
      join(homedir(), "bin"),
      join(homedir(), ".bun", "bin"),
    ].join(":"),
  )
}

export function watchTerminal(home: string, env: NodeJS.ProcessEnv, log: Logger) {
  let running = false,
    attempts = 0
  function check() {
    if (
      running ||
      employeeDesktopMode("zcode", env) === "off" ||
      env.SMBOT_ACP_ZCODE ||
      env.ZCODE_BIN ||
      env.ZCODE_STORAGE_DIR ||
      (env.ZCODE_ACP_REMOTE && env.ZCODE_ACP_REMOTE !== "0") ||
      existsSync(join(home, "live", "zcode-disabled")) ||
      !existsSync(join(zcodeSource(env), "v2", "provider_config.json")) ||
      !["/Applications", join(homedir(), "Applications")].some((p) =>
        existsSync(join(p, "ZCode.app/Contents/Resources/glm/zcode.cjs")),
      )
    )
      return
    running = true
    attempts++
    execFile(
      process.execPath,
      [process.argv[1]!, "zcode-sync", "auto"],
      { env: { ...env, SMBOT_DAEMON_HOME: home }, timeout: 90000 },
      (err, output) => {
        if (err && attempts < 3) running = false
        if (err || output.trim() !== "linked") log.warn("daemon", "独立终端未接入，保留原有 ZCode 同步方式")
      },
    )
  }
  check()
  const timer = setInterval(check, 60000).unref()
  return () => clearInterval(timer)
}
