import type { Operation } from "./computers.js"
import type { ComputerResult } from "../agent/acp/computer.js"

export const repairLimit = 2

// Resolve a fixed list in the same shell and PATH as the task. Don't print
// the environment or execute the programs just to check their availability.
export function environmentProbe(os: string) {
  if (os === "windows")
    return "Write-Output 'PowerShell'; Get-Command -Name Compress-Archive,Expand-Archive,Import-Csv,Export-Csv,tar,python,py,7z -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name"
  return "printf 'sh:'; for x in df du zip unzip ditto tar gzip python3 node iconv file awk sed find sort jq; do if command -v \"$x\" >/dev/null 2>&1; then printf ' %s' \"$x\"; fi; done; printf '\\n'"
}

// Never replay a command. A narrow startup failure permits the model to
// propose a different step. Even a missing tool can follow a partial write.
function commandFailure(command: string, code: number, output: string) {
  if (/permission denied|operation not permitted|access (?:is )?denied|权限|拒绝访问|未授权/i.test(output)) return
  const invocation = command.trim().replace(/^cd +[^;&|<>$`]+? *&& */i, "")
  if (/[;&|<>`]|\$\(/.test(invocation)) return
  if (/^(?:[\w./-]+\/)?find(?: |$)/i.test(invocation) && / -(?:delete|exec|ok|fprint|fls)/i.test(invocation)) return
  if ((code === 127 && /not found|no such file or directory|找不到|没有那个文件/i.test(output)) ||
      (code === 126 && /cannot execute: no such file or directory/i.test(output)) ||
      (code === 1 && /CommandNotFoundException/.test(output)))
    return "工具或启动程序不可用，请换用其他工具或系统自带的版本。"
  if (!/^(?:[\w./-]+\/)?(?:df|du|zip|unzip|ditto|tar|gzip|iconv|file|awk|sed|find|sort|jq|ls|stat|grep|date|head|tail|wc)(?: |$)/i.test(invocation)) return
  if (/\b(?:illegal|invalid|unrecognized|unknown|unsupported|bad) (?:option|flag)\b|无效选项|不支持的选项/i.test(output))
    return "工具选项不兼容，改路径无法解决。若报错选项不在原命令里，请换用其他工具或语言标准库。"
  if (/^(?:[\w./-]+\/)?(?:file|ls|stat|grep|head|tail|wc)(?: |$)/i.test(invocation) &&
      /no such file or directory|没有那个文件/i.test(output))
    return "读取路径不存在，请重新核对目录和文件名。"
}

export function diagnose(action: Operation, result: ComputerResult, attempts: number) {
  if (result.state === "running") return
  if (result.truncated) return { retry: false, reason: "输出不完整，无法核实结果。" }
  if (result.state === "succeeded" && (action.op !== "command" || result.code === 0)) return
  let reason: string | undefined
  if (action.op === "command" && result.state === "failed" && result.code && result.code > 0)
    reason = commandFailure(action.command, result.code, result.output ?? "")
  if ((action.op === "list" || action.op === "read") && result.state === "denied" &&
      result.output === "找不到指定文件或目录。")
    reason = "指定路径不存在，请按实际目录重新定位。"
  if (!reason)
    return { retry: false, reason: result.state === "denied" ? "访问受限，请核对权限或路径。" : "无法确认能安全继续，请核对执行结果。" }
  if (attempts >= repairLimit) return { retry: false, reason: "已达到自动修正次数上限。" }
  return { retry: true, reason }
}
