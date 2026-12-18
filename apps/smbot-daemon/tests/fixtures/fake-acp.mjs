/**
 * 假 ACP agent：只按行回显，用来验证 Daemon 的字节/行级搬运，不实现任何 ACP 语义。
 *
 * 指令：
 *   <任意文本>   → 回 `echo:<文本>`
 *   exit:<code>  → 以指定退出码退出
 *   partial      → 写一个没有换行结尾的残行（Daemon 必须丢弃）
 *   big          → 写一行超过 1 MiB 的内容（Daemon 必须回 frame_too_large）
 *   stderr       → 往 stderr 写 1234 字节（Daemon 只累计字节数）
 *   child        → 派生一个 60s 的孙进程，并在 stdout 报告 `child:<pid>`
 *   end          → 写 `bye` 后正常退出
 */
import { spawn } from "node:child_process"

const children = []
let buffer = ""

process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  let index = buffer.indexOf("\n")
  while (index >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    handle(line)
    index = buffer.indexOf("\n")
  }
})
process.stdin.on("end", () => {
  process.exit(0)
})

function handle(line) {
  if (line.startsWith("exit:")) {
    process.exit(Number(line.slice(5)))
    return
  }
  if (line === "partial") {
    process.stdout.write("incomplete")
    return
  }
  if (line === "partial-exit") {
    // 没有换行结尾就退出：Daemon 必须丢弃这段残行。
    process.stdout.write("incomplete")
    process.exit(0)
    return
  }
  if (line === "big") {
    // 先派生一个孙进程并报告 pid，再写超长行：Daemon 必须结束整棵树。
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true })
    children.push(child)
    process.stdout.write(`child:${child.pid}\n`)
    process.stdout.write(`${"x".repeat(1024 * 1024 + 10)}\n`)
    return
  }
  if (line === "stderr") {
    process.stderr.write("y".repeat(1234))
    return
  }
  if (line === "child") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true })
    children.push(child)
    process.stdout.write(`child:${child.pid}\n`)
    return
  }
  if (line === "end") {
    process.stdout.write("bye\n")
    process.exit(0)
    return
  }
  process.stdout.write(`echo:${line}\n`)
}

process.on("exit", () => {
  for (const child of children) {
    try {
      child.kill("SIGKILL")
    } catch {
      // 尽力而为。
    }
  }
})
