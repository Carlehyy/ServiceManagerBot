import type { Element, RootContent } from 'hast'
import { unified } from 'unified'
import parse from 'remark-parse'
import html from 'remark-rehype'
import raw from 'rehype-raw'
import sanitize from 'rehype-sanitize'
import { chartSource, parseChart, type ChartSpec } from '@/components/ai-content/chartData'
import { normalizeFormulas, remarkPlugins } from '@/components/ai-content/markdown'
import { richText } from '@/components/ai-content/richText'

const parser = unified().use(parse).use(remarkPlugins).use(html, { allowDangerousHtml: true }).use(raw).use(sanitize, richText)

export type Run = string | { math: string }
export type Cell = string | Run[]
export type Paragraph = {
  kind: 'text' | 'quote' | 'code' | 'heading' | 'speaker' | 'title'
  text: string; runs?: Run[]; depth?: number; level?: number
  list?: { ordered: boolean; start: number }
}
export type PrintBlock = Paragraph
  | { kind: 'table'; rows: Cell[][] }
  | { kind: 'chart'; spec: ChartSpec; source: string }
  | { kind: 'mermaid'; text: string }
  | { kind: 'math'; text: string }

const elements = (node: Element) => node.children.filter((n): n is Element => n.type === 'element')
const asText = (runs: Run[]) => runs.map(r => typeof r === 'string' ? r : '$' + r.math + '$').join('')

function inline(node: RootContent): Run[] {
  if (node.type === 'text') return [node.value]
  if (node.type !== 'element') return []
  if (node.tagName === 'br') return ['\n']
  if (node.tagName === 'input') return [node.properties.checked ? '☑ ' : '☐ ']
  if (node.tagName === 'img') return [String(node.properties.alt || '图片')]
  const runs = node.children.flatMap(inline)
  if (node.tagName === 'code' && String(node.properties.className).includes('math-inline'))
    return [{ math: asText(runs) }]
  const href = node.properties.href
  if (node.tagName === 'a' && typeof href === 'string' && href !== asText(runs) && /^https?:\/\//i.test(href))
    runs.push(' (' + href + ')')
  return runs
}

function cell(node: Element): Cell {
  const runs = inline(node)
  return runs.some(r => typeof r !== 'string') ? runs : asText(runs).trim()
}

// Parse each message independently. Preserve validated data until pagination so a
// chart and its appendix share a single source, independent of the on-screen legend.
export function printBlocks(body: string, question = ''): PrintBlock[] {
  const result: PrintBlock[] = []
  const value = normalizeFormulas(body)
  const tree = parser.runSync(parser.parse(value), { value })
  const paragraph = (kind: Paragraph['kind'], runs: Run[], depth: number, level?: number, list?: Paragraph['list']) => {
    const text = asText(runs).trim()
    if (text) result.push({ kind, text, depth, level, list, runs: runs.some(r => typeof r !== 'string') ? runs : undefined })
  }
  const walk = (node: RootContent, depth: number, quote = false) => {
    if (node.type !== 'element') {
      if (node.type === 'text') paragraph(quote ? 'quote' : 'text', [node.value], depth)
      return
    }
    const tag = node.tagName
    if (tag === 'table') {
      const rows = elements(node).flatMap(group => group.tagName === 'tr' ? [group] : elements(group))
        .filter(row => row.tagName === 'tr').map(row => elements(row).map(cell)).filter(row => row.length)
      if (rows.length) result.push({ kind: 'table', rows })
    } else if (tag === 'ol' || tag === 'ul') {
      let index = Number(node.properties.start ?? 1)
      const list = { ordered: tag === 'ol', start: index }
      for (const li of elements(node)) {
        const nested = (child: RootContent) => child.type === 'element' && ['ol', 'ul', 'table', 'pre', 'blockquote'].includes(child.tagName)
        const marker = tag === 'ol' ? index++ + '. ' : '• '
        const content = li.children.filter(child => !nested(child)).flatMap(inline)
        if (asText(content).trim()) paragraph('text', [marker, ...content], depth + 1, undefined, list)
        li.children.filter(nested).forEach(child => walk(child, depth + 1))
      }
    } else if (tag === 'div' || tag === 'blockquote') {
      node.children.forEach(child => walk(child, depth, quote || tag === 'blockquote'))
    } else if (tag === 'pre') {
      const code = elements(node)[0]
      const text = asText(inline(node)).replace(/\n$/, '')
      const language = code?.tagName === 'code' ? String(code.properties.className).match(/language-([\w+#-]+)/)?.[1]?.toLowerCase() : ''
      const spec = language === 'smbot-chart' ? parseChart(text) : undefined
      if (spec) result.push({ kind: 'chart', spec, source: chartSource(spec, question) })
      else if (language === 'mermaid' || language === 'math') result.push({ kind: language, text })
      else result.push({ kind: 'code', text, depth })
    } else if (tag === 'hr') result.push({ kind: 'text', text: '────────────', depth })
    else if (/^h[1-6]$/.test(tag)) paragraph('heading', inline(node), depth, Number(tag[1]))
    else paragraph(quote ? 'quote' : 'text', inline(node), depth)
  }
  tree.children.forEach(child => walk(child, 0))
  return result
}

export function* transcriptBlocks(title: string, entries: { text: string; question?: string }[]): Generator<PrintBlock> {
  yield { kind: 'title', text: entries[0]?.text.replace(/^# /, '') || title }
  for (const { text, question } of entries.slice(1)) {
    const split = text.indexOf('\n')
    if (split >= 0) yield { kind: 'speaker', text: text.slice(0, split) }
    yield* printBlocks(text.slice(split + 1), question)
  }
}

export function plainRows(rows: Cell[][]) {
  return rows.map(row => row.map(cell => typeof cell === 'string' ? cell :
    cell.map(part => typeof part === 'string' ? part : '$' + part.math + '$').join('').trim()))
}
