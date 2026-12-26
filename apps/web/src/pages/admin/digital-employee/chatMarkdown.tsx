import { memo, type ReactNode } from 'react'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { toast } from 'sonner'

/**
 * 助手回复的轻量排版：段落、标题、列表、引用、代码块、表格，以及行内的代码、粗体、斜体和链接。
 * 只输出文本节点和组件，不解析 HTML；回复里的任何标记都不会被当成页面内容执行。
 */
type Block =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'code'; language: string; code: string }
  | { type: 'quote'; text: string }
  | { type: 'table'; head: string[]; rows: string[][] }
  | { type: 'rule' }

const TABLE_HEAD_SPLIT = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/
const HEADING = /^(#{1,6})\s+(.*)$/
const BULLET = /^\s*[-*+]\s+(.*)$/
const ORDERED = /^\s*\d+[.)]\s+(.*)$/
const RULE = /^(?:-{3,}|\*{3,}|_{3,})$/

function splitRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
}

/** 把回复正文切成块。未闭合的代码围栏按“代码块直到结尾”处理，边生成边显示时不会先闪成普通文字。 */
export function parseChatBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let paragraph: string[] = []
  const closeParagraph = () => {
    if (paragraph.length > 0) blocks.push({ type: 'paragraph', text: paragraph.join('\n') })
    paragraph = []
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      closeParagraph()
      const code: string[] = []
      index += 1
      while (index < lines.length && !lines[index].trim().startsWith('```')) { code.push(lines[index]); index += 1 }
      blocks.push({ type: 'code', language: trimmed.slice(3).trim(), code: code.join('\n') })
      continue
    }
    if (trimmed === '') { closeParagraph(); continue }
    const heading = HEADING.exec(trimmed)
    if (heading) { closeParagraph(); blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] }); continue }
    if (RULE.test(trimmed)) { closeParagraph(); blocks.push({ type: 'rule' }); continue }
    if (trimmed.startsWith('>')) {
      closeParagraph()
      const quoted: string[] = []
      while (index < lines.length && lines[index].trim().startsWith('>')) { quoted.push(lines[index].trim().replace(/^>\s?/, '')); index += 1 }
      blocks.push({ type: 'quote', text: quoted.join('\n') })
      index -= 1
      continue
    }
    if (BULLET.test(line) || ORDERED.test(line)) {
      closeParagraph()
      const ordered = ORDERED.test(line)
      const pattern = ordered ? ORDERED : BULLET
      const items: string[] = []
      const indent = /^\s*/.exec(line)![0].length
      while (index < lines.length) {
        const current = lines[index]
        const currentTrimmed = current.trim()
        if (currentTrimmed === '') {
          // 列表项之间的空行：后面紧跟同类列表标记时仍属于同一个列表（序号继续往下排），否则列表到此结束。
          let look = index + 1
          while (look < lines.length && lines[look].trim() === '') look += 1
          if (look < lines.length && pattern.test(lines[look])) { index = look; continue }
          break
        }
        const item = pattern.exec(current)
        // 与首项缩进相同或更浅的标记才是新的一项；缩进更深的行属于上一项的内容。
        if (item && /^\s*/.exec(current)![0].length <= indent) {
          items.push(item[1])
          index += 1
          continue
        }
        if (items.length === 0 || HEADING.test(currentTrimmed) || currentTrimmed.startsWith('```')) break
        // 列表项的续行并入该项，保留换行。
        items[items.length - 1] += `\n${currentTrimmed}`
        index += 1
      }
      blocks.push({ type: 'list', ordered, items })
      index -= 1
      continue
    }
    if (trimmed.includes('|') && index + 1 < lines.length && TABLE_HEAD_SPLIT.test(lines[index + 1])) {
      closeParagraph()
      const head = splitRow(trimmed)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index].trim() !== '' && lines[index].trim().includes('|')) {
        rows.push(splitRow(lines[index]))
        index += 1
      }
      blocks.push({ type: 'table', head, rows })
      index -= 1
      continue
    }
    paragraph.push(line)
  }
  closeParagraph()
  return blocks
}

