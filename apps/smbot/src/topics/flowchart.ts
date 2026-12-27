import type { Content } from "./types.js"

// Use the same detection for stored articles, new feeds and the reader. Code
// highlighters can split a single statement into many text and <br> nodes.
export function codeText(nodes: Content[]): string {
  return nodes.map((n) => (typeof n === "string" ? n : n.tag === "br" ? "\n" : codeText(n.nodes ?? []))).join("")
}

export function isFlowchart(text: string) {
  return /^(?:%%[^\n]*\n\s*)*(?:graph|flowchart)\s+(?:TD|TB|LR|RL|BT)\s*(?:;|\n)/i.test(text)
}

export const maxDiagramLength = 12000

// Plain-text feeds may use Markdown fences. Only split standalone blocks,
// leaving inline mentions, code samples and unfinished fences untouched.
export function fencedCharts(node: Content): Content[] {
  if (typeof node !== "string" || !node.includes("```")) return [node]
  const parts: Content[] = []
  let offset = 0
  for (const match of node.matchAll(/^[ \t]*`{3}mermaid[ \t]*\r?\n([\s\S]*?)^[ \t]*`{3}[ \t]*$/gim)) {
    const text = match[1]!.trim()
    if (!isFlowchart(text)) continue
    if (match.index > offset) parts.push(node.slice(offset, match.index))
    parts.push({ tag: "pre", nodes: [text] })
    offset = match.index + match[0].length
  }
  if (offset < node.length) parts.push(node.slice(offset))
  return parts
}
