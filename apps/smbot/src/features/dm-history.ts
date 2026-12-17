/**
 * 私聊「本人最近 N 轮对话」：来源是 records/chat.jsonl（用户发来的消息）与 records/questions.jsonl（机器人回复）。
 * Pi 会话内容只在进程内存里，重启就丢；这里从落盘记录里重建，注入 prompt 与路由上下文。
 *
 * 隔离：只认「chatKey 与当前私聊完全一致，且 sender 就是该私聊的工号」的记录，绝不跨人、不读群消息。
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs"
import { isDmKey, normalizeId, personIdFromKey } from "../session/keys.js"
import type { RecordPaths } from "./records.js"
import { sanitizeOutbound } from "./outbound-filter.js"

export interface DmHistoryOptions {
  /** 当前这条消息的 msgId（已先落盘，需要排除）。 */
  excludeMsgId?: string
  /** 当前合并后的问题文本；内容被它包含的消息一并排除（3 秒合并窗口里的前几条）。 */
  excludeText?: string
  /** 最多带几轮（以用户消息条数计）。 */
  maxTurns?: number
  /** 总字数上限，超出从最旧的开始丢。 */
  maxChars?: number
  /** 只带多久以内的记录（秒）。 */
  maxAgeSec?: number
  /**
   * 严格轨授权指纹过滤（入站治理）：提供时只注入带同一 grant.fingerprint 标记的记录——
   * 缺标记（legacy/旧版本）或异指纹（政策改版/换角色，含同秒改版）的旧记录一律不注入
   * （仅供后台查看）。不提供时保持既有不过滤行为（legacy）。
   */
  grantFingerprint?: string
  /** 单条用户消息 / 机器人回复的截断长度。 */
  msgClip?: number
  answerClip?: number
  /** 毫秒时间戳，测试可注入。 */
  now?: number
  /** 需要从回复里抹掉的内部路径根。 */
  redactRoots?: string[]
}

export const DM_HISTORY_DEFAULTS = { maxTurns: 6, maxChars: 1600, maxAgeSec: 24 * 3600, msgClip: 200, answerClip: 160 } as const

interface Ev { ts: string; role: "user" | "bot"; text: string }

/** 只读文件尾部，记录文件会越来越大，不必整读。 */
function tailLines(file: string, maxBytes = 256 * 1024): string[] {
  if (!existsSync(file)) return []
  let fd = -1
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8").split(/\r?\n/)
    if (start > 0) lines.shift() // 首行可能被截断
    return lines.filter((l) => l.trim())
  } catch {
    return []
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch { /* 忽略 */ }
  }
}

function parseJsonl(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const l of lines) {
    try {
      const v = JSON.parse(l) as unknown
      if (v && typeof v === "object") out.push(v as Record<string, unknown>)
    } catch { /* 跳过坏行 */ }
  }
  return out
}

function clipText(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n) + "…" : t
}

function tsMs(ts: string): number {
  const v = Date.parse(ts.replace(" ", "T"))
  return Number.isFinite(v) ? v : 0
}

/** 返回可直接拼进 prompt 的文本；非私聊、无记录、读取失败都返回空串。 */
export function recentDmHistory(files: RecordPaths | undefined, chatKey: string, opts: DmHistoryOptions = {}): string {
  if (!files || !isDmKey(chatKey)) return ""
  const person = personIdFromKey(chatKey)
  if (!person) return ""
  const o = { ...DM_HISTORY_DEFAULTS, ...opts }
  const now = o.now ?? Date.now()
  const mine = (r: Record<string, unknown>): boolean =>
    String(r.chatKey ?? "") === chatKey && normalizeId(String(r.sender ?? "")) === person
  const fresh = (ts: string): boolean => {
    const t = tsMs(ts)
    return !t || now - t <= o.maxAgeSec * 1000
  }
  const curText = String(o.excludeText ?? "")
  // 授权指纹过滤（严格轨）：只注入带同一指纹标记的记录；缺标记/异指纹一律不注入（后台查看不受影响）。
  const grantOk = (r: Record<string, unknown>): boolean => {
    if (o.grantFingerprint === undefined) return true
    const g = r.grant as { fingerprint?: unknown } | undefined
    return typeof g?.fingerprint === "string" && g.fingerprint === o.grantFingerprint
  }
  const evs: Ev[] = []
  for (const r of parseJsonl(tailLines(files.chat))) {
    if (!mine(r) || !grantOk(r)) continue
    const ts = String(r.ts ?? "")
    const content = String(r.content ?? "").trim()
    if (!content || !fresh(ts)) continue
    if (o.excludeMsgId && String(r.msgId ?? "") === o.excludeMsgId) continue
    if (curText && curText.includes(content)) continue
    evs.push({ ts, role: "user", text: clipText(content, o.msgClip) })
  }
  for (const r of parseJsonl(tailLines(files.questions))) {
    if (!mine(r) || !grantOk(r)) continue
    const ts = String(r.ts ?? "")
    const answer = String(r.answer ?? "").trim()
    if (!answer || !fresh(ts)) continue
    const safe = sanitizeOutbound(answer, { roots: o.redactRoots }).text
    evs.push({ ts, role: "bot", text: clipText(safe, o.answerClip) })
  }
  if (!evs.length) return ""
  // 同一秒内用户消息排在机器人回复前；Array.sort 稳定。
  evs.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.role === b.role ? 0 : a.role === "user" ? -1 : 1))
  let userSeen = 0
  let from = 0
  for (let i = evs.length - 1; i >= 0; i -= 1) {
    if (evs[i]!.role === "user") {
      userSeen += 1
      if (userSeen >= o.maxTurns) { from = i; break }
    }
  }
  const lines = evs.slice(from).map((e) => `[${e.ts.slice(11, 16) || "--:--"}] ${e.role === "user" ? "用户" : "我(服务经理智能团队)"}：${e.text}`)
  let total = lines.reduce((n, l) => n + l.length + 1, 0)
  while (lines.length > 1 && total > o.maxChars) total -= (lines.shift() as string).length + 1
  return ["【你与该用户的私聊最近记录（仅限本人，按时间先后，可用于回答「我刚才说了什么 / 你刚才回复了什么」）】", ...lines, "【私聊记录结束】"].join("\n")
}
