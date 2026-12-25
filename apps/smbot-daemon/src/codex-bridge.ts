import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, realpathSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as wait } from "node:timers/promises"
import WebSocket from "ws"

export const resources = "/Applications/ChatGPT.app/Contents/Resources"
export const bundledCli = resources + "/codex-cli/CodexCLI.app/Contents/MacOS/codex"

// Only Desktop's implicit stdio server is adapted. Probes, explicit transports
// and other users of CODEX_CLI_PATH go directly to the original signed CLI.
export const macHook = `#!/bin/sh
# ServiceManagerBot managed Codex entry v1
set -eu
cli="${bundledCli}"
unset CODEX_CLI_PATH
export CODEX_APP_RUNTIME_CLI_PATH="$cli"
[ "\${CODEX_INTERNAL_ORIGINATOR_OVERRIDE:-}" = "Codex Desktop" ] || exec "$cli" "$@"
server=no
analytics=no
for arg do
  case "$arg" in
    app-server) server=yes ;;
    --analytics-default-enabled) analytics=yes ;;
    --listen|--listen=*|--stdio|--startup-*|--print-startup-config|--help|--version|--remote|--remote=*) exec "$cli" "$@" ;;
  esac
done
bundle="\${0%/*}/smbot-daemon.cjs"
if [ "$server:$analytics" = yes:yes ] && [ -x "${resources}/node" ] && [ -r "$bundle" ]; then
  exec "${resources}/node" "$bundle" codex-bridge "$@"
fi
exec "$cli" "$@"
`

// Preserve the plugin directories omitted by this Desktop build when using a custom CLI.
function desktopArgs(args: string[], home: string) {
  const repl = join(resources, "cua_node/bin/node_repl")
  if (args.includes("--mcp-launch-cwd") || args.includes("--plugin-mcp-launch-cwd") || !existsSync(repl)) return args
  try {
    const version = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString",
      join(resources, "../Info.plist")], { encoding: "utf8", timeout: 1500 }).trim()
    if (version === "26.1218.51550") return [...args,
      "--plugin-mcp-launch-cwd", "unified-computer-use@openai-bundled", "cua_repl", home,
      "--mcp-launch-cwd", "node_repl", repl, home, "--mcp-launch-cwd", "artifact_session", repl, home,
    ]
  } catch { /* Leave unrecognized versions untouched. */ }
  return args
}

// No TCP listener or protocol logging. The server belongs to the desktop, so
// stopping/upgrading the Daemon does not terminate an open desktop session.
export async function bridgeDesktop(args: string[]) {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex")
  const file = join(home, "app-server-control/app-server-control.sock")
  const options = desktopArgs(args, home)
  process.env.PATH = [process.env.PATH, dirname(bundledCli)].filter(Boolean).join(":")
  function fallback() {
    // Node made these pipes nonblocking. Restore the CLI's expected flags before exec.
    for (const stream of [process.stdin, process.stdout, process.stderr])
      (stream as { _handle?: { setBlocking?: (value: boolean) => void } })._handle?.setBlocking?.(true)
    if (process.execve) process.execve(bundledCli, [bundledCli, ...options], process.env)
    const child = spawn(bundledCli, options, { stdio: "inherit" })
    child.on("exit", code => process.exit(code ?? 1))
  }
  if (existsSync(file) || !process.execve) return fallback()
  const mask = process.umask(0o077)
  const server = spawn(bundledCli, [...options, "--listen", "unix://"], { stdio: ["ignore", "ignore", "inherit"] })
  process.umask(mask)
  let ws: WebSocket | undefined
  let ready = false, closing = false, exited = false
  server.on("error", () => { exited = true })
  server.on("exit", () => { exited = true; if (ready) void stop(1) })
  async function closeServer() {
    ws?.terminate()
    if (exited) return
    server.kill("SIGTERM")
    for (let i = 0; i < 60 && !exited; i++) await wait(50)
    if (!exited) server.kill("SIGKILL")
  }
  async function stop(code: number) {
    if (closing) return
    closing = true
    await closeServer()
    process.exit(code)
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => void stop(0))
  try {
    for (let i = 0; i < 160 && !exited && !closing && !existsSync(file); i++) await wait(50)
    if (closing) return
    if (exited || !server.pid) throw Error()
    const socket = realpathSync(file)
    const stat = statSync(socket)
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw Error()
    const listing = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(server.pid), "-U", "-Fn"],
      { encoding: "utf8", timeout: 2500 })
    if (exited || !listing.split("\n").includes("n" + socket)) throw Error()
    const peer = ws = new WebSocket("ws://localhost/rpc", {
      createConnection: () => createConnection(socket), perMessageDeflate: false,
      handshakeTimeout: 3500, maxPayload: 128 * 1024 * 1024,
    })
    peer.on("error", () => { if (ready) void stop(1) })
    peer.on("close", () => { if (ready) void stop(0) })
    await once(peer, "open")
    if (exited || closing) throw Error()
    process.stdout.on("error", () => void stop(1))
    process.stdin.on("error", () => void stop(1))
    ready = true
    peer.on("message", data => {
      if (!process.stdout.write(data.toString() + "\n")) {
        peer.pause()
        process.stdout.once("drain", () => peer.resume())
      }
    })
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
    for await (const line of input) {
      if (closing) return
      if (line) peer.send(line)
      while (!closing && peer.bufferedAmount > 8192 * 1024) await wait(10)
    }
    await stop(0)
  } catch {
    if (closing) return
    if (ready) return stop(1)
    await closeServer()
    if (!closing) fallback()
  }
}
