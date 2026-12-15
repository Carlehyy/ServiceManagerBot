
import { normalizeGroupId } from "../validators.js"

/** WS 推送解析、@ 识别、超长分片。 */

/**
 * 「真实 @ 本机器人」的可信证据（内部判定标记）。
 *
 * 验收限制：本仓库的网关协议里没有真实 @ 元数据（无可证协议），文本里的 "@名字"
 * 完全可以由发送方手打冒充，不能作为触发依据。因此：
 * - 只有注入的协议验证器（MentionVerifier）能给出 verified=true；
 * - 纯文本匹配永远不产生证据（isMentioned 仅保留给 legacy 管道展示，不用于放行）；
 * - 无验证器 / 验证器无法证明时一律按「未 @」处理（fail closed）。
 * 测试可以合成内部事件（手工构造 verified 证据），但不得冒充真机协议。
 */
export interface MentionEvidence {
  verified: boolean
  /** 证据来源标识（验证器名/协议字段名），仅供审计与验收说明。 */
  source: string
  /** 附注：如 "at_all" 表示命中 @全体（含与 @机器人混合），不是定向 @。 */
  note?: string
}

/** 可注入的协议验证器：从原始网关帧验证「定向 @ 本机器人」。 */
export interface MentionVerifier {
  readonly name: string
  /**
   * 返回 null 表示无法证明（无可证协议字段），调用方按未 @ 处理。
   * @全体（含与 @机器人混合）不是定向 @，必须返回 verified=false 或 null。
   */
  verifyMention(raw: Record<string, unknown>): MentionEvidence | null
}

export interface ParsedInbound {
  sender: string
  groupId: string
  text: string
  msgId: string
  quoted_content: string
  senderName: string
  /** @ 证据：缺省=无可证协议，群消息按未 @ 静默（fail closed）。 */
  mention?: MentionEvidence
}

/** 群消息是否带有「定向 @ 本机器人」的可信证据。 */
export function hasVerifiedMention(parsed: ParsedInbound): boolean {
  return parsed.mention?.verified === true
}

/** 文本层面的 @全体 形态（仅用于静默原因分类，绝不作为触发或放行依据）。 */
const AT_ALL_RE = /@(?:所有人|全体成员|全体|all)(?![A-Za-z0-9_])/i
export function looksLikeAtAll(text: string): boolean {
  return AT_ALL_RE.test(String(text ?? ""))
}

export function splitMessage(text: string, limit = 1200, preserveSurrogates = false): string[] {
  if (!text || text.length <= limit) return text ? [text] : [""]
  const chunks: string[] = []
  let cur = ""
  // 保留换行，等价 Python splitlines(keepends=True)
  const lines = text.split(/(?<=\n)/)
  for (let line of lines) {
    while (line.length > limit) {
      if (cur) {
        chunks.push(cur.replace(/\n$/, ""))
        cur = ""
      }
      const cut = preserveSurrogates && limit > 1 && /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(line.slice(limit - 1, limit + 1))
        ? limit - 1
        : limit
      chunks.push(line.slice(0, cut))
      line = line.slice(cut)
    }
    if (cur.length + line.length > limit) {
      chunks.push(cur.replace(/\n$/, ""))
      cur = line
    } else {
      cur += line
    }
  }
  if (cur.trim()) chunks.push(cur.replace(/\n$/, ""))
  return chunks.length ? chunks : [text.slice(0, limit)]
}

export function stripBotMention(text: string, names: string[]): string {
  let out = text
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    out = out.replace(new RegExp(`@?\\s*${esc}\\s*`, "g"), "")
  }
  return out.trim()
}

export function isMentioned(text: string, names: string[]): boolean {
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (new RegExp(`@\\s*${esc}(?![A-Za-z0-9_])`).test(text)) return true
  }
  return false
}

function decodeEntities(s: string): string {
  return s
    .replaceAll("&#x27;", "'").replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'").replaceAll("&quot;", '"')
    .replaceAll("&#x2f;", "/").replaceAll("&#x2F;", "/")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "").trim()
}

/** 只剥已知的 sip: 前缀与 @hw2014 后缀（锚定首尾），绝不 replaceAll：
 *  全量替换可能把嵌入片段拼成看似有效的工号；合法性一律由 normalizePersonId 复核。 */
function cleanAcct(a: string): string {
  let out = (a || "").trim()
  if (out.toLowerCase().startsWith("sip:")) out = out.slice("sip:".length)
  if (out.toLowerCase().endsWith("@hw2014")) out = out.slice(0, -"@hw2014".length)
  return out
}

