/**
 * 帖子正文的只读渲染：把服务端规范化后的正文（Tiptap JSON）渲染成阅读视图。
 *
 * - 不经手 HTML：每个节点由这里明确映射成元素，正文里带不进脚本或事件属性；
 *   链接只渲染 http / https，媒体只渲染平台内媒体地址，其余一律不渲染（宁可缺一块，也不放出站请求）。
 * - 排版与编辑器共用同一份（POST_MEDIA_CLASS），读到的就是作者写的时候看到的。
 */
import { createElement, Fragment, type ReactNode } from 'react'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { isCommunityMediaSrc, isSafePostHref } from './postDoc'
import { POST_MEDIA_CLASS } from './postContentStyle'

/** 正文里的链接一律在新标签页打开，阅读位置不丢。 */
const LINK_ATTRS = { target: '_blank', rel: 'noopener noreferrer' } as const

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const KIND_LABEL: Record<string, string> = { image: '图片', audio: '音频', video: '视频' }

function renderText(text: string, marks: unknown): ReactNode {
  let node: ReactNode = text
  if (!Array.isArray(marks)) return node
  // 样式数组里第一个是最外层，所以从后往前包。
  for (const mark of [...marks].reverse()) {
    if (!isRecord(mark)) continue
    switch (mark.type) {
      case 'bold': node = <strong>{node}</strong>; break
      case 'italic': node = <em>{node}</em>; break
      case 'strike': node = <s>{node}</s>; break
      case 'underline': node = <u>{node}</u>; break
      case 'code': node = <code>{node}</code>; break
      case 'link': {
        const href = isRecord(mark.attrs) ? mark.attrs.href : undefined
        // 不是安全的 http / https 地址就只留文字：不渲染成链接。
        node = isSafePostHref(href) ? <a href={href} {...LINK_ATTRS}>{node}</a> : node
        break
      }
      default: break
    }
  }
  return node
}

function renderInlines(nodes: unknown, keyPrefix: string): ReactNode[] {
  if (!Array.isArray(nodes)) return []
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    if (isRecord(node) && node.type === 'text' && typeof node.text === 'string') {
      return <Fragment key={key}>{renderText(node.text, node.marks)}</Fragment>
    }
    return <br key={key} />
  })
}

function renderBlocks(blocks: unknown, keyPrefix: string): ReactNode[] {
  if (!Array.isArray(blocks)) return []
  return blocks.map((block, index) => renderBlock(block, `${keyPrefix}-${index}`))
}

function renderMedia(kind: 'image' | 'audio' | 'video', src: unknown, alt: unknown, key: string): ReactNode {
  if (!isCommunityMediaSrc(src)) return null
  if (kind === 'image') {
    const label = typeof alt === 'string' && alt ? alt : '原图'
    return createElement('a', { key, href: src, ...LINK_ATTRS, 'aria-label': `在新标签页查看${label}` },
      createElement('img', { src, alt: typeof alt === 'string' ? alt : '', loading: 'lazy', decoding: 'async' }))
  }
  const props = { key, src, controls: true, preload: 'metadata' }
  return kind === 'audio' ? createElement('audio', props) : createElement('video', { ...props, playsInline: true })
}

function renderBlock(block: unknown, key: string): ReactNode {
  if (!isRecord(block) || typeof block.type !== 'string') return null
  const attrs = isRecord(block.attrs) ? block.attrs : {}
  switch (block.type) {
    case 'paragraph': return <p key={key}>{renderInlines(block.content, key)}</p>
    case 'heading': {
      const inner = renderInlines(block.content, key)
      return attrs.level === 3 ? <h3 key={key}>{inner}</h3> : <h2 key={key}>{inner}</h2>
    }
    case 'codeBlock': {
      const text = Array.isArray(block.content)
        ? block.content.map(line => (isRecord(line) && typeof line.text === 'string' ? line.text : '')).join('')
        : ''
      return <pre key={key}><code>{text}</code></pre>
    }
    case 'blockquote': return <blockquote key={key}>{renderBlocks(block.content, key)}</blockquote>
    case 'bulletList': return <ul key={key}>{renderBlocks(block.content, key)}</ul>
    case 'orderedList': {
      const start = typeof attrs.start === 'number' && Number.isInteger(attrs.start) ? attrs.start : undefined
      return <ol key={key} start={start}>{renderBlocks(block.content, key)}</ol>
    }
    case 'listItem': return <li key={key}>{renderBlocks(block.content, key)}</li>
    case 'horizontalRule': return <Separator key={key} />
    case 'image': return renderMedia('image', attrs.src, attrs.alt, key)
    case 'audio': return renderMedia('audio', attrs.src, null, key)
    case 'video': return renderMedia('video', attrs.src, null, key)
    case 'uploadPlaceholder':
      // 只有作者自己的工作副本里会出现：告诉作者发布前要处理。
      return <p key={key} className="my-3 text-sm text-muted-foreground">
        （这里有一项{KIND_LABEL[String(attrs.kind)] ?? '媒体'}没有上传完成，发布前请在编辑器里重试或删除）
      </p>
    default: return null
  }
}

type PostBodyProps = { doc: unknown, className?: string }

/** 阅读视图。doc 按不可信数据处理：结构不对的节点直接跳过。 */
export function PostBody({ doc, className }: PostBodyProps) {
  const blocks = isRecord(doc) && Array.isArray(doc.content) ? doc.content : []
  return <div data-slot="post-body" className={cn(POST_MEDIA_CLASS, className)}>
    {blocks.map((block, index) => renderBlock(block, `b${index}`))}
  </div>
}
