/**
 * 单文件 EXE 入口。
 *
 * SEA 环境里没有 `__filename` / `require.main`，所以入口只做一件事：把参数交给 CLI，
 * 用退出码表达结果。`process.exitCode` 而不是 `process.exit()`：常驻命令要等所有句柄关闭，
 * 直接退出会丢掉尚未落盘的日志。
 */
import { replyProbe, watchTask } from "./watchdog.js"
import { guardTask } from "./turn-guard.js"
import { killProcessTree } from "./streams.js"
import { managedScript, supervise, supervised } from "./posix-supervisor.js"
import { daemonHome } from "./paths.js"
import { harnessOptions, reconcileHarness } from "./live/install.js"
import { reconcileTerminal } from "./live/zcode-install.js"
import { prepareLive } from "./live/prepare.js"
import { bridgeDesktop } from "./codex-bridge.js"
import { runCli, runTaskHost } from "./cli.js"

async function main(): Promise<void> {
  if (process.argv[2] === "task-guard" && process.argv.length === 3) return guardTask(killProcessTree)
  if (process.argv[2] === "task-watch" && process.argv.length === 3) return watchTask()
  if (process.argv[2] === "task-host" && process.argv.length === 3) {
    process.on("message", replyProbe)
    try { return await runTaskHost() } finally { process.off("message",replyProbe) }
  }
  if (supervised()) { process.on("message", replyProbe); process.channel?.unref() }
  if (process.platform === "darwin" && process.argv[2] === "zcode-sync") {
    const action = process.argv[3]
    if (action !== "install" && action !== "remove" && action !== "auto") throw Error("zcode-sync install | remove")
    try {
      const result = reconcileTerminal(action)
      console.log(result)
      if (action !== "auto" && (result === "unsupported" || result === "conflict")) process.exitCode = 1
    } catch {
      console.error("ZCode 终端组件操作失败，保留原有接入方式")
      process.exitCode = 1
    }
    return
  }
  if (process.platform === "darwin" && process.argv[2] === "desktop-sync") {
    const action = process.argv[3]
    if (action === "prepare") return prepareLive()
    if (action !== "install" && action !== "remove") throw Error("desktop-sync 需要 install、remove 或 prepare")
    const opts = harnessOptions(daemonHome(), process.env)
    if (!opts) throw Error("请先安装并打开一次 DeepSeek Harness")
    const status = await reconcileHarness(opts, action).catch(() => { throw Error("DeepSeek 桌面插件操作失败") })
    if (status === "waiting") throw Error("请完全退出 DeepSeek Harness 后再操作")
    if (status === "conflict" || status === "disabled") throw Error("保留已有插件或停用设置")
    console.log("DeepSeek 桌面同步组件 " + status)
    return
  }
  if (process.platform === "darwin" && process.argv[2] === "codex-bridge") return bridgeDesktop(process.argv.slice(3))
  if (process.argv[2] === "run" && process.argv.length === 3 && managedScript(daemonHome()) && !supervised())
    return supervise(process.argv[1]!)
  process.exitCode = await runCli(process.argv.slice(2))
}

main().catch((error: unknown) => {
  process.stderr.write(`Daemon 启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
