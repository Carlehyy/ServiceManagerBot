import { spawn, type ChildProcess } from "node:child_process"
import type { StreamLaunch } from "./streams.js"

// The guard owns the ACP child. Its stdio goes directly to the task host,
// so the guard never parses or buffers prompts. IPC is private, inherited
// only by the guard, and closes even when the host receives SIGKILL.
export function guardedChild(args: string[], launch: StreamLaunch, cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [...args, "task-guard"], {
    cwd,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env: { ...process.env, NODE_OPTIONS: undefined },
  })
  const send = (message: object | string) => {
    if (child.connected)
      child.send(message, (err) => {
        if (err && child.connected) child.disconnect()
      })
  }
  send({ file: launch.file, args: launch.args, env })
  const timer = setInterval(() => send("alive"), 5000).unref()
  child.once("close", () => clearInterval(timer))
  return child
}

export function guardTask(killProcessTree: (pid: number, agent: ChildProcess) => void) {
  if (!process.send || !process.connected || process.pid <= 1) throw Error("missing task channel")
  let agent: ChildProcess | undefined
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    if (process.connected) process.disconnect?.()
    if (agent?.pid && agent.exitCode === null && agent.signalCode === null) {
      if (process.platform === "win32") killProcessTree(agent.pid, agent)
      else {
        // Only kill the group whose leader is this process. Never accept
        // a target PID from IPC, an old journal entry, or the network.
        try {
          process.kill(-process.pid, "SIGKILL")
        } catch {
          agent.kill("SIGKILL")
        }
      }
    }
  }
  const timer = setTimeout(stop, 45_000).unref()
  process.once("disconnect", stop)
  process.once("SIGTERM", stop)
  process.on("message", (message) => {
    if (stopping) return
    if (message === "alive") {
      timer.refresh()
      return
    }
    if (agent) return stop()
    const { file, args, env } = message as { file: string; args: string[]; env: NodeJS.ProcessEnv }
    agent = spawn(file, args, { env, stdio: [0, 1, 2], windowsHide: true, shell: false })
    agent.once("error", () => {
      process.exitCode = 1
      stop()
    })
    agent.once("exit", (code) => {
      process.exitCode = code ?? 1
      stop()
      // Reap descendants even if the task host has already disappeared.
      if (process.platform !== "win32") {
        try {
          process.kill(-process.pid, "SIGKILL")
        } catch {
          /* no group */
        }
      }
    })
  })
}
