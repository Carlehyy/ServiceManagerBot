/**
 * 受限富文本文档（消息推送专用），与 UI 框架解耦、可在 node 下单测。
 *
 * 后端只接收 JSON，不接收 HTML。允许的节点：doc / paragraph / text / hardBreak /
 * bulletList / orderedList / listItem（列表可嵌套）；允许的 marks 仅 bold / italic。
 * 本模块把编辑器输出（或任何外部输入）收敛成该受限结构：未知节点与 marks 一律丢弃，
 * 块级出现的行内内容回退包成段落，保证不丢字。另提供纯文本渲染，用于预览对齐。
 */

export type PushMark = { type: 'bold' | 'italic' }

export type PushDocNode =
  | { type: 'text'; text: string; marks?: PushMark[] }
  | { type: 'hardBreak' }
  | { type: 'paragraph'; content?: PushDocNode[] }
  | { type: 'bulletList'; content: PushDocNode[] }
  | { type: 'orderedList'; content: PushDocNode[] }
  | { type: 'listItem'; content: PushDocNode[] }

export type PushDoc = { type: 'doc'; content: PushDocNode[] }

export function emptyPushDoc(): PushDoc {
  return { type: 'doc', content: [{ type: 'paragraph' }] }
}

/** 序列化比较用 key：草稿与预览时的文档是否一致。 */
export function pushDocKey(doc: PushDoc): string {
  return JSON.stringify(doc)
}

const MARK_TYPES = new Set(['bold', 'italic'])

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function sanitizeMarks(v: unknown): PushMark[] | undefined {
  if (!Array.isArray(v)) return undefined
  const marks = v
    .map(m => (isObj(m) && MARK_TYPES.has(str(m.type)) ? { type: str(m.type) as PushMark['type'] } : null))
    .filter((m): m is PushMark => m !== null)
  const seen = new Set<string>()
  const unique = marks.filter(m => (seen.has(m.type) ? false : (seen.add(m.type), true)))
  return unique.length > 0 ? unique : undefined
}

/** 行内内容：只认 text（带受限 marks）与 hardBreak，其余丢弃。 */
function sanitizeInline(v: unknown): PushDocNode[] {
  if (!Array.isArray(v)) return []
  const out: PushDocNode[] = []
  for (const item of v) {
    if (!isObj(item)) continue
    const type = str(item.type)
    if (type === 'text') {
      const text = str(item.text)
      if (!text) continue
      out.push({ type: 'text', text, marks: sanitizeMarks(item.marks) })
    } else if (type === 'hardBreak') {
      out.push({ type: 'hardBreak' })
    }
  }
  return out
}

/** 列表项内容：段落或嵌套列表；行内内容包成段落，避免丢字。 */
function sanitizeItemContent(v: unknown): PushDocNode[] {
  if (!Array.isArray(v)) return [{ type: 'paragraph' }]
  const out: PushDocNode[] = []
  let inlineBuffer: PushDocNode[] = []
  const flush = () => {
    if (inlineBuffer.length > 0) {
      out.push({ type: 'paragraph', content: inlineBuffer })
      inlineBuffer = []
    }
  }
  for (const item of v) {
    if (!isObj(item)) continue
    const type = str(item.type)
    if (type === 'text' || type === 'hardBreak') {
      inlineBuffer.push(...sanitizeInline([item]))
    } else if (type === 'paragraph') {
      flush()
      out.push({ type: 'paragraph', content: sanitizeInline(item.content) })
    } else if (type === 'bulletList' || type === 'orderedList') {
      flush()
      out.push(sanitizeList(item))
    }
  }
  flush()
  return out.length > 0 ? out : [{ type: 'paragraph' }]
}

/** 空列表退化为空段落，保证输出恒为受限合法结构。 */
function sanitizeList(v: Obj): PushDocNode {
  const items = Array.isArray(v.content)
    ? v.content.filter(isObj).filter(i => str(i.type) === 'listItem').map(i => ({ type: 'listItem', content: sanitizeItemContent(i.content) }) as PushDocNode)
    : []
  return items.length > 0
    ? { type: str(v.type) as 'bulletList' | 'orderedList', content: items }
    : { type: 'paragraph' }
}

/**
 * 把任意输入收敛成受限 doc：顶层只保留段落与列表；非对象输入回退空文档。
 * 输出恒为合法结构（doc 至少含一个段落），可直接 POST 给 preview 接口。
 */
