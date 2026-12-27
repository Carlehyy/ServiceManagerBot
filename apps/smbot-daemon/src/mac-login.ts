import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { desktopMode } from "./background.js"
import { bundledCli, macHook, resources } from "./codex-bridge.js"

const key = "CODEX_CLI_PATH"
const ctl = (...args: string[]) =>
  execFileSync("/bin/launchctl", args, { encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "pipe"] }).trimEnd()

function privateFile(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65536)
    throw Error("保留已有文件")
  return readFileSync(file, "utf8")
}

function replace(file: string, value: string, mode: number) {
  const tmp = file + "." + randomUUID()
  try {
    writeFileSync(tmp, value, { mode, flag: "wx" })
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

export function desktopIntegration(home: string, enabled: boolean, run = ctl) {
  const hook = join(home, "smbot-codex")
  const current = run("getenv", key)
  const before = privateFile(hook)
  if (before !== undefined && !before.startsWith("#!/bin/sh\n# ServiceManagerBot managed Codex entry v1\n"))
    throw Error("保留已有文件")
  if (!enabled) {
    if (current === hook) run("unsetenv", key)
    if (before !== undefined) rmSync(hook)
    return "off"
  }
  if (current && current !== hook) return "custom"
  const dir = lstatSync(home)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o022) throw Error("安装目录不可由其他用户写入")
  if (before !== macHook) replace(hook, macHook, 0o700)
  if (current !== hook) run("setenv", key, hook)
  if (run("getenv", key) !== hook) throw Error("无法确认 Codex 接入")
  return "ready"
}

export function installedMac(home: string) {
  return process.platform === "darwin" && process.argv[1] === join(home, "smbot-daemon.cjs")
}

export function configureDesktop(home: string, env: NodeJS.ProcessEnv) {
  if (!installedMac(home)) return
  const enabled = desktopMode("codex", env) !== "off" && existsSync(bundledCli) && existsSync(join(resources, "node"))
  if (enabled && env.CODEX_CLI_PATH && env.CODEX_CLI_PATH !== join(home, "smbot-codex")) return "custom"
  return desktopIntegration(home, enabled)
}

// A separate label per installation keeps independent pairings on the same Mac apart.
function job(home: string) {
  const label = "local.smbot.daemon." + createHash("sha256").update(home).digest("hex").slice(0, 16)
  const file = join(homedir(), "Library/LaunchAgents", label + ".plist")
  return { label, file, domain: "gui/" + process.getuid?.() }
}

export function macLoginEnabled(home: string) {
  const { file, label } = job(home)
  try {
    const data = privateFile(file)
    return !!data && data.includes("<string>" + label + "</string>") && data.includes("<key>SMBOT_DAEMON_HOME</key>")
  } catch { return false }
}

export function setMacLogin(home: string, enabled: boolean, env: NodeJS.ProcessEnv) {
  const { file, label, domain } = job(home)
  if (!installedMac(home)) throw Error("请使用已安装的 Daemon")
  if (existsSync(file)) {
    if (!macLoginEnabled(home)) throw Error("保留已有登录项")
    const loaded = spawnSync("/bin/launchctl", ["print", domain + "/" + label], { stdio: "ignore", timeout: 3000 })
    if (loaded.status === 0) ctl("bootout", domain + "/" + label)
    rmSync(file)
  }
  if (!enabled) return
  // Never copy the login shell's credentials, command line or pairing code.
  const paths = [dirname(process.execPath), ...(env.PATH ?? "").split(":"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  const variables: NodeJS.ProcessEnv = {
    PATH: [...new Set(paths.filter(isAbsolute))].join(":"), SMBOT_DAEMON_HOME: home,
  }
  // Preserve only the two non-secret local Codex preferences, never provider settings.
  if (env.CODEX_CONFIG) {
    try {
      const { model, model_reasoning_effort } = JSON.parse(env.CODEX_CONFIG)
      const valid = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_.:/-]{1,200}$/.test(s)
      if (valid(model) && valid(model_reasoning_effort)) variables.CODEX_CONFIG = JSON.stringify({ model, model_reasoning_effort })
    } catch { /* Do not persist malformed configuration. */ }
  }
  for (const name of ["SMBOT_CODEX_DESKTOP", "SMBOT_DEEPSEEK_DESKTOP", "SMBOT_ZCODE_DESKTOP", "DSH_HOME", "SMBOT_ACP_CODEX", "SMBOT_ACP_ZCODE", "SMBOT_ACP_DEEPSEEK", "CODEX_HOME", "NO_BROWSER"])
    if (env[name]) variables[name] = env[name]
  const input = JSON.stringify({
    Label: label, RunAtLoad: true, EnvironmentVariables: variables, WorkingDirectory: home,
    ProgramArguments: [process.execPath, join(home, "smbot-daemon.cjs"), "run"],
  })
  const plist = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input, encoding: "utf8" })
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  replace(file, plist, 0o600)
  try { ctl("bootstrap", domain, file) }
  catch { rmSync(file); throw Error("无法加载用户登录项") }
}
