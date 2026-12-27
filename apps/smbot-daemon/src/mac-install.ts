import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import type { Installer } from "./mac-codex.js"
import { openIndex, packageList } from "./mac-registry.js"

// Only use installed runtimes. Never resolve a package manager relative to the
// workspace or execute a project-provided wrapper, pip configuration or .npmrc.
function runtime(name: "npm" | "python3", workspace: string) {
  for (const bin of (process.env.PATH ?? "").split(":")) {
    if (!isAbsolute(bin) || !bin.endsWith("/bin")) continue
    let file: string
    try { file = realpathSync(join(bin, name)) } catch { continue }
    if (file.startsWith(workspace + "/")) continue
    if (name === "npm" && !file.endsWith("/npm/bin/npm-cli.js")) continue
    // Avoid the command line developer tools installation dialog.
    if (file === "/usr/bin/python3" && !existsSync("/Library/Developer/CommandLineTools/usr/bin/python3") &&
        !existsSync("/Applications/Xcode.app/Contents/Developer/usr/bin/python3")) continue
    return file
  }
  throw Error("Package manager unavailable")
}

export function packageInstaller(root: string, workspace: string, proxy: Record<string, string>,
  sandbox: (dir: string, port: number) => string[]) {
  const js = join(root, "npm"), py = join(root, "pip")
  const deps = { NODE_PATH: join(js, "node_modules"), PYTHONPATH: join(py, "packages") }
  for (const path of [js, py]) mkdirSync(path, { mode: 0o700 })
  let busy = false
  const install: Installer = async (manager, packages, signal) => {
    const request = packageList(manager, packages)
    if (busy) throw Error("Another install is in progress")
    busy = true
    signal.addEventListener("abort", () => { busy = false }, { once: true })
    const npm = request.manager === "npm"
    const cwd = npm ? js : py
    const cli = runtime(npm ? "npm" : "python3", realpathSync(workspace))
    const { port, url } = await openIndex(request.manager, proxy, signal)
    const argv = npm
      ? [process.execPath, cli, "install", "--prefix", cwd, "--registry", url, "--ignore-scripts", "--no-audit",
          "--no-fund", "--no-package-lock", "--no-update-notifier", "--fetch-retries=0",
          "--userconfig=/dev/null", "--globalconfig", join(cwd, "global-config"), "--cache", join(cwd, "cache"), "--", ...request.specs]
      : [cli, "-I", "-B", "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-input",
          "--no-cache-dir", "install", "--target", deps.PYTHONPATH, "--upgrade", "--no-compile",
          "--only-binary=:all:", "--index-url", url, "--retries", "0", "--", ...request.specs]
    return {
      cwd, argv, quiet: true, profile: {
        file: "/usr/sbin/taskpolicy",
        args: ["-b", "/usr/bin/sandbox-exec", ...sandbox(cwd, port)],
        env: {
          HOME: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd, LANG: "en_US.UTF-8", PIP_CONFIG_FILE: "/dev/null",
          PATH: dirname(process.execPath) + ":/usr/bin:/bin", NO_BROWSER: "1", BROWSER: "/usr/bin/false",
        },
      },
    }
  }
  return { install, deps }
}
