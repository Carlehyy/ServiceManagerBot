import type { Element, RootContent } from 'hast'
import { unified } from 'unified'
import parse from 'remark-parse'
import gfm from 'remark-gfm'
import html from 'remark-rehype'
import raw from 'rehype-raw'
import sanitize from 'rehype-sanitize'
import { parseChart } from '@/components/ai-content/chartData'
import { richText } from '@/components/ai-content/richText'

const parser = unified().use(parse).use(gfm).use(html, { allowDangerousHtml: true }).use(raw).use(sanitize, richText)
export type PrintBlock = { kind: 'text' | 'quote' | 'code' | 'heading' | 'speaker' | 'title'; text: string; depth?: number }
  | { kind: 'table'; rows: string[][] }

function plain(node: RootContent): string {
  if (node.type === 'text') return node.value
  if (node.type !== 'element') return ''
  if (node.tagName === 'br') return '\n'
  if (node.tagName === 'input') return node.properties.checked ? '☑ ' : '☐ '
  if (node.tagName === 'img') return String(node.properties.alt || '图片')
  const text = node.children.map(plain).join('')
  const href = node.properties.href
  if (node.tagName === 'a' && typeof href === 'string' && href !== text && /^https?:\/\//i.test(href))
    return text + ' (' + href + ')'
  return text
}

const elements = (node: Element) => node.children.filter((n): n is Element => n.type === 'element')

// Parse messages independently so an unclosed code fence cannot consume the next speaker.
export function printBlocks(body: string): PrintBlock[] {
  const result: PrintBlock[] = []
  const tree = parser.runSync(parser.parse(body))
  const walk = (node: RootContent, depth: number) => {
    if (node.type !== 'element') {
      if (node.type === 'text' && node.value.trim()) result.push({ kind: 'text', text: node.value.trim(), depth })
      return
    }
    const tag = node.tagName
    if (tag === 'table') {
      const rows = elements(node).flatMap(group => group.tagName === 'tr' ? [group] : elements(group))
        .filter(row => row.tagName === 'tr').map(row => elements(row).map(cell => plain(cell).trim()))
      if (rows.length) result.push({ kind: 'table', rows })
    } else if (tag === 'ol' || tag === 'ul') {
      let index = Number(node.properties.start ?? 1)
      for (const li of elements(node)) {
        const nested = (child: RootContent) => child.type === 'element' && ['ol', 'ul', 'table', 'pre'].includes(child.tagName)
        const text = li.children.filter(child => !nested(child)).map(plain).join('').trim()
        const marker = tag === 'ol' ? index++ + '. ' : '• '
        if (text) result.push({ kind: 'text', text: marker + text, depth: depth + 1 })
        li.children.filter(nested).forEach(child => walk(child, depth + 1))
      }
    } else if (tag === 'div') node.children.forEach(child => walk(child, depth))
    else if (tag === 'pre') {
      const code = elements(node)[0]
      const text = plain(node).replace(/\n$/, '')
      const spec = code?.tagName === 'code' && String(code.properties.className) === 'language-smbot-chart' ? parseChart(text) : undefined
      if (spec) {
        result.push({ kind: 'heading', text: spec.title + ' · 模型生成，请核实数据', depth })
        const unit = spec.type === 'progress' ? '%' : spec.unit || ''
        result.push({ kind: 'table', rows: [['类别', '数值'], ...spec.points.map(p => [p.label, p.value + unit])] })
      } else result.push({ kind: 'code', text, depth })
    }
    else if (tag === 'hr') result.push({ kind: 'text', text: '────────────', depth })
    else {
      const text = plain(node).trim()
      if (text) result.push({ kind: /^h[1-6]$/.test(tag) ? 'heading' : tag === 'blockquote' ? 'quote' : 'text', text, depth })
    }
  }
  tree.children.forEach(child => walk(child, 0))
  return result
}