type WikiLink = (slug: string, alias?: string) => ReactNode
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\))|(https?:\/\/[^\s<>()\[`]+)/g

const WITH_WIKI = new RegExp(String.raw`\[\[[^\]\n]+\]\]|${INLINE.source}`, 'g')

/** 行内标记。链接只放行 http、https 和 mailto，其余协议按普通文字显示。 */
export function renderChatInline(text: string, keyPrefix = 'inline', wikiLink?: WikiLink): ReactNode[] {
  const nodes: ReactNode[] = []
  let cursor = 0
  let index = 0
  // matchAll 每次独立遍历：粗体内部还会递归调用本函数，共用一个带状态的正则会让外层反复命中同一段。
  for (const match of text.matchAll(wikiLink ? WITH_WIKI : INLINE)) {
    if (match.index > cursor) nodes.push(text.slice(cursor, match.index))
    const token = match[0]
    const key = `${keyPrefix}-${index}`
    index += 1
    if (wikiLink && token.startsWith('[[')) {
      const [id, alias] = token.slice(2, -2).split('|', 2)
      nodes.push(<span key={key}>{wikiLink(id!.trim(), alias?.trim())}</span>)
    } else if (token.startsWith('`')) nodes.push(<code key={key} className="bg-muted px-1 py-0.5 font-mono text-xs">{token.slice(1, -1)}</code>)
    else if (token.startsWith('**')) nodes.push(<strong key={key} className="font-semibold">{renderChatInline(token.slice(2, -2), key, wikiLink)}</strong>)
    else if (token.startsWith('*')) nodes.push(<em key={key}>{token.slice(1, -1)}</em>)
    else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      const href = link ? link[2] : token.replace(/[.,;:!?，。；：！？）]+$/, '')
      nodes.push(<a key={key} href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{link ? link[1] : href}</a>)
    }
    cursor = match.index + token.length
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return nodes
}

/** 段落里的单个换行显示为换行，空行才分段，与常见聊天工具一致。 */
function paragraphNodes(text: string, key: string, wikiLink?: WikiLink): ReactNode[] {
  return text.split('\n').flatMap((line, index) => (index === 0 ? renderChatInline(line, `${key}-${index}`, wikiLink) : [<br key={`${key}-br-${index}`} />, ...renderChatInline(line, `${key}-${index}`, wikiLink)]))
}

function copyText(text: string, label: string) {
  const writer = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText.bind(navigator.clipboard) : undefined
  if (!writer) { toast('当前浏览器不支持一键复制，请手动选择文字'); return }
  writer(text).then(() => toast(label), () => toast('复制失败，请手动选择文字'))
}

function renderBlock(block: Block, key: string, wikiLink?: WikiLink): ReactNode {
  switch (block.type) {
    case 'heading': {
      const level = Math.min(block.level, 3)
      const className = level <= 2 ? 'pt-1 text-base font-semibold tracking-tight' : 'pt-1 text-sm font-semibold tracking-tight'
      return <h3 key={key} className={className}>{renderChatInline(block.text, key, wikiLink)}</h3>
    }
    case 'list': {
      const List = block.ordered ? 'ol' : 'ul'
      return <List key={key} className={`flex flex-col gap-1 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
        {block.items.map((item, index) => <li key={`${key}-${index}`}>{paragraphNodes(item, `${key}-${index}`, wikiLink)}</li>)}
      </List>
    }
    case 'quote':
      return <blockquote key={key} className="border-l-2 border-border pl-3 text-muted-foreground">{paragraphNodes(block.text, key, wikiLink)}</blockquote>
    case 'code':
      return <Card key={key} size="sm" className="min-w-0 max-w-full">
        <CardHeader>
          <CardTitle>{block.language || '代码'}</CardTitle>
          <CardAction>
            <Button type="button" variant="ghost" size="xs" onClick={() => copyText(block.code, '已复制代码')}>复制</Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <pre className="max-w-full overflow-x-auto font-mono text-xs leading-5 whitespace-pre"><code>{block.code}</code></pre>
        </CardContent>
      </Card>
    case 'table':
      return <div key={key} className="max-w-full overflow-x-auto">
        <Table>
          <TableHeader><TableRow>{block.head.map((cell, index) => <TableHead key={index}>{renderChatInline(cell, `${key}-h-${index}`, wikiLink)}</TableHead>)}</TableRow></TableHeader>
          <TableBody>
            {block.rows.map((row, rowIndex) => <TableRow key={rowIndex}>{row.map((cell, cellIndex) => <TableCell key={cellIndex}>{renderChatInline(cell, `${key}-r-${rowIndex}-${cellIndex}`, wikiLink)}</TableCell>)}</TableRow>)}
          </TableBody>
        </Table>
      </div>
    case 'rule':
      return <Separator key={key} />
    default:
      return <p key={key} className="leading-6">{paragraphNodes(block.text, key, wikiLink)}</p>
  }
}

/** 助手回复正文。text 是到目前为止收到的全文，可以是不完整的 Markdown。 */
export const ChatMarkdown = memo(function ChatMarkdown({ text, wikiLink }: { text: string; wikiLink?: WikiLink }) {
  const blocks = parseChatBlocks(text)
  return <div className="flex min-w-0 max-w-full flex-col gap-3">{blocks.map((block, index) => renderBlock(block, `block-${index}`, wikiLink))}</div>
})
