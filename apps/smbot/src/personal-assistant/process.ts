import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { fork } from "node:child_process"
import type { Event, Job, Reply, Rpc, RpcResult } from "./worker.js"

export class OutputLimit extends Error {}
export class WorkerReplyError extends Error {
  constructor(readonly incomplete: boolean) { super("worker_failed") }
}

export function runWorker(
  job: Job,
  signal: AbortSignal,
  handle: (message: Rpc) => Promise<RpcResult>,
) {
  signal.throwIfAborted()
  const source = import.meta.url.endsWith(".ts")
  const { SystemRoot, WINDIR, TMPDIR, TEMP, TMP } = process.env
  const child = fork(new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), [], {
    env: { SystemRoot, WINDIR, TMPDIR, TEMP, TMP },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [
      "--max-old-space-size=192",
      ...(source
        ? ["--import", "tsx"]
        : [
            "--permission",
            "--allow-fs-read=" + resolve("node_modules"),
            "--allow-fs-read=" + resolve("package.json"),
            "--allow-fs-read=" + fileURLToPath(new URL("./estimate.js", import.meta.url)),
            "--allow-fs-read=" + fileURLToPath(new URL("./tool-history.js", import.meta.url)),
          ]),
    ],
  })
  return new Promise<Reply>((resolve, reject) => {
    let settled = false,
      busy = false
    const finish = (error?: unknown, result?: Reply) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", abort)
      if (child.exitCode === null) child.kill("SIGKILL")
      if (result) resolve(result)
      else reject(error ?? Error("worker_failed"))
    }
    const abort = () => finish(Error("cancelled"))
    signal.addEventListener("abort", abort, { once: true })
    child.once("error", finish)
    child.once("exit", () => finish())
    child.on("message", async (message: Event) => {
      if (settled) return
      if (busy) return finish()
      if (message.kind === "failed") {
        if (message.truncated) return finish(new OutputLimit())
        return finish(new WorkerReplyError(message.incomplete === true))
      }
      if (message.kind === "done") return finish(undefined, message.reply)
      busy = true
      try {
        const result = await handle(message)
        if (!settled) child.send(result)
      } catch (e) {
        finish(e)
      } finally {
        busy = false
      }
    })
    child.send(job)
  })
}
