import { execFile, spawnSync } from "node:child_process"
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { Logger } from "../log.js"
import { employeeDesktopMode } from "../background.js"
import { liveDirectory, pluginName, preparePlugin } from "./prepare.js"

interface Options {
  home: string
  profile: string
  running: () => boolean
  run: (args: string[]) => Promise<void>
  source?: string
}

function state(profile: string, plugin: string) {
  const file = join(profile, "package.json")
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 1024 * 1024 || stat.uid !== process.getuid?.()) throw Error()
  const pkg = JSON.parse(readFileSync(file, "utf8"))
  const bundles = pkg?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw Error()
  const dependency = pkg.dependencies?.[pluginName]
  const link = join(profile, "node_modules", pluginName)
  const selected = bundles.includes(pluginName)
  const installed = lstatSync(link, { throwIfNoEntry: false })
  if (!dependency && !selected) {
    if (!installed) return "missing"
    if (installed.isSymbolicLink() && realpathSync(link) === realpathSync(plugin)) return "unlinked"
  }
  if (typeof dependency !== "string" || !dependency.startsWith("link:") || !installed?.isSymbolicLink() ||
      realpathSync(resolve(profile, dependency.slice(5))) !== realpathSync(plugin) ||
      realpathSync(link) !== realpathSync(plugin)) return "conflict"
  return selected ? "ready" : "disabled"
}

// Only the installed desktop CLI edits the profile. Its link points at the
// stable private directory, so upgrades need no package manager transaction.
export async function reconcileHarness(opts: Options, action: "auto" | "install" | "remove" = "auto") {
  const { home, profile } = opts
  const { dir } = liveDirectory(home)
  const plugin = join(dir, "plugin")
  const marker = join(dir, "deepseek-installed")
  const disabled = join(dir, "deepseek-disabled")
  if (action === "auto" && existsSync(disabled)) return "disabled"
  const current = state(profile, plugin)
  if (current === "conflict") return current
  if (action === "remove") {
    writeFileSync(disabled, "", { mode: 0o600, flag: "a" })
    if (current !== "missing") {
      if (opts.running()) return "waiting"
      if (current !== "unlinked") await opts.run(["plugin", "--profile", "desktop", "remove", pluginName])
      // pnpm can leave a link after removing both the dependency and the bundle.
      if (state(profile, plugin) === "unlinked") rmSync(join(profile, "node_modules", pluginName))
      if (state(profile, plugin) !== "missing") throw Error()
    }
    rmSync(marker, { force: true })
    return "removed"
  }
  // Respect a user removing or deselecting the plugin in the desktop UI.
  if (current === "disabled" || (action === "auto" && current !== "ready" && existsSync(marker))) return "disabled"
  preparePlugin(home, opts.source)
  if (current !== "ready") {
    if (opts.running()) return "waiting"
    await opts.run(["plugin", "--profile", "desktop", "add", "--offline", "--ignore-scripts", plugin])
    if (state(profile, plugin) !== "ready") throw Error()
  }
  if (!existsSync(marker)) writeFileSync(marker, "", { mode: 0o600, flag: "wx" })
  rmSync(disabled, { force: true })
  return current === "ready" ? "ready" : "installed"
}

export function harnessOptions(home: string, env: NodeJS.ProcessEnv): Options | undefined {
  const root = env.DSH_HOME || join(homedir(), ".dsh")
  if (!isAbsolute(root)) return
  const profile = join(root, "profiles", "desktop")
  const cli = ["/Applications", join(homedir(), "Applications")]
    .map(dir => join(dir, "DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")).find(existsSync)
  if (!cli || !existsSync(join(profile, "package.json"))) return
  return {
    home, profile,
    running: () => spawnSync("/usr/bin/pgrep", ["-x", "-u", String(process.getuid?.()), "DeepSeek Harness"],
      { stdio: "ignore", timeout: 3000 }).status !== 1,
    run: args => new Promise<void>((ok, fail) => {
      execFile(cli, args, { cwd: home, env: { ...env, DSH_HOME: root, npm_config_offline: "true", npm_config_ignore_scripts: "true" }, timeout: 30000 },
        error => error ? fail(Error("DeepSeek 插件操作失败")) : ok()).stdin?.end()
    }),
  }
}

export function watchHarness(home: string, env: NodeJS.ProcessEnv, log: Logger) {
  if (employeeDesktopMode("deepseek", env) === "off" || env.SMBOT_ACP_DEEPSEEK || env.DSH_ACP_HOST || env.DSH_PATH) return
  liveDirectory(home)
  let stopped = false, timer: NodeJS.Timeout | undefined, previous = ""
  const check = async () => {
    let status: string
    try {
      const options = harnessOptions(home, env)
      status = options ? await reconcileHarness(options) : "absent"
    } catch { status = "failed" }
    if (stopped) return
    if (status !== previous && status !== "absent") {
      if (status === "failed" || status === "conflict") log.warn("daemon", "DeepSeek 桌面接入 " + status)
      else log.info("daemon", "DeepSeek 桌面接入 " + status)
    }
    previous = status
    if (["waiting", "absent", "failed"].includes(status))
      timer = setTimeout(check, status === "waiting" ? 1000 : 60000).unref()
  }
  void check()
  return () => { stopped = true; clearTimeout(timer) }
}
