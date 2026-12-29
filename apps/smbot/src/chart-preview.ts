// Shared by both chat lists. Previews may be single-line prefixes of a
// fenced block, so neither a closing fence nor a complete JSON object is required.
const chartNames = new Map([
  ["bar", "柱状图"], ["line", "折线图"], ["area", "面积图"], ["pie", "饼图"],
  ["donut", "环形图"], ["progress", "进度图"], ["metric", "指标卡"],
])
const diagramNames = new Map([
  ["graph", "流程图"], ["flowchart", "流程图"], ["sequencediagram", "时序图"],
  ["classdiagram", "类图"], ["statediagram", "状态图"], ["erdiagram", "实体关系图"],
])

function describe(language: string, header: string) {
  if (language.toLowerCase() === "mermaid")
    return diagramNames.get(header.trimStart().match(/^\w+/)?.[0]?.toLowerCase() ?? "") ?? "图表"
  const type = header.match(/"type"\s*:\s*"([a-z]+)"/)?.[1]
  const name = chartNames.get(type ?? "") ?? "图表"
  // Decode only a complete title, including any escaped quotes. Never
  // display partial field values, point arrays or arbitrary metadata.
  const title = header.match(/"title"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1]
  if (!title) return name
  try {
    const value = (JSON.parse(title) as string).replace(/\s+/g, " ").trim()
    return value && value !== name ? name + " · " + value : name
  } catch { return name }
}

// A search excerpt can begin *inside* a chart. Scan from the original
// start of the message, but emit only the requested window.
export function chartPreview(text: string, start = 0) {
  const open = /(?<![`~])(`{3,}|~{3,})[ \t]*(smbot-chart|mermaid)(?=[\s{]|$)/gi
  let result = start ? "…" : ""
  let cursor = start
  for (let match; (match = open.exec(text));) {
    const fence = match[1]!
    const body = open.lastIndex
    let close = text.indexOf(fence, body)
    // A numeric chart can itself contain backticks in a JSON string.
    // After line folding its real closing fence follows the final brace.
    if (match[2]!.toLowerCase() === "smbot-chart") {
      while (close >= 0) {
        let before = close - 1
        while (before >= body && /[ \t]/.test(text[before]!)) before--
        if (before < body || /[}\r\n]/.test(text[before]!)) break
        close = text.indexOf(fence, close + fence.length)
      }
    }
    open.lastIndex = close < 0 ? text.length : close + fence.length
    if (open.lastIndex <= start) continue
    if (match.index < start) result = ""
    result += text.slice(cursor, match.index) + describe(match[2]!, text.slice(body, Math.min(open.lastIndex, body + 256)))
    cursor = open.lastIndex
  }
  // The 100/256 character cut may even split the next language tag.
  const tail = text.slice(cursor).replace(/(?<![`~])(?:`{3,}|~{3,})[ \t]*([a-z-]{1,10})$/i, (raw, part: string) =>
    ["smbot-chart", "mermaid"].some(lang => lang.startsWith(part.toLowerCase())) ? "" : raw)
  return result + tail
}
