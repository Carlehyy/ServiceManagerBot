import { mkdirSync, realpathSync, symlinkSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { macTempAlias, removeMacTempAlias, temporaryHome, zcodeSource } from "./background.js"
import { bundledCli, resources } from "./codex-bridge.js"
import { codexShellConfig, startCodexShell } from "./mac-codex.js"
import { packageInstaller } from "./mac-install.js"
import { startHarnessRunner } from "./mac-harness.js"
import { macProxyEnv, systemProxy } from "./mac-proxy.js"
import type { StreamLaunch } from "./streams.js"

interface Background {
  daemon: string
  home: string
  cwd: string
  probe: boolean
  personal?: boolean
  codexActive?: () => boolean
}

function canonical(file: string) {
  try { return realpathSync(file) } catch { return file }
}

function contains(root: string, path: string) {
  return path === root || path.startsWith(root + "/") || root === "/"
}

// Apply the restrictions to the adapter and its descendants only. The daemon
// still has to read the original login inputs and manage other sessions.
// Pass paths as SBPL parameters, never interpolate workspace names into code.
function sandbox(launch: StreamLaunch, options: Background, scratch: string, command?: "read" | "write" | { deps: Record<string, string> } | { port: number }) {
  const daemon = realpathSync(options.daemon)
  const cwd = realpathSync(options.cwd)
  const home = realpathSync(options.home)
  const user = realpathSync(homedir())
  if (!contains(daemon, home) || home === daemon) throw Error("后台运行目录无效")
  const accounts = new Set([user, userInfo().homedir])
  const profiles = [process.env.CODEX_HOME, process.env.DSH_HOME, zcodeSource(process.env)]
  for (const account of accounts) {
    if (contains(cwd, account)) throw Error("请选择单独的项目目录")
    for (const name of [".codex", ".dsh", ".zcode", ".ssh", "Library/Keychains"])
      profiles.push(join(account, name))
  }
  for (const root of [daemon, ...profiles]) {
    if (!root || !isAbsolute(root)) continue
    const path = canonical(root)
    if (contains(cwd, path) || contains(path, cwd)) throw Error("请选择单独的项目目录")
  }

  const args: string[] = []
  function param(file: string) {
    const key = "p" + args.length
    args.push("-D", key + "=" + file)
    return '(param "' + key + '")'
  }
  const rules = [
    "(version 1)", "(allow default)",
    "(deny appleevent-send)", "(deny signal (target others))", "(allow signal (target same-sandbox))",
    '(deny mach-lookup (global-name "com.apple.windowserver.active") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.pasteboard.1"))',
    '(deny process-exec (subpath "/System/Applications") (subpath "/Applications") (regex #"[.]app/Contents/MacOS/") (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/usr/bin/pbcopy") (literal "/usr/bin/pbpaste") (literal "/bin/launchctl"))',
    '(deny file-write*)', '(allow file-write* (literal "/dev/null") (subpath "/dev/fd"))',
  ]
  const privateRoots = new Set(["/Users", "/Volumes", "/private/var/folders", "/private/tmp",
    "/private/var/tmp", daemon, ...accounts])
  for (const dir of privateRoots) rules.push("(deny file-read-data (subpath " + param(dir) + "))")

  // Allow installed command line tools and bundled adapter code read-only.
  // A PATH entry is not itself permission to read its enclosing user directory.
  const libraries = new Set<string>()
  const binaries = [process.execPath, launch.file, launch.env.ZCODE_NODE, launch.env.ZCODE_BIN,
    launch.env.CODEX_PATH, process.env.NODE_EXTRA_CA_CERTS, process.env.SSL_CERT_FILE]
  for (const path of [...binaries, ...launch.args]) {
    if (!path || !isAbsolute(path)) continue
    const file = canonical(path)
    if (binaries.includes(path) || contains(join(daemon, "run"), file))
      rules.push("(allow file-read-data (literal " + param(file) + "))")
    const marker = file.indexOf("/node_modules/")
    if (marker >= 0) libraries.add(file.slice(0, marker + "/node_modules".length))
    const app = file.indexOf(".app/Contents/")
    if (app >= 0) libraries.add(file.slice(0, app + ".app/Contents".length))
  }
  for (const bin of (process.env.PATH ?? "").split(":")) {
    if (!isAbsolute(bin) || basename(bin) !== "bin") continue
    const path = canonical(bin)
    if (basename(path) !== "bin" || ![...accounts].some(root => contains(root, path))) continue
    libraries.add(path)
    libraries.add(join(dirname(path), "lib"))
  }
  if (launch.zcodePackages) libraries.add(canonical(launch.zcodePackages))
  for (const dir of libraries) rules.push("(allow file-read-data (subpath " + param(dir) + "))")
  for (const file of [bundledCli, join(resources, "codex-cli/bin/codex-code-mode-host"),
    join(resources, "codex-cli/codex-path/rg"), launch.file]) {
    rules.push("(allow process-exec (literal " + param(canonical(file)) + "))")
  }
  if (launch.file.endsWith("/Contents/Resources/runtime/cli/bin/dsh")) {
    const app = join(launch.file, "../../../../../MacOS/DeepSeek Harness")
    rules.push("(allow process-exec (literal " + param(canonical(app)) + "))")
  }
  for (const root of profiles) {
    if (root && isAbsolute(root)) rules.push("(deny file-read-data (subpath " + param(canonical(root)) + "))")
  }
  if (typeof command === "object" && "port" in command) {
    // This process never reads the workspace or model credentials. Only its
    // own staging directory is writable. No remote sockets or git helpers.
    const dir = param(realpathSync(scratch))
    rules.push("(deny network*)", '(allow network-outbound (remote ip "localhost:' + command.port + '"))',
      "(deny process-info* (target others))", "(deny file-read-data (subpath " + param(cwd) + "))",
      "(deny file-read-data (subpath " + param(daemon) + "))",
      "(allow file-read-data file-write* (subpath " + dir + "))",
      "(deny process-exec (subpath " + dir + ') (literal "/usr/bin/git") (literal "/usr/bin/ssh"))')
    return [...args, "-p", rules.join("\n")]
  }
  if (command) {
    rules.push("(allow file-read-data (subpath " + param(cwd) + "))")
    if (command !== "read") {
      for (const path of [cwd, realpathSync(scratch)])
        rules.push("(allow file-read-data file-write* (subpath " + param(path) + "))")
    }
    if (typeof command === "object") {
      rules.push("(deny network*)", "(deny process-info* (target others))",
        '(deny file-write* (regex #"/[.]([gG][iI][tT]|[cC][oO][dD][eE][xX]|[aA][gG][eE][nN][tT][sS])(/|$)"))',
        "(deny file-read-data (subpath " + param(daemon) + "))",
        "(allow file-read-data (subpath " + param(realpathSync(scratch)) + "))")
      for (const path of Object.values(command.deps))
        rules.push("(allow file-read-data (subpath " + param(path) + "))")
    }
    return [...args, "-p", rules.join("\n")]
  }
  const writable = [home, realpathSync(scratch)]
  if (launch.env.DSH_HOME) {
    const profile = realpathSync(launch.env.DSH_HOME)
    const bundle = dirname(profile)
    if (dirname(bundle) !== join(daemon, "agent-tmp") || !basename(bundle).startsWith("smbot-dsh-"))
      throw Error("临时配置目录无效")
    // The external ACP adapter reads the bundle beside its disposable HOME.
    if (launch.args.includes("--bundle")) for (const name of ["package.json", "runtime.yml"])
      rules.push("(allow file-read-data (literal " + param(join(bundle, name)) + "))")
    writable.push(profile)
  }
  if (!options.probe) writable.push(cwd)
  else rules.push("(allow file-read-data (subpath " + param(cwd) + "))")
  for (const root of writable) rules.push("(allow file-read-data file-write* (subpath " + param(root) + "))")
  return [...args, "-p", rules.join("\n"), launch.file, ...launch.args]
}

export async function macBackground(launch: StreamLaunch, options: Background): Promise<{launch: StreamLaunch; release(): void}> {
  const proxy = macProxyEnv(process.env, await systemProxy())
  const scratch = temporaryHome("acp", options.daemon)
  // macOS sockaddr_un has 104 bytes including the terminator. ZCode alone
  // adds 46 bytes to TMPDIR for its per-process local socket.
  const alias = macTempAlias(scratch)
  const tmp = launch.env.CODEX_HOME ? realpathSync(scratch) : alias
  let packages: string | undefined
  let closeRunner: (() => void) | undefined
  const release = () => {
    closeRunner?.()
    if (packages) void rm(packages, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    removeMacTempAlias(scratch)
    void rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  try {
    if (tmp === alias || launch.codexShell) symlinkSync(scratch, alias)
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      // Do not inherit the launching terminal's active threads or GUI endpoints.
      if (value === undefined || /^(?:SMBOT_|DYLD_|CODEX_(?:HOME$|CLI_PATH$|APP_|THREAD_|SESSION_|MCP_PARENT_|INTERNAL_|TOOL_CALL_)|ZCODE_(?:HOME$|SESSION_|STORAGE_|LOG_|DATA_|ACP_)|DSH_(?:HOME$|SESSION_|ACP_HOST$)|NODE_OPTIONS$|SSH_AUTH_SOCK$)/.test(key)) continue
      env[key] = value
    }
    const home = options.home
    // Keep the short socket path and system proxy. The owner's adapter
    // runs directly, including its own shell, sandbox and permission prompts.
    if (options.personal && !options.probe) {
      if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK
      return {
        launch: { ...launch, env: { ...env, ...proxy, ...launch.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } },
        release,
      }
    }
    const args = sandbox(launch, options, scratch)
    const child = { ...launch.env }
    if (launch.codexShell && !options.probe && options.codexActive) {
      const dir = join(tmp, "work")
      mkdirSync(dir, { mode: 0o700 })
      packages = temporaryHome("acp", options.daemon)
      const { install, deps } = packageInstaller(realpathSync(packages), options.cwd, proxy,
        (dir, port) => sandbox(launch, options, dir, { port }))
      const file = join(tmp, "workspace.cjs")
      child.CODEX_CONFIG = codexShellConfig(file, child.CODEX_CONFIG ?? "")
      closeRunner = await startCodexShell(file, join(alias, "runner.sock"), options.cwd, options.codexActive, {
        file: "/usr/sbin/taskpolicy",
        args: ["-b", "/usr/bin/sandbox-exec", ...sandbox(launch, options, dir, { deps })],
        env: {
          ...deps, PATH: (env.PATH ?? "/usr/bin:/bin") + ":" + join(deps.NODE_PATH, ".bin"),
          LANG: env.LANG ?? "en_US.UTF-8",
          HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir, TMPPREFIX: join(dir, "zsh"),
          NO_BROWSER: "1", BROWSER: "/usr/bin/false", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1",
        },
      }, install)
    } else if (launch.harnessRunner) {
      const dir = join(tmp, "work")
      mkdirSync(dir, {mode:0o700})
      const profile = (mode:"read"|"write"): StreamLaunch => ({
        file: "/usr/sbin/taskpolicy",
        args: ["-b", "/usr/bin/sandbox-exec", ...sandbox(launch, options, dir, mode)],
        env: {
          ...proxy, PATH:env.PATH ?? "/bin:/usr/bin", LANG:env.LANG ?? "en_US.UTF-8",
          HOME:dir, TMPDIR:dir, TMP:dir, TEMP:dir, TMPPREFIX:join(dir,"zsh"),
          NO_BROWSER:"1", BROWSER:"/usr/bin/false", OMP_NUM_THREADS:"1", OPENBLAS_NUM_THREADS:"1",
        },
      })
      closeRunner = await startHarnessRunner(launch.harnessRunner, join(tmp,"runner.sock"), options.cwd,
        { read:profile("read"), write:profile("write") })
    }
    return {
      launch: {
        file: "/usr/sbin/taskpolicy", args: ["-b", "/usr/bin/sandbox-exec", ...args],
        env: {
          ...env, ...proxy, ...child,
          HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"),
          XDG_STATE_HOME: join(home, ".local/state"), TMPDIR: tmp, TMP: tmp, TEMP: tmp,
          // zsh creates heredocs under /tmp/zsh* independently of TMPDIR.
          TMPPREFIX: join(tmp, "zsh"),
          BROWSER: "/usr/bin/false", NO_BROWSER: "1", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1",
        },
      },
      release,
    }
  } catch (err) { release(); throw err }
}
