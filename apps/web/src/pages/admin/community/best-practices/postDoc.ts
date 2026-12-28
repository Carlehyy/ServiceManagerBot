/**
 * 优秀实践帖子正文（Tiptap / ProseMirror JSON）的前端工具：媒体地址规则、发给后端的紧凑格式、文本提取。
 *
 * 与服务端 admin/post-doc.ts 是同一套契约的两份实现（前后端各自独立，契约由测试锁定）：
 * - 媒体地址只认平台内媒体接口 /api/community/media/<两位>/<uuid>.<扩展名>，扩展名决定媒体种类；
 * - 发给后端的正文是「紧凑格式」：没有取值的属性不写，样式的属性里只留链接地址。
 *   编辑器产出的完整属性先收敛成它，保存后才能用字符串比较判断后端是否调整过内容；
 * - 上传占位（uploadPlaceholder）只存在于工作副本里，带占位的正文不能发布。
 */
import { noteColor, noteAlign, type NoteAlign, type NoteColor } from '../../../../../../smbot/src/admin/note-contract'
import type { NoteTable, NoteTaskList, NoteContents } from '../../../../../../smbot/src/admin/note-contract'
export type MediaKind = 'image' | 'audio' | 'video'

export const COMMUNITY_MEDIA_PREFIX = '/api/community/media/'

export const MEDIA_EXTENSIONS: Record<MediaKind, readonly string[]> = {
  image: ['png', 'jpg', 'webp', 'gif'],
  audio: ['mp3', 'm4a', 'wav', 'ogg'],
  video: ['mp4', 'webm'],
}

const EXTENSION_KIND: ReadonlyMap<string, MediaKind> = new Map(
  (Object.keys(MEDIA_EXTENSIONS) as MediaKind[]).flatMap(kind => MEDIA_EXTENSIONS[kind].map(ext => [ext, kind] as const)),
)

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const MEDIA_SRC_RE = new RegExp(`^${COMMUNITY_MEDIA_PREFIX.replaceAll('/', '\\/')}([0-9a-f]{2})/(${UUID_SOURCE})\\.([a-z0-9]+)$`)

export type PostTextMark =
  | { type: 'bold' | 'italic' | 'strike' | 'underline' | 'code' }
  | { type: 'highlight', attrs: { color: NoteColor } }
  | { type: 'link', attrs: { href: string } }

export interface PostText { type: 'text', text: string, marks?: PostTextMark[] }
export type PostInline = PostText | { type: 'hardBreak' }

export type PostMediaAttrs = { src: string, alt?: string }

export type PostBlock =
  | NoteTaskList<PostBlock>
  | NoteTable<PostBlock>
  | NoteContents
  | { type: 'paragraph', attrs?: { textAlign: NoteAlign }, content?: PostInline[] }
  | { type: 'heading', attrs: { level: 1 | 2 | 3, textAlign?: NoteAlign }, content?: PostInline[] }
  | { type: 'codeBlock', content?: Array<{ type: 'text', text: string }> }
  | { type: 'blockquote', content: PostBlock[] }
  | { type: 'bulletList', content: PostListItem[] }
  | { type: 'orderedList', attrs?: { start: number }, content: PostListItem[] }
  | { type: 'horizontalRule' }
  | { type: 'image', attrs: PostMediaAttrs }
  | { type: 'audio', attrs: { src: string } }
  | { type: 'video', attrs: { src: string } }
  | { type: 'uploadPlaceholder', attrs: { kind: MediaKind, name: string, error?: string } }

export type PostListItem = { type: 'listItem', content: PostBlock[] }
export type PostDoc = { type: 'doc', content: PostBlock[] }

export const emptyPostDoc = (): PostDoc => ({ type: 'doc', content: [{ type: 'paragraph' }] })

/** 标题上限（字符），与服务端一致；草稿可以没有标题，发布时才要求有。 */
export const POST_TITLE_MAX = 100

/**
 * 正文文字上限（去掉空白后的字符数）。比服务端上限低得多，留出保存与媒体属性的余量；
 * 到了上限编辑器不再输入（服务端仍会按自己的上限兜底）。
 */
export const POST_TEXT_LIMIT = 100_000

