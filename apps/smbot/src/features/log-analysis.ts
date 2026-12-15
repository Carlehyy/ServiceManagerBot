/** 日志分析（对拍 handlers.handle_log_analysis + wsbot 两步合并）：zip 解压后把路径交给 agent；TTL 内追问续同一会话。 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { unzipSync } from "fflate"
import { assertInside } from "../paths.js"
import { log } from "../logger.js"
import { acpFailure, answerTimeout, infoRedline, kbReply, outboundHint, roleOf, type BotDeps, type HandlerInput, type HandlerResult } from "./context.js"
import { pyRegex } from "../pyre.js"

const CMD_RE = pyRegex("^/(日志分析|log)\\b", "i")

/** 解压到临时目录（防 zip-slip）；写盘延迟时短重试 3 次。失败返回 ""。 */
export async function extractZip(zipPath: string, opts: { retries?: number; waitMs?: number; root?: string } = {}): Promise<string> {
  const retries = opts.retries ?? 3
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const dir = mkdtempSync(path.join(opts.root ?? tmpdir(), "log_analysis_"))
      const files = unzipSync(new Uint8Array(readFileSync(zipPath)))
      for (const [name, data] of Object.entries(files)) {
        const target = path.resolve(dir, name)
        assertInside(dir, target)
        if (name.endsWith("/")) {
          mkdirSync(target, { recursive: true })
          continue
        }
        mkdirSync(path.dirname(target), { recursive: true })
        writeFileSync(target, data)
      }
      log("日志分析", `日志包已解压: ${zipPath} → ${dir}`)
      return dir
    } catch (e) {
      log("日志分析", `解压失败(第${attempt}/${retries}次): ${String(e)}`)
      if (attempt < retries) await new Promise((r) => setTimeout(r, opts.waitMs ?? 2000))
    }
  }
  return ""
}

function dirSize(dir: string): number {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    try {
      total += e.isDirectory() ? dirSize(p) : statSync(p).size
    } catch { /* 忽略单文件失败 */ }
  }
  return total
}

/** 压缩包或解压后总大小取大者 > 阈值（默认 10MB）即为大包。 */
export function isLargeLogZip(file: string, extractDir = "", thresholdMb = 10): boolean {
  if (!file || !file.toLowerCase().endsWith(".zip")) return false
  let mb = 0
  try { mb = statSync(file).size / 1048576 } catch { /* noop */ }
  if (extractDir) {
    try { mb = Math.max(mb, dirSize(extractDir) / 1048576) } catch { /* noop */ }
  }
  return mb > thresholdMb
}

export class LogAnalysisService {
  /** /日志分析 先到、文件后到：暂存命令 5 分钟。 */
  private pendingCmd = new Map<string, { question: string; ts: number; slot?: string; stillAllowed?: () => boolean }>()

  constructor(private readonly d: BotDeps) {}

  private now(): number {
    return this.d.now ? this.d.now() : Date.now() / 1000
  }

  ttl(): number {
    return Number(this.d.live("agent_log_session_ttl_sec", 600)) || 600
  }

  key(chatKey: string): string {
    return this.d.router.key(chatKey, "log", "", this.d.live<string[]>("internal_group_ids", []))
  }

  /** 是否处于可追问的日志会话；过期则顺手清理（与 wsbot 路由②一致）。 */
  followupActive(chatKey: string): boolean {
    const k = this.key(chatKey)
    const a = this.d.agent.agent
    if (!a.hasSession(k)) return false
    if (a.sessionAge(k) < this.ttl()) return true
    a.dropSession(k)
    return false
  }

  rememberCommand(chatKey: string, question: string, stillAllowed?: () => boolean): void {
    this.pendingCmd.set(chatKey, { question, ts: this.now(), slot: stillAllowed ? this.key(chatKey) : undefined, stillAllowed })
  }

  /** 开新话题会复用槽号，未完成的两步上传不能只靠槽号判断归属。 */
  clearPendingCommand(chatKey: string): void {
    this.pendingCmd.delete(chatKey)
  }

  /** 只消费五分钟内、仍获准且位于原槽的命令。旧轨没有授权快照，保持原行为。 */
  takePendingCommand(chatKey: string): string | null {
    const p = this.pendingCmd.get(chatKey)
    if (!p) return null
    this.pendingCmd.delete(chatKey)
    if (this.now() - p.ts >= 300 || (p.stillAllowed && (!p.stillAllowed() || p.slot !== this.key(chatKey)))) return null
    return p.question
  }

  waitMessage(botName: string, imagePath: string): string {
    return isLargeLogZip(imagePath)
      ? `🤖【${botName}】识别到压缩包较大，分析需要更多时间，请耐心等待…`
      : `🤖【${botName}】日志分析需要一些时间，敬请耐心等待…`
  }

  async handle(h: HandlerInput): Promise<HandlerResult> {
    const q = h.question.trim()
    const hasCommand = CMD_RE.test(q)
    const key = this.key(h.chatKey)
    const agent = this.d.agent.agent
    let followup = false
    if (agent.hasSession(key) && agent.sessionAge(key) < this.ttl()) followup = !hasCommand
    else if (agent.hasSession(key)) agent.dropSession(key)

    const userCmd = hasCommand
      ? q.replace(pyRegex("^/(日志分析|log)\\s*", "i"), "").trim() || "请分析日志中的异常和问题根因"
      : q || "请继续分析"

    let hint = ""
    let extractDir = ""
    if (h.imagePath) {
      if (h.imagePath.toLowerCase().endsWith(".zip")) {
        extractDir = await extractZip(h.imagePath)
        hint = extractDir
          ? `用户上传了一个日志压缩包，已解压到：${extractDir}\n**重点关注 debug/ 下的 .txt 和 projects/ 下的 .jsonl。**\n`
            + "**建议优先看时间更新的文件（文件名含日期如 2026-10-27，越新越优先），旧日志（如 10-21/10-22）需要时再看。**\n"
            + "- debug/*.txt — 调试日志（关注 ERROR/WARN/异常堆栈/启动失败/鉴权）\n"
            + "- projects/*.jsonl — 会话记录（关注工具调用链、assistant 回复、last-prompt）\n"
            + "- projects/*/observability/obs.jsonl — 可观测性事件（context-prune、token 用量）\n"
            + `可以先用 Bash \`find ${extractDir} -type f\` 列出文件（含大小和修改时间），据此从最相关的文件入手分析。\n\n`
          : `用户上传了一个 zip 文件但解压失败，原始文件路径：${h.imagePath}\n请用 Read 工具尝试读取。\n\n`
      } else {
        hint = `用户上传了日志截图，文件路径：${h.imagePath}\n请用 Read 工具查看图片内容并分析。\n\n`
      }
    }
    const redline = infoRedline(this.d, h.chatKey)
    const prompt = followup
      ? this.d.prompts.get("log-analysis-followup", { user_cmd: userCmd, info_redline: redline })
      : this.d.prompts.get("log-analysis", { user_cmd: userCmd, attachment_hint: hint, info_redline: redline, outbound_hint: outboundHint(this.d, h.sender) })
    const timeout = isLargeLogZip(h.imagePath, extractDir) ? 3600 : answerTimeout(this.d) * 3
    if (!followup) agent.dropSession(key) // 新分析 = 强制新会话
    const res = await this.d.agent.askResult(prompt, key, { timeoutSec: timeout, kind: "log", requesterId: h.sender, role: roleOf(this.d, h.sender), source: h.agentSource })
    return acpFailure(h, res) ?? kbReply((res.ok ? res.text : "") || "日志分析未能完成，请稍后再试。")
  }
}
