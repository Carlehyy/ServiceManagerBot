import { parseMermaid, renderMermaidSVG } from 'beautiful-mermaid'
import { isFlowchart, maxDiagramLength } from '../../../../smbot/src/topics/flowchart'

// The renderer accepts one statement per line. Keep punctuation in labels,
// including quoted <br> and semicolons, and separate arrows from bare IDs.
function statements(source: string) {
  let depth = 0,
    quoted = false,
    line = ''
  const lines: string[] = []
  for (let i = 0; i <= source.length; i++) {
    const char = source[i] ?? '\n'
    if (char === '"' && !line.endsWith('\\')) quoted = !quoted
    if (!quoted) {
      if (!depth && char === '-' && /\w$/.test(line) && /^(-->|-\.->|---)/.test(source.slice(i, i + 4))) line += ' '
      if ('[{('.includes(char)) depth++
      if (']})'.includes(char)) depth--
      if (depth < 0) throw Error()
      if (!depth && (char === ';' || char === '\n')) {
        if (line.trim()) lines.push(line.trim())
        line = ''
        continue
      }
    }
    line += char
  }
  if (depth || quoted) throw Error()
  return lines.join('\n')
}

type Palette = { bg: string; fg: string }
const solid = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

// Called in a disposable worker only. Never insert SVG into the document
// or expose it as a navigable URL, even for diagrams from internal feeds.
export function renderFlowchart(source: string, defaults?: Palette) {
  if (source.length > maxDiagramLength || !isFlowchart(source)) return null
  try {
    const text = statements(source.replace(/^\s*%%.*$/gm, ''))
    if (/^click\b|@import|url\s*\(|(?:https?|data|javascript):|<(?!br\s*\/?>|--|==|-\.)[a-z!/]/im.test(text))
      return null
    // Group links expand to a Cartesian product before layout.
    if (text.split('&').length > 100) return null
    const graph = parseMermaid(text)
    if (!graph.edges.length || graph.nodes.size > 120 || graph.edges.length > 200) return null
    // The parser tolerates dangling arrows. Don't show an incomplete flow.
    if ((text.match(/-->|==>|-\.->/g)?.length ?? 0) > graph.edges.length) return null
    // A dark classDef default needs a matching canvas and connector color.
    // Never interpolate font names, external paints or arbitrary CSS.
    const theme = graph.classDefs.get('default')
    const palette =
      theme && solid.test(theme.fill) && solid.test(theme.color) ? { bg: theme.fill, fg: theme.color } : defaults
    return staticDiagram(text, palette)
  } catch {
    return null
  }
}

function staticDiagram(text: string, colors?: Palette) {
  const palette = colors && solid.test(colors.bg) && solid.test(colors.fg) ? colors : {}
  const svg = renderMermaidSVG(text, { ...palette, font: 'system-ui', padding: 16, layerSpacing: 18 }).replace(
    /@import[^\n]*/g,
    '',
  )
  if (
    svg.length > 500_000 ||
    /@import|(?:href|on\w+)\s*=|<(?:script|foreignObject|image|use|a|animate|set)\b|url\((?!#)/i.test(svg)
  )
    return null
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
}

// Additional grammars are opt-in for chat only. Articles keep the original graph checks.
export function renderChatDiagram(source: string, palette?: Palette) {
  if (source.length > maxDiagramLength) return null
  const text = source.trim()
  if (isFlowchart(text)) return renderFlowchart(text, palette)
  if (!/^(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram)\s*\n/i.test(text)) return null
  if (text.split('\n').length > 120 || /%%\{|^\s*(?:click|link|links|style|classDef)\b|@import|url\s*\(|(?:https?|data|javascript):|<[a-z!/]/im.test(text)) return null
  try {
    return staticDiagram(text, palette)
  } catch {
    return null
  }
}

// Only inspect our renderer's own SVG. Frame the opening rows independently
// of wider branches lower down. Unknown geometry keeps the original width.
export function longPreview(src: string) {
  const svg = decodeURIComponent(src)
  const frame = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)" width="[\d.]+"/)
  if (!frame) return
  const width = Number(frame[1])
  const height = Number(frame[2])
  if (!(width > 0 && height > width * 1.25)) return
  let left = width,
    right = 0
  for (const node of svg.matchAll(/<g class="node"[^>]*>\s*<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)"/g)) {
    if (Number(node[2]) >= 210) continue
    left = Math.min(left, Number(node[1]))
    right = Math.max(right, Number(node[1]) + Number(node[3]))
  }
  if (right <= left) return src
  const crop = Math.min(width, Math.max(320, right - left + 32))
  const start = Math.max(0, Math.min(width - crop, (left + right - crop) / 2))
  return src.replace(
    encodeURIComponent(frame[0]),
    encodeURIComponent('viewBox="' + start + ' 0 ' + crop + ' ' + height + '" width="' + crop + '"'),
  )
}