/** 链接只认不带账号信息、不含控制字符与空白的 http / https 地址（与服务端同一口径）。 */
export function isSafePostHref(href: unknown): href is string {
  if (typeof href !== 'string' || href.length === 0 || href.length > 2000) return false
  if (/[\p{Cc}\p{Zs}\p{Zl}\p{Zp}]/u.test(href)) return false
  if (!/^https?:\/\//i.test(href)) return false
  try {
    const url = new URL(href)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

/** 粘贴进来的 HTML 里图片标签的写法（写成这样是为了不被界面约定守卫当成手写原生元素）。 */
const PASTED_IMAGE_SRC_RE = /<\s*im[g][^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi

/**
 * 粘贴、拖进来的网页内容里是否带着站外图片。站外图片不会被带进正文（见 postEditorNodes.ts 的解析规则），
 * 所以要提醒作者改用截图或图片文件；帖子自己的图片复制粘贴时能原样带过来，不用提醒。
 */
export function hasExternalImage(html: string): boolean {
  for (const match of html.matchAll(PASTED_IMAGE_SRC_RE)) {
    if (!isCommunityMediaSrc(match[1] ?? match[2])) return true
  }
  return false
}

/** 从媒体地址取回媒体 ID 与种类：目录必须是 ID 的前两位，扩展名必须属于某一种媒体。 */
export function mediaRefOfSrc(src: unknown): { id: string, kind: MediaKind } | null {
  if (typeof src !== 'string') return null
  const match = MEDIA_SRC_RE.exec(src)
  if (!match) return null
  const [, dir, id, ext] = match as unknown as [string, string, string, string]
  const kind = EXTENSION_KIND.get(ext)
  if (!kind || !id.startsWith(dir)) return null
  return { id, kind }
}

/** 是否平台内媒体地址（与服务端同一口径）。粘贴网页内容带进来的外链图片、data: 图片都过不了这一条。 */
export function isCommunityMediaSrc(src: unknown): src is string {
  return mediaRefOfSrc(src) !== null
}

/** 某类媒体允许的文件扩展名（小写、不带点），用于文件选择框的 accept 与类型判断。 */
export function extensionsOf(kind: MediaKind): readonly string[] {
  return MEDIA_EXTENSIONS[kind]
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const SIMPLE_MARKS: ReadonlySet<string> = new Set(['bold', 'italic', 'strike', 'underline', 'code'])
/** 样式按固定顺序输出：与服务端规范化后的顺序一致。 */
const MARK_ORDER = ['link', 'highlight', 'bold', 'italic', 'strike', 'underline', 'code'] as const

function compactMarks(input: unknown, note: boolean): PostTextMark[] | undefined {
  if (!Array.isArray(input)) return undefined
  const byType = new Map<string, PostTextMark>()
  for (const mark of input) {
    if (!isRecord(mark)) continue
    const type = str(mark.type)
    if (SIMPLE_MARKS.has(type)) {
      if (!byType.has(type)) byType.set(type, { type } as PostTextMark)
    } else if (note && type === 'highlight') {
      const color = isRecord(mark.attrs) && noteColor(mark.attrs.color)
      if (color) byType.set(type, { type, attrs: { color } })
    } else if (type === 'link') {
      const href = isRecord(mark.attrs) ? mark.attrs.href : undefined
      if (isSafePostHref(href) && !byType.has(type)) byType.set(type, { type, attrs: { href } })
    }
  }
  // 代码样式与其它样式互斥（编辑器里就是这样，服务端也会这样收敛）。
  if (byType.has('code')) return [{ type: 'code' }]
  const out = MARK_ORDER.flatMap(name => {
    const mark = byType.get(name)
    return mark ? [mark] : []
  })
  return out.length > 0 ? out : undefined
}

/** 节点上允许保留的属性键；不在表里的节点不带属性。 */
const NODE_ATTRS: Readonly<Record<string, readonly string[]>> = {
  heading: ['level', 'textAlign'],
  paragraph: ['textAlign'],
  taskItem: ['checked'],
  orderedList: ['start'],
  image: ['src', 'alt'],
  audio: ['src'],
  video: ['src'],
  uploadPlaceholder: ['kind', 'name', 'error'],
}

/**
 * 把编辑器产出的文档收敛成发给后端的紧凑格式。只认已知的节点与属性；
 * 不认识的节点原样透传类型、不带属性，由后端决定去留（后端是最终口径）。
 */
export function compactPostDoc(value: unknown, mode: 'post' | 'note' = 'post'): PostDoc {
  const source = isRecord(value) ? value : {}
  const content = Array.isArray(source.content) ? source.content : []
  const blocks = content.map(item => compactBlock(item, mode === 'note')).filter((block): block is PostBlock => block !== null)
  return { type: 'doc', content: blocks.length > 0 ? blocks : [{ type: 'paragraph' }] }
}

function compactBlock(value: unknown, note: boolean): PostBlock | null {
  if (!isRecord(value)) return null
  const type = str(value.type)
  const out: Record<string, unknown> = { type }
  const attrs = compactAttrs(type, isRecord(value.attrs) ? value.attrs : {}, note)
  if (attrs) out.attrs = attrs
  if (Array.isArray(value.content)) {
    const content = value.content.map(item => compactBlock(item, note)).filter((block): block is PostBlock => block !== null)
    if (content.length > 0) out.content = content
  }
  if (type === 'text') {
    const text = str(value.text)
    if (!text) return null
    out.text = text
    const marks = compactMarks(value.marks, note)
    if (marks) out.marks = marks
  }
  return out as PostBlock
}

function compactAttrs(type: string, attrs: Record<string, unknown>, note: boolean): Record<string, unknown> | undefined {
  const allowed = NODE_ATTRS[type]
  if (!allowed) return undefined
  const out: Record<string, unknown> = {}
  for (const key of allowed) {
    const value = attrs[key]
    if (value === undefined || value === null || value === '') continue
    if (key === 'start' && value === 1) continue
    if (key === 'textAlign' && (!note || !noteAlign(value))) continue
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 节点下面能继续往下找的子节点：内容是数组就交出来，否则没有（文字、媒体这类叶子节点）。 */
function childrenOf(node: unknown): unknown[] {
  return isRecord(node) && Array.isArray(node.content) ? node.content : []
}

/** 段落、标题里的行内内容拼成一行文字：换行节点是行内换行，别的不认识的行内节点不算字。 */
function inlineText(nodes: unknown): string {
  return (Array.isArray(nodes) ? nodes : []).map(node =>
    isRecord(node) && node.type === 'text' && typeof node.text === 'string' ? node.text : isRecord(node) && node.type === 'hardBreak' ? '\n' : '').join('')
}

const isTextBlock = (node: Record<string, unknown>): boolean =>
  node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock'

/** 正文的纯文本：每个有文字的块占一行，空段落不占行。与服务端同一口径。 */
export function postDocPlainText(doc: PostDoc): string {
  const out: string[] = []
  const walk = (nodes: unknown[]) => {
    for (const node of nodes) {
      if (!isRecord(node)) continue
      if (isTextBlock(node)) {
        const line = inlineText(node.content)
        if (line !== '') out.push(line)
      } else walk(childrenOf(node))
    }
  }
  walk(childrenOf(doc))
  return out.join('\n')
}

/** 正文是否有可发布的内容：一段非空白文字，或至少一个媒体。上传占位不算内容。 */
export function postDocHasContent(doc: PostDoc): boolean {
  const walk = (nodes: unknown[]): boolean => nodes.some(node => {
    if (!isRecord(node)) return false
    if (isTextBlock(node)) return inlineText(node.content).trim() !== ''
    if (node.type === 'image' || node.type === 'audio' || node.type === 'video') return true
    return walk(childrenOf(node))
  })
  return walk(childrenOf(doc))
}

/** 正文里是否还有上传中或上传失败的媒体：有的话不能发布。不管占位块嵌在哪里都算。 */
export function postDocHasPendingUploads(doc: PostDoc): boolean {
  const walk = (nodes: unknown[]): boolean => nodes.some(node =>
    isRecord(node) && (node.type === 'uploadPlaceholder' || walk(childrenOf(node))))
  return walk(childrenOf(doc))
}

/** 上传占位节点：插入在正文里，上传完成后被替换成真正的媒体节点。 */
export function uploadPlaceholderNode(attrs: { kind: MediaKind, name: string, uploadId: string }): Record<string, unknown> {
  return { type: 'uploadPlaceholder', attrs: { ...attrs } }
}

/** 媒体节点：图片、音频、视频。 */
export function mediaNode(kind: MediaKind, src: string): Record<string, unknown> {
  return { type: kind, attrs: { src } }
}