export function sanitizePushDoc(value: unknown): PushDoc {
  const content = isObj(value) && Array.isArray(value.content) ? value.content : []
  const blocks: PushDocNode[] = []
  let inlineBuffer: PushDocNode[] = []
  const flush = () => {
    if (inlineBuffer.length > 0) {
      blocks.push({ type: 'paragraph', content: inlineBuffer })
      inlineBuffer = []
    }
  }
  for (const item of content) {
    if (!isObj(item)) continue
    const type = str(item.type)
    if (type === 'paragraph') {
      flush()
      blocks.push({ type: 'paragraph', content: sanitizeInline(item.content) })
    } else if (type === 'bulletList' || type === 'orderedList') {
      flush()
      blocks.push(sanitizeList(item))
    } else if (type === 'text' || type === 'hardBreak') {
      // 非法但可回收：包成段落，避免内容丢失。
      inlineBuffer.push(...sanitizeInline([item]))
    }
  }
  flush()
  return { type: 'doc', content: blocks.length > 0 ? blocks : [{ type: 'paragraph' }] }
}

/** 是否存在非空白文本：空段落 / 仅换行不算有内容。 */
export function pushDocHasText(doc: PushDoc): boolean {
  const walk = (nodes: PushDocNode[] | undefined): boolean =>
    (nodes ?? []).some(n =>
      n.type === 'text' ? n.text.trim() !== '' : 'content' in n ? walk(n.content) : false,
    )
  return walk(doc.content)
}

const INDENT_UNIT = '  '

/** 行内 → 字符串：hardBreak 视为换行。 */
function inlineText(nodes: PushDocNode[] | undefined): string {
  return (nodes ?? []).map(n => (n.type === 'text' ? n.text : n.type === 'hardBreak' ? '\n' : '')).join('')
}

/** 段落（含 hardBreak 换行）按行加上列表前缀：首行用 marker，续行对齐。 */
function pushPrefixedLines(out: string[], raw: string, marker: string, indent: string) {
  const lines = raw.split('\n')
  lines.forEach((line, i) => {
    out.push(i === 0 ? `${indent}${marker}${line}` : `${indent}${' '.repeat(marker.length)}${line}`)
  })
}

function renderBlocks(out: string[], nodes: PushDocNode[] | undefined, depth: number) {
  for (const node of nodes ?? []) {
    const indent = INDENT_UNIT.repeat(depth)
    if (node.type === 'paragraph') {
      pushPrefixedLines(out, inlineText(node.content), '', indent)
    } else if (node.type === 'bulletList' || node.type === 'orderedList') {
      const items = (node.content ?? []).filter((n): n is Extract<PushDocNode, { type: 'listItem' }> => n.type === 'listItem')
      items.forEach((item, index) => {
        const marker = node.type === 'orderedList' ? `${index + 1}. ` : '- '
        const inner = item.content ?? []
        const first = inner[0]
        const rest = inner.slice(first?.type === 'paragraph' || first?.type === 'bulletList' || first?.type === 'orderedList' ? 1 : 0)
        if (first && first.type === 'paragraph') {
          pushPrefixedLines(out, inlineText(first.content), marker, indent)
        } else if (first && (first.type === 'bulletList' || first.type === 'orderedList')) {
          renderBlocks(out, [first], depth) // 罕见：列表项直接嵌列表，保持当前层级
        } else if (first) {
          pushPrefixedLines(out, inlineText([first]), marker, indent)
        }
        renderBlocks(out, rest, depth + 1)
      })
    }
  }
}

/**
 * 受限 doc → 纯文本：段落空行分隔由调用处 join('\n')；bulletList 用 "- "，orderedList
 * 用 "1. "，嵌套列表缩进两空格，hardBreak 与段落续行对齐列表前缀。与后端纯文本预览
 * 规则保持同构（后端为最终口径，此处用于前端校验与测试基准）。
 */
export function pushDocToPlainText(doc: PushDoc): string {
  const out: string[] = []
  renderBlocks(out, doc.content, 0)
  return out.join('\n')
}

/** 纯文本 → 受限 doc：按行切段（作为无富文本时的兜底构造，测试中用于往返校验）。 */
export function plainTextToPushDoc(text: string): PushDoc {
  const paragraphs: PushDocNode[] = text.split(/\r?\n/).map(line => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : undefined }))
  return { type: 'doc', content: paragraphs }
}
