/**
 * 单文件 EXE 入口。
 *
 * SEA 环境里没有 `__filename` / `require.main`，所以入口只做一件事：把参数交给 CLI，
 * 用退出码表达结果。`process.exitCode` 而不是 `process.exit()`：常驻命令要等所有句柄关闭，
 * 直接退出会丢掉尚未落盘的日志。
 */
import { runCli } from "./cli.js"

async function main(): Promise<void> {
  process.exitCode = await runCli(process.argv.slice(2))
}

main().catch((error: unknown) => {
  process.stderr.write(`Daemon 启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
