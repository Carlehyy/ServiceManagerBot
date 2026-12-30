// launchd, systemd and foreground shells track the original PID. Keep one
// supervisor across releases, so retiring a worker never orphans its successor.
import { watchChild } from "./watchdog.js"
import { fork, type ChildProcess } from "node:child_process"
import { lstatSync } from "node:fs"
import path from "node:path"
import { DAEMON_TAKEOVER_ENV, type Replacement } from "./update.js"

const WORKER = "SMBOT_DAEMON_WORKER"

export function managedScript(home: string): boolean {
  if (process.platform === "win32" || process.argv[1] !== path.join(home, "smbot-daemon.cjs")) return false
  try {
    const dir = lstatSync(home), script = lstatSync(process.argv[1])
    return dir.isDirectory() && script.isFile() && [dir, script].every(s =>
      s.uid === process.getuid?.() && !(s.mode & 0o022))
  } catch { return false }
}

export function supervised() {
  return process.env[WORKER] === "1" && !!process.send && process.connected
}

export function supervise(script: string) {
  const workers = new Set<ChildProcess>()
  let stopping = false
  let failures = 0
  let retry: NodeJS.Timeout | undefined
  for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"] as const) process.on(signal, () => {
    if (stopping) return
    stopping = true
    clearTimeout(retry)
    for (const child of workers) child.kill(signal)
  })
  function launch(previous?: ChildProcess) {
    const started = performance.now()
    const child = fork(script, ["run"], {
      execArgv: [], env: { ...process.env, [WORKER]: "1", [DAEMON_TAKEOVER_ENV]: previous ? "1" : "0" },
    })
    workers.add(child)
    watchChild(child, () => {
      if (!stopping && workers.has(child)) child.kill("SIGKILL")
    }, 3000, 15)
    let next: ChildProcess | undefined
    child.on("message", message => {
      if (message === "replace" && !stopping && workers.size === 1) next = launch(child)
      else if (message === "abort") next?.kill("SIGKILL")
      else if (message === "replace" && child.connected) child.send("exited")
    })
    child.on("error", () => { /* close also fires on a failed spawn */ })
    child.once("close", (code, signal) => {
      workers.delete(child)
      if (previous?.connected) previous.send("exited")
      if (workers.size) return
      // A clean stop, a rejected pairing and an upgrade are intentional.
      // A killed worker after a fatal signal can be replaced in place.
      if (!stopping && !next && (signal === "SIGKILL" || signal === "SIGABRT" || signal === "SIGSEGV")) {
        if (performance.now() - started > 60_000) failures = 0
        if (failures < 5) {
          retry = setTimeout(() => launch(), 500 * 2 ** failures++)
          return
        }
      }
      process.exitCode = code ?? 1
    })
    return child
  }
  launch()
}

export function replaceWorker(): Replacement | null {
  if (!supervised()) return null
  const worker = {
    exitCode: null as number | null, signalCode: null,
    kill: () => { if (process.connected) process.send?.("abort"); return true },
  }
  const exited = (message: unknown) => {
    if (message !== "exited") return
    process.off("message",exited)
    worker.exitCode = 1
  }
  process.on("message",exited)
  process.channel?.unref()
  process.send?.("replace")
  return worker
}
