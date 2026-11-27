/** 子进程执行（对拍 agent_io.run_cmd）：不走 shell，超时杀进程，失败返回空串不抛。 */
import { spawn } from "node:child_process"
import { log } from "../logger.js"

export interface RunOptions {
  timeoutSec?: number
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export type CommandRunner = (cmd: string[], opts?: RunOptions) => Promise<string>

const PROXY_KEYS = ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"]

/** codeagent 子进程环境：注入 CA、去代理、把回调端口指向本服务（开发期 4181）。 */
export function codeagentEnv(base: NodeJS.ProcessEnv, opts: { caCert?: string; callbackPort?: number }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  if (opts.caCert) env.NODE_EXTRA_CA_CERTS = opts.caCert
  for (const k of PROXY_KEYS) delete env[k]
  if (opts.callbackPort) env.SMBOT_CALLBACK_PORT = String(opts.callbackPort)
  return env
}

export const runCmd: CommandRunner = (cmd, opts = {}) =>
  new Promise((resolve) => {
    if (!cmd.length || !cmd[0]) return resolve("")
    let out = ""
    let err = ""
    let settled = false
    const done = (v: string) => {
      if (!settled) {
        settled = true
        resolve(v)
      }
    }
    try {
      const child = spawn(cmd[0], cmd.slice(1), {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        log("agent", `命令超时（${opts.timeoutSec}s），已终止: ${cmd[0]}`)
        child.kill()
        done("")
      }, (opts.timeoutSec ?? 30) * 1000)
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d))
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d))
      child.on("error", (e) => {
        clearTimeout(timer)
        log("agent", `命令失败: ${cmd[0]} err=${e.message}`)
        done("")
      })
      child.on("close", () => {
        clearTimeout(timer)
        if (!out && err) log("agent", `命令无 stdout，stderr: ${err.slice(0, 300)}`)
        done(out)
      })
    } catch (e) {
      log("agent", `命令失败: ${cmd[0]} err=${String(e)}`)
      done("")
    }
  })
