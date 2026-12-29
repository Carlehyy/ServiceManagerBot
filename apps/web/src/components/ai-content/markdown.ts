import type { Root } from 'mdast'
import { unified } from 'unified'
import parse from 'remark-parse'
import { visit } from 'unist-util-visit'
import { cjk } from '@streamdown/cjk'
import gfm from 'remark-gfm'
import breaks from 'remark-breaks'
import math from 'remark-math'
import type { VFile } from 'vfile'

function restoreText() {
  return (tree: Root, file: VFile) => {
    const source = String(file)
    visit(tree, 'inlineMath', (node, i, parent) => {
      if (!parent || i === undefined || !node.position) return
      const raw = source.slice(node.position.start.offset, node.position.end.offset)
      if (/^\$\d/.test(raw) && (/\s\$$/.test(raw) || /^\d/.test(source.charAt(node.position.end.offset!)))) {
        parent.children[i] = { type: 'text', value: raw }
      }
    })
    // CJK punctuation ends a bare URL, except a balanced pair inside the path.
    visit(tree, 'link', (node, i, parent) => {
      if (i === undefined || !parent || !/^https?:\/\/[^/]+\/./.test(node.url)) return
      const label = node.children[0], tail = parent.children[i + 1]
      if (label?.type !== 'text' || label.value !== node.url || tail?.type !== 'text') return
      if (!tail.value.startsWith('（')) return
      // The CJK plugin emits punctuation and words as separate text nodes.
      const middle = parent.children[i + 2], end = parent.children[i + 3]
      const split = tail.value === '（' && middle?.type === 'text' && end?.type === 'text' && end.value === '）'
      const value = split ? tail.value + middle.value + end.value : tail.value
      const suffix = value.match(/^（[^（）\s]+）/u)?.[0]
      if (!suffix || source[node.position?.start.offset ?? 0] === '[') return
      label.value += suffix
      node.url += suffix
      if (split) parent.children.splice(i + 1, 3)
      else tail.value = tail.value.slice(suffix.length)
    })
  }
}

export const remarkPlugins = [
  ...cjk.remarkPluginsBefore, gfm, ...cjk.remarkPluginsAfter, math, restoreText, breaks,
]

const blocks = unified().use(parse).use(math)

// Accept the alternate LaTeX delimiters commonly returned by models. Use Markdown
// positions to leave code, existing math, links and HTML exactly as authored.
export function normalizeFormulas(text: string) {
  if (!text.includes('\\(') && !text.includes('\\[')) return text
  let pos = 0
  let result = ''
  const replace = (value: string) => value.replace(
    /(?<!\\)\\\(([^$\n]{1,4096}?)\\\)|(?<!\\)\\\[([^$]{1,4096}?)\\\]/g,
    (_, inline, display) => inline ? '$' + inline + '$' : '$$\n' + display.trim() + '\n$$',
  )
  visit(blocks.parse(text), ['code', 'inlineCode', 'html', 'inlineMath', 'math', 'link', 'image'], node => {
    const start = node.position?.start.offset, end = node.position?.end.offset
    if (start === undefined || end === undefined || start < pos) return
    result += replace(text.slice(pos, start)) + text.slice(start, end)
    pos = end
  })
  return result + replace(text.slice(pos))
}
