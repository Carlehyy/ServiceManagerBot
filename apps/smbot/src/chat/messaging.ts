
/** WS 推送解析、@ 识别、超长分片。 */

export interface ParsedInbound {
  sender: string
  groupId: string
  text: string
  msgId: string
  quoted_content: string
  senderName: string
}

export function splitMessage(text: string, limit = 1200): string[] {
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
      chunks.push(line.slice(0, limit))
      line = line.slice(limit)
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

function cleanAcct(a: string): string {
  return (a || "").replaceAll("sip:", "").replaceAll("@hw2014", "")
}

export function parseWsMessage(msg: Record<string, unknown>): ParsedInbound | null {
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
  const groupId = String(raw.groupId || "")
  const msgId = String(raw.msgId || raw.clientMsgId || "")
  const senderName = String(raw.userName || raw.userNameZh || raw.nameZH || raw.cnName || raw.displayName || sender)
  return { sender, groupId, text, msgId, quoted_content: quotedContent, senderName }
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
