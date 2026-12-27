import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { once } from "node:events"
import type { StreamLaunch } from "./streams.js"

export interface MacCommand {
  cwd: string
  argv: string[]
  profile: StreamLaunch
  tty?: boolean
  quiet?: boolean
  active?: () => boolean
}

// Darwin script(1) requires a pipe rather than Node's socketpair on stdin.
// Only these fixed system programs handle the private PTY before sandbox-exec.
// The command remains a distinct argv entry after the sandbox boundary.
export function terminalProfile(profile: StreamLaunch): StreamLaunch {
  if (profile.file !== "/usr/sbin/taskpolicy" || profile.args[0] !== "-b" || profile.args[1] !== "/usr/bin/sandbox-exec")
    throw Error("Invalid terminal launcher")
  return {
    ...profile, env: { ...profile.env, TERM: "xterm-256color" },
    args: ["-b", "/bin/bash", "--noprofile", "--norc", "-c",
      'exec /usr/bin/script -q /dev/null "$@" < <(/bin/cat)', "pty", ...profile.args.slice(1)],
  }
}

function killGroup(pid: number) {
  if (pid > 1) try { process.kill(-pid, "SIGKILL") } catch { /* already gone */ }
}

// The PTY owns a second session. On cancellation, find its actual child
// groups before killing script(1). Never accept process IDs from the peer.
function killTerminalChildren(root: number) {
  try {
    const rows = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid="], {
      encoding: "utf8", timeout: 800, maxBuffer: 2 ** 20,
    }).trim().split("\n").map(line => line.trim().split(/\s+/).map(Number))
    const descendants = new Set([root])
    const groups = new Set<number>()
    let size = 0
    while (descendants.size !== size) {
      size = descendants.size
      for (const [pid, parent, group] of rows) if (parent && pid && descendants.has(parent)) {
        descendants.add(pid)
        if (group === pid) groups.add(pid)
      }
    }
    for (const group of [...groups].reverse()) killGroup(group)
  } catch { /* closing the PTY also hangs up its foreground job */ }
}

function run(socket: Socket, { cwd, argv, profile, tty, quiet, active }: MacCommand) {
  if (socket.destroyed || (active && !active())) { socket.destroy(); return }
  const child = spawn(profile.file, [...profile.args, "--", ...argv], {
    env: profile.env, cwd, detached: true, shell: false, stdio: [tty ? "pipe" : "ignore", "pipe", "pipe"],
  })
  let last = performance.now()
  const check = active && setInterval(() => {
    if (!active() || performance.now() - last > 600_000) socket.destroy()
  }, 500)
  check?.unref()
  if (tty && child.stdin) {
    child.stdin.on("error", () => socket.destroy())
    socket.on("data", () => { last = performance.now() })
    // EOF is actionable input to read(1) and interactive programs. Keep the
    // PTY open until the sandboxed process has been killed on peer shutdown.
    socket.pipe(child.stdin, { end: false })
  }
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    clearInterval(check)
    if (!child.pid) return
    if (tty && child.exitCode === null && child.signalCode === null) killTerminalChildren(child.pid)
    killGroup(child.pid)
  }
  if (tty) socket.once("end", stop)
  socket.once("close", stop)
  child.once("error", () => socket.destroy())
  child.once("exit", stop)
  for (const [fd, pipe] of [child.stdout!, child.stderr!].entries()) {
    pipe.on("data", (b: Buffer) => {
      last = performance.now()
      // Installer diagnostics may contain the temporary registry URL.
      if (quiet) return
      if (!socket.write(JSON.stringify([fd, b.toString("base64")]) + "\n")) {
        pipe.pause()
        socket.once("drain", () => pipe.resume())
      }
    })
    pipe.on("error", () => socket.destroy())
  }
  child.once("close", code => {
    stop()
    socket.end(JSON.stringify([2, code ?? 1]) + "\n")
  })
}

// Darwin refuses a second different Seatbelt profile inside a confined process.
// This socket and its random key exist only for one disposable ACP profile.
export async function startCommandServer(socketPath: string,
  resolve: (input: unknown, key: string, signal: AbortSignal) => MacCommand | Promise<MacCommand>) {
  const key = randomBytes(32).toString("hex")
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    if (sockets.size >= 8) { socket.destroy(); return }
    sockets.add(socket)
    const controller = new AbortController()
    socket.on("error", () => socket.destroy())
    socket.on("close", () => { sockets.delete(socket); controller.abort() })
    socket.setTimeout(5000, () => socket.destroy())
    let buffer = Buffer.alloc(0)
    const read = async (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 256 * 1024) { socket.destroy(); return }
      const newline = buffer.indexOf(10)
      if (newline < 0) return
      socket.off("data", read)
      socket.pause()
      socket.setTimeout(0)
      try {
        const command = await resolve(JSON.parse(buffer.subarray(0, newline).toString()), key, controller.signal)
        if (command.tty && newline + 1 < buffer.length) socket.unshift(buffer.subarray(newline + 1))
        buffer = Buffer.alloc(0)
        run(socket, command)
        socket.resume()
      } catch { socket.destroy() }
    }
    socket.on("data", read)
  })
  const release = () => {
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  try {
    server.listen(socketPath)
    await once(server, "listening")
    chmodSync(socketPath, 0o600)
    return { key, release }
  } catch (err) { release(); throw err }
}