/** 群号读取：有效群号经 normalizeGroupId 严格归一；空与已知哨兵 "0" 视为私聊；
 *  不明 group 值（非空、非哨兵、非有效群号）原样保留走群路径，绝不回落为私聊。 */
function readGroupId(raw: Record<string, unknown>): string {
  const v = raw.groupId
  if (v === undefined || v === null) return ""
  const s = String(v).trim()
  if (!s || s === "0") return ""
  return normalizeGroupId(s) ?? s
}

export function parseWsMessage(
  msg: Record<string, unknown>,
  opts?: { mentionVerifier?: MentionVerifier | null },
): ParsedInbound | null {
  if (msg.type !== "weLinkMessage") return null
  if ((msg.func ?? "") !== "receiveIMMessage") return null
  const raw = (msg.data ?? {}) as Record<string, unknown>
  let text = String(raw.showText || raw.solidContent || "")
  if (!text && raw.content) {
    const content = String(raw.content)
    const cMatch = content.match(/<c[^>]*>([\s\S]*?)<\/c>/)
    const cContent = cMatch?.[1] ?? content
    const decoded = cContent
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&")
    const cd = decoded.match(/<content[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/content>/)
    text = cd?.[1] ?? decoded
  }
  text = stripTags(text)
  if (!text) return null

  let quotedContent = ""
  if (text.startsWith('{"cardContext') || text.startsWith('{"cardType')) {
    try {
      const card = JSON.parse(text) as Record<string, any>
      const replyMsg = card.cardContext?.replyMsg ?? {}
      let realText = String(replyMsg.content || replyMsg.PcContent || "")
      const preMsg = card.cardContext?.preMsg ?? {}
      let quoted = String(preMsg.content || preMsg.PcContent || "")
      if (realText) realText = stripTags(decodeEntities(realText))
      if (quoted) quoted = stripTags(decodeEntities(quoted))
      if (realText) {
        quotedContent = quoted
        text = realText
      }
    } catch {
      // 保留原始 text
    }
  }

  const sender = cleanAcct(String(raw.userAccount || raw.senderAccount || raw.sender || ""))
  const groupId = readGroupId(raw)
  const msgId = String(raw.msgId || raw.clientMsgId || "")
  const senderName = String(raw.userName || raw.userNameZh || raw.nameZH || raw.cnName || raw.displayName || sender)
  const parsed: ParsedInbound = { sender, groupId, text, msgId, quoted_content: quotedContent, senderName }
  // @ 证据只来自注入的协议验证器；文本匹配（isMentioned）不产生证据（fail closed）。
  // 当前协议未存真实 @ 元数据 → 默认无证据，群消息一律按未 @ 处理。
  const evidence = opts?.mentionVerifier ? safeVerify(opts.mentionVerifier, raw) : null
  if (evidence) parsed.mention = evidence
  return parsed
}

function safeVerify(verifier: MentionVerifier, raw: Record<string, unknown>): MentionEvidence | null {
  try {
    const ev = verifier.verifyMention(raw)
    if (!ev || typeof ev.verified !== "boolean") return null
    return { verified: ev.verified, source: String(ev.source || verifier.name), ...(ev.note ? { note: String(ev.note) } : {}) }
  } catch {
    // 验证器自身故障按无法证明处理（fail closed），不冒充证据。
    return null
  }
}

export function imageTextPart(content: string): string {
  const idx = content.indexOf("/:um_end")
  return idx >= 0 ? content.slice(idx + "/:um_end".length).trim() : content.trim()
}

export function extractQuestionText(rawText: string, content = ""): string {
  if ((content || rawText).includes("/:um_begin")) return imageTextPart(content || rawText)
  return rawText.trim()
}

/** IMAGESPAN_MSG：/:um_begin{链接|Img|大小|文件名|0|宽;高;提取码|...}/:um_end → [链接, 提取码, 文件名]。 */
export function parseImageFromContent(content: string): [string, string, string] {
  try {
    const start = content.indexOf("{")
    if (start < 0) return ["", "", ""]
    const rest = content.slice(start + 1)
    const end = rest.indexOf("}/")
    const parts = (end >= 0 ? rest.slice(0, end) : rest).split("|")
    const dims = parts.length > 5 ? parts[5]!.split(";") : []
    return [parts[0]!.trim(), dims.length > 2 ? dims[2]!.trim() : "", parts.length > 3 ? parts[3]!.trim() : "image.png"]
  } catch {
    return ["", "", ""]
  }
}
