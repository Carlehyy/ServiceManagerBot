/** /autofix（对拍 handlers._parse_autofix_args / handle_autofix）：后台跑 scripts/auto_fix.ps1，逐行转发 @@PROGRESS@@。 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { createInterface } from "node:readline"
import path from "node:path"
import { log } from "../logger.js"
import { kbReply, type BotDeps, type HandlerInput, type HandlerResult } from "./context.js"
import { replyTarget } from "../session/keys.js"
import { pyRegex } from "../pyre.js"

export function parseAutofixArgs(question: string): [string[], string] {
  const text = question.replace(pyRegex("^/autofix\\b|^/自动修复\\b", "i"), "").trim()
  if (/--login|登录/i.test(text)) return [["-LoginOnly"], "（一次性登录）"]
  const args: string[] = []
  const notes: string[] = []
  if (/--dry-run|-whatif|干跑/i.test(text)) { args.push("-WhatIf"); notes.push("干跑") }
  if (/--no-mr|不提MR/i.test(text)) { args.push("-NoMR"); notes.push("不提MR") }
  if (/--no-write|不回写/i.test(text)) { args.push("-NoWrite"); notes.push("不回写") }
  const nums = text.split(/\s+/).filter((t) => /^\d+$/.test(t))
  const row = /--row[=\s]+(\d+)/.exec(text)
  let rest = nums
  if (row) {
    args.push("-Row", row[1]!)
    notes.push(`仅行 ${row[1]}`)
    rest = nums.filter((n) => n !== row[1])
  }
  if (rest.length) { args.push("-MaxItems", rest[0]!); notes.push(`最多 ${rest[0]} 条`) }
  return [args, notes.length ? `（${notes.join("，")}）` : ""]
}

/** 解析一行进度协议；非进度行返回 null。 */
export function parseProgressLine(line: string): { msg: string } | null {
  const t = line.trim()
  if (!t.startsWith("@@PROGRESS@@")) return null
  try {
    const p = JSON.parse(t.slice("@@PROGRESS@@".length)) as { msg?: string }
    return { msg: String(p.msg ?? "") }
  } catch {
    return null
  }
}

export type Spawner = (cmd: string, args: string[], cwd: string) => ChildProcess

export class AutofixService {
  private proc: ChildProcess | null = null

  constructor(private readonly d: BotDeps, private readonly spawner: Spawner = (c, a, cwd) => spawn(c, a, { cwd, windowsHide: true })) {}

  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null
  }

  scriptPath(): string {
    return path.join(this.d.baseDir, "scripts", "auto_fix.ps1")
  }

  /** 返回 [立即回复, 后台完成 Promise]；进度消息经 messenger 发回发起会话。 */
  start(h: HandlerInput): { reply: HandlerResult; done: Promise<number | null> } {
    const script = this.scriptPath()
    if (!existsSync(script)) return { reply: kbReply(`auto_fix.ps1 不存在: ${script}`), done: Promise.resolve(null) }
    if (this.running) return { reply: kbReply("自动修复已在进行中，请等待本轮完成（每条处理完都会实时汇报）"), done: Promise.resolve(null) }
    const to = replyTarget(h.chatKey, h.sender)
    const [extra, note] = parseAutofixArgs(h.question)
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
      "-RepoDir", String(this.d.live("source_repo", "")), "-Codeagent", String(this.d.live("codeagent", "")),
      "-CaCert", String(this.d.live("codeagent_ca_cert", "")), ...extra]
    const proc = this.spawner("powershell", args, this.d.baseDir)
    this.proc = proc
    let sentAny = false
    const sends: Promise<unknown>[] = []
    const done = new Promise<number | null>((resolve) => {
      if (proc.stdout) {
        createInterface({ input: proc.stdout }).on("line", (line) => {
          if (!line.trim()) return
          const p = parseProgressLine(line)
          if (p?.msg) {
            sentAny = true
            sends.push(this.d.messenger.sendText(p.msg, to))
          } else if (!p) log("autofix", line.trim())
        })
      }
      proc.on("error", (e) => {
        log("autofix", `执行异常: ${e.message}`)
        sends.push(this.d.messenger.sendText(`⚠️ 自动修复异常: ${e.message}`, to))
        this.proc = null
        void Promise.all(sends).then(() => resolve(null))
      })
      proc.on("close", (code) => {
        const tail = `自动修复进程退出（code=${code}）`
        log("autofix", tail)
        if (code !== 0 && !sentAny) sends.push(this.d.messenger.sendText(`⚠️ ${tail}，详见日志 %TEMP%\\ea_autofix\\ 下 run_*.log`, to))
        this.proc = null
        void Promise.all(sends).then(() => resolve(code))
      })
    })
    return {
      reply: kbReply(`🚀 自动修复流水线已启动${note}：按行号顺序处理反馈表中「状态空 + L 列空」的问题，每条完成立即汇报（bug→修复+提MR+回写L列；非bug→跳过修复只回写结论）。\n`
        + "浏览器全程在后台无窗口运行，不会弹窗；源码仓需干净并停在目标基线分支。\n首次使用或登录过期时，发送 /autofix --login 扫码登录一次即可。"),
      done,
    }
  }
}
