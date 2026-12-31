import { oneLine, secondLink } from "../reply-contracts.js"
import { discrepancies } from "../list-counts.js"

const partial =
  /(?:前|最多列|随机选|限选|仅取|只取)\s*[一二两三四五六七八九十\d]+|举例|代表|示例|样例|省略|节选|节录|部分|仅列|只列|挑出|分页|筛选|排名|总人数|其余|未列|如下几|例如|小计|包括但不限|至少|至多|超过|约有|剩余|未展示|分别选|抽取|摘录|…|\.{3}/
const assertion =
  /^(\s*(?:#{1,6}\s+)?(?:目前|当前|以上|以下|清单|列表|风险|行动)?\s*(?:共有?|共计|合计|总计|总共|一共)\s*)(\d{1,4})(\s*(?:项|种|个|条|款|名)[\p{L}\s：:，,。]{0,25})$/u

// Analysis can flag a suspicious number. Changing an answer requires stronger
// evidence: an explicit heading over an unambiguous, complete enumeration.
function totals(q: string, draft: string, previous?: string) {
  if (
    /(?:不要|无需|不必).{0,6}(?:更正|重算|修改|校正)|(?:指定|固定|保留).{0,10}(?:数字|数量|总数)/.test(q) ||
    partial.test(q) ||
    partial.test(draft) ||
    /(?:原文|照抄|引用|翻译|模拟|示范|测试数据|错误示范)/.test(q)
  )
    return draft
  if (/\r(?!\n)/.test(draft) || (draft.includes("\r\n") && /(?<!\r)\n/.test(draft))) return draft
  const failures = discrepancies(draft)
  if (failures?.length) {
    const lines = draft.split(/\r?\n/)
    for (const { start, actual, claim } of failures) {
      const line = lines[start]!
      const m = line.length <= 160 && assertion.exec(line)
      if (
        !m ||
        Number(m[2]) !== claim ||
        /但|而|其中|仅|选|展示|每|以外|除|另有|包含|已完成|代表/.test(m[3]!)
      )
        continue
      lines[start] = m[1] + String(actual) + m[3]
    }
    return lines.join(draft.includes("\r\n") ? "\r\n" : "\n")
  }
  if (
    previous &&
    previous.length <= 64_000 &&
    /(?:更正|纠正|数错|重算|算错)/.test(q) &&
    !partial.test(previous) &&
    /^(?:更正[：:]?)?(?:共|合计|实际有)\s*\d+\s*项[。.]?$/.test(draft)
  ) {
    const old = discrepancies(previous)
    if (
      old?.length === 1 &&
      !old[0]!.section &&
      assertion.test(previous.split(/\r?\n/)[old[0]!.start] ?? "") &&
      Number(draft.match(/\d+/)?.[0]) === old[0]!.actual
    )
      return "原报 " + old[0]!.claim + " 项，更正为 " + old[0]!.actual + " 项。"
  }
  return draft
}

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
function fields(q: string, text: string, previous?: string) {
  if (!/uuid/i.test(q) || /(?:无需|不用|不要|不必|不再|禁止|大写)/.test(q)) return text
  const parts = text.split("|")
  const id = parts[1]
  if (!parts[0] || !id || !uuid.test(id)) return text
  if (parts.length === 2 && /小写\s*uuid\s*v4/i.test(q) && id[14] === "4" && /[89ab]/i.test(id[19]!))
    return parts[0] + "|" + id.toLowerCase()
  if (
    parts.length !== 3 ||
    !/末尾.{0,24}竖线.{0,24}12\s*位小写十六进制/.test(q) ||
    !/^[a-f\d]{12}$/i.test(parts[2]!)
  )
    return text
  if (/(?:保留原\s*uuid|原\s*uuid\s*(?:必须)?保留)/i.test(q)) {
    const prior = previous?.split("|")
    const retained = prior?.[1]
    if (
      !retained ||
      !uuid.test(retained) ||
      prior[0] !== parts[0] ||
      retained.toLowerCase() !== id.toLowerCase()
    )
      return text
    parts[1] = retained
  }
  parts[2] = parts[2]!.toLowerCase()
  return parts.join("|")
}

// Remove presentation syntax only if the substantive body fits. Never
// truncate claims, identifiers or separately labelled evidence to meet a cap.
function conciseBody(q: string, draft: string) {
  if (!q.includes("正文") || /保留.*标签|必须.*正文[:：]|原样|不要合并|不可合并|保留句号/.test(q))
    return draft
  const bounds = [...q.matchAll(/(?:不超过|最多|限|至多)\s*(\d{1,4})\s*字|(\d{1,4})\s*字以内/g)]
  if (bounds.length !== 1) return draft
  const limit = Number(bounds[0]![1] ?? bounds[0]![2])
  const match = /^([^\r\n]+)(\r?\n依据[：:][\s\S]+)?$/.exec(draft)
  if (!match || !limit) return draft
  const body = match[1]!.replace(/^正文[:：]\s*/, "")
  if (!body || [...body].length > limit || /[|<>[\]』「」“”]/.test(body)) return draft
  const one = /(?:只写|只要|只用|仅写|仅用|限|用)(?:一|1)句/.test(q)
  const sentence = one && /^[^。！？!?]+。[^。！？!?]+。$/u.test(body) ? body.replace("。", "，") : body
  if ([...match[1]!].length <= limit && body === sentence) return draft
  return sentence + (match[2] ?? "")
}

const singleLink = /^\[[^\]\r\n]{1,180}\]\([^\r\n)]+\)$/
export function employeeReply(request: string, draft: string, previous?: string) {
  if (draft.length > 64_000 || request.length > 32_000 || /~~~|\x60|^\s*>/m.test(draft)) return draft
  const q = request.normalize("NFKC")
  if (/(?:原样|逐字|保留原文|不要调整|不要修改|一字不改|不做改动|保持原格式)|^\s*>/m.test(q)) return draft
  const reply = conciseBody(q, totals(q, draft, previous))
  if (/(?:不要|不用|无需|不必|禁止)(?:再)?(?:只|仅)|保留换行|保留空行/.test(q)) return reply
  const lines = reply
    .split(/\r\n?|\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (secondLink.test(q) && !/第[二2]行.{0,12}(?:不|禁止|无需|别)/.test(q)) {
    if (lines.length === 2 && !singleLink.test(lines[0]!)) {
      const link = /(?:只|仅)(?:放|写|保留|输出|是|含)/.test(q)
        ? lines[1]!.replace(/^(?:下载链接|链接|下载地址)[：:]\s*/, "")
        : lines[1]!
      if (singleLink.test(link)) return lines[0] + "\n" + link
    }
    return reply
  }
  if (
    !oneLine.test(q) ||
    !lines.length ||
    lines.length > 8 ||
    /^(?: {4}|\t|\s*(?:\||[-*+]\s|\d+[.)、]|#\s|依据[：:]))/m.test(reply)
  )
    return reply
  if (lines.length === 2 && singleLink.test(lines[1]!)) {
    if (/(?:下载|链接|link)/i.test(q) && /^(?:下载(?:地址|链接)?|链接|文件)(?:如下)?[：:]?$/.test(lines[0]!))
      return lines[1]!
    // Remove only a standalone leftover from the same conversation. Never
    // remove a new deliverable or an explanation with a link inside it.
    const stale = previous?.split(/\r?\n/).some((line) => line.trim() === lines[1])
    if (stale && !/(?:链接|下载|地址|link)/i.test(q)) return fields(q, lines[0]!, previous)
  }
  return fields(q, lines.join(" "), previous)
}
