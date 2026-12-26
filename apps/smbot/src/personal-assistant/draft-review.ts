import { reportPlaceholder, lineDraft } from "./writing.js"

// Narrow, deterministic review for plain, single-line labelled summaries.
// No open-ended rewrite. Move a whole field only when every line is known,
// unique, self-contained, and the preferred lead field actually exists.
export function reviewDraft(text: string, lead: "risk" | "conclusion" | undefined) {
  if (!lead || /[\r`|]|如上|如前|上述|下述|如下|上一项|下一项|见下|见上|同上|前者|后者|首先|其次|最后/u.test(text))
    return
  const lines = text.split("\n")
  if (lines.length < 2 || lines.length > 8) return
  const fields = lines.map((line) => /^(风险|进展|结论|依据|影响|下一步|待确认|恢复时间)[：:]\s*\S/u.exec(line)?.[1])
  if (fields.some((field) => !field) || new Set(fields).size !== fields.length) return
  const index = fields.indexOf(lead === "risk" ? "风险" : "结论")
  if (index < 0) return
  const value = lines[index]!.replace(/^[^：:]+[：:]\s*/u, "")
  if (reportPlaceholder(value)) return
  if (index === 0) return { text, status: "aligned" as const }
  lines.unshift(...lines.splice(index, 1))
  return { text: lines.join("\n"), status: "reordered" as const }
}

// Only for text-only deliveries. Keep the entire response when removing
// formatting would also remove a caveat, a second option or a status update.
export function limitedDraft(request: string, text: string) {
  if (lineDraft(request) && text.includes("\n\n")) {
    const compact = text.replace(/\n{2,}/gu, "\n")
    const fields = compact.split("\n")
    if (
      fields.length === 3 &&
      /(?:^|[^0-9十])(?:三|3)行/u.test(request) &&
      ["进展", "结论", "风险"].every((field) => fields.some((line) => line.startsWith(field))) &&
      reviewDraft(compact, "conclusion")
    )
      return compact
  }
  const limits = [...request.matchAll(/(?:不超过|限|控制在)\s*(\d{1,4})\s*字|(\d{1,4})\s*字以内/gu)]
  if (limits.length !== 1 || /解释|说明|保留|照抄|原样|引号|字数|操作记录|执行情况|发送|提交|委派|写入/u.test(request))
    return text
  const limit = Number(limits[0]![1] ?? limits[0]![2])
  if (limit < 1 || [...text].length <= limit) return text
  const wrapped =
    /^(?:建议表述[：:]\s*)?\*\*(?:“([^“”\r\n]+)”|"([^"\r\n]+)")\*\*(?:（(?:约)?\d+字(?:，含标点)?(?:，未超\d+字限)?）)?(?:\n+仅在本会话提供(?:建议|文案|概括)，未执行任何工单操作。)?$/u.exec(
      text.trim(),
    )
  const body = wrapped?.[1] ?? wrapped?.[2]
  return body && body.trim() && [...body].length <= limit ? body : text
}
