// Resolve matches against rendered text. Formatting spans may split a word,
// but a match must never run from one cell or paragraph into the next.
type Point = { node: Text; offset: number }
type Match = { start: Point; end: Point }
const blockSelector = 'p,li,td,th,h1,h2,h3,h4,h5,h6,pre,div,blockquote,summary'
export function reportMatches(root: HTMLElement, query: string) {
  const matches: Match[] = []
  if (!query.trim()) return matches
  const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  let block: Element | null = null
  let text = ''
  let nodes: Point[] = []
  function flush() {
    let i = 0
    for (const match of text.matchAll(pattern)) {
      const start = match.index
      const end = start + match[0].length
      while (nodes[i + 1]?.offset <= start) i++
      const first = nodes[i]
      while (nodes[i + 1]?.offset < end) i++
      const last = nodes[i]
      matches.push({
        start: { node: first.node, offset: start - first.offset },
        end: { node: last.node, offset: end - last.offset },
      })
    }
    text = ''
    nodes = []
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const parent = n.parentElement
    if (!parent || parent.closest('button,svg,style,script,math,[hidden],[aria-hidden=true],.sr-only')) continue
    const current = parent.closest(blockSelector)
    if (block !== current) flush()
    block = current
    nodes.push({ node: n as Text, offset: text.length })
    text += n.textContent
  }
  flush()
  return matches
}

export function matchRange({ start, end }: Match) {
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  return range
}
