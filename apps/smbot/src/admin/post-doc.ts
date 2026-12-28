/**
 * 优秀实践帖子正文（Tiptap / ProseMirror JSON）的校验、规范化与文本提取。
 * 纯逻辑模块：不依赖 node 与浏览器，接口、存储与前端测试共用同一份规则。
 *
 * 契约：
 * - 后端只接收 JSON，从不接收 HTML。允许的节点：doc / paragraph / heading（2、3 级）/ text /
 *   bulletList / orderedList / listItem / blockquote / codeBlock / hardBreak / horizontalRule /
 *   image / audio / video / uploadPlaceholder；允许的样式：bold / italic / strike / underline / code / link。
 * - 个人笔记明确传入 note 时另支持一级标题、待办列表、表格和文内目录。
 * - 输出是规范化后的紧凑结构：没有取值的属性不写，未知节点、未知属性与未知样式一律不进库。
 *   未知节点当作透明容器：它包着的文字按原位置保留，不丢字；没有文字的未知叶子节点丢弃。
 * - 输出恒为编辑器 schema 能接受的合法结构（文档至少一个段落、列表项首块是段落、代码块里只有文字）。
 * - 媒体地址只认平台内媒体接口（/api/community/media/<两位>/<uuid>.<扩展名>），扩展名必须与节点类型相符；
 *   链接只认不带账号信息的 http / https。外链图片、data: 图片与其它协议的地址不会被保存。
 * - 规模上限（序列化字节数、节点数、嵌套深度、文字总量）任何一项超出都整体拒绝（fail closed），不截断保存。
 */
import { noteColor, noteAlign, type NoteAlign, type NoteColor } from "./note-contract.js"
import type { NoteTable, NoteTaskList, NoteContents, NoteTask, NoteCell, NoteRowBlock } from "./note-contract.js"

export type MediaKind = "image" | "audio" | "video"

/** 媒体接口前缀；地址是「前缀 + 媒体 ID 前两位 / 完整 ID.扩展名」。 */
export const COMMUNITY_MEDIA_PREFIX = "/api/community/media/"

export const MEDIA_EXTENSIONS: Record<MediaKind, readonly string[]> = {
  image: ["png", "jpg", "webp", "gif"],
  audio: ["mp3", "m4a", "wav", "ogg"],
  video: ["mp4", "webm"],
}

const EXTENSION_KIND: ReadonlyMap<string, MediaKind> = new Map(
  (Object.keys(MEDIA_EXTENSIONS) as MediaKind[]).flatMap(kind => MEDIA_EXTENSIONS[kind].map(ext => [ext, kind] as const)),
)

const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
/** 分目录必须是媒体 ID 的前两位：同一个媒体只对应一个地址，媒体 ID 也永远能从地址里取回来。 */
const MEDIA_SRC_RE = new RegExp(`^${COMMUNITY_MEDIA_PREFIX.replaceAll("/", "\\/")}([0-9a-f]{2})/(${UUID_SOURCE})\\.([a-z0-9]+)$`)
/** 帖子 ID 与媒体 ID（记录主键与路径参数共用同一格式）。 */
export const POST_ID_RE = new RegExp(`^${UUID_SOURCE}$`)

/** 标题上限，按 Unicode 码点计（去首尾空白之后）；草稿允许空标题，发布时才要求非空。 */
export const POST_TITLE_MAX = 100
/** 规范化后序列化的字节上限。 */
export const POST_DOC_MAX_BYTES = 512 * 1024
export const POST_DOC_MAX_NODES = 20_000
export const POST_DOC_MAX_DEPTH = 24
/** 全文文字总量上限（UTF-16 码元）；再长的帖子也该拆开发布。 */
export const POST_DOC_MAX_TEXT = 200_000
const ALT_MAX = 500
const UPLOAD_NAME_MAX = 200
const UPLOAD_ERROR_MAX = 300
const HREF_MAX = 2000
const LIST_START_MAX = 999_999
/** 列表摘要与搜索文本的长度上限（码点）。 */
export const POST_SUMMARY_MAX = 120
export const POST_SEARCH_TEXT_MAX = 50_000

export type PostTextMark =
  | { type: "bold" | "italic" | "strike" | "underline" | "code" }
  | { type: "highlight"; attrs: { color: NoteColor } }
  | { type: "link"; attrs: { href: string } }

export interface PostText { type: "text"; text: string; marks?: PostTextMark[] }
export type PostInline = PostText | { type: "hardBreak" }

export type PostMediaBlock = { type: "image"; attrs: { src: string; alt?: string } } | { type: "audio" | "video"; attrs: { src: string } }

export type PostBlock =
  | NoteTaskList<PostBlock>
  | NoteTable<PostBlock>
  | NoteContents
  | { type: "paragraph"; attrs?: { textAlign: NoteAlign }; content?: PostInline[] }
  | { type: "heading"; attrs: { level: 1 | 2 | 3; textAlign?: NoteAlign }; content?: PostInline[] }
  | { type: "codeBlock"; content?: Array<{ type: "text"; text: string }> }
  | { type: "blockquote"; content: PostBlock[] }
  | { type: "bulletList"; content: PostListItem[] }
  | { type: "orderedList"; attrs?: { start: number }; content: PostListItem[] }
  | { type: "horizontalRule" }
  | PostMediaBlock
  | { type: "uploadPlaceholder"; attrs: { kind: MediaKind; name: string; error?: string } }

/** 列表项：首块必为段落（编辑器 schema 的要求），其后可以是任意块。 */
export type PostListItem = { type: "listItem"; content: PostBlock[] }

export type PostDoc = { type: "doc"; content: PostBlock[] }

type PostAnyBlock = PostBlock | PostListItem | NoteTask<PostBlock> | NoteCell<PostBlock> | NoteRowBlock<PostBlock>

export type PostDocErrorCode = "invalid_doc" | "doc_too_large"

/** 正文不合法：结构不是文档（invalid_doc）或超出规模上限（doc_too_large）。两者对外都是 400。 */
export class PostDocError extends Error {
  readonly code: PostDocErrorCode
  constructor(code: PostDocErrorCode) {
    super(code === "doc_too_large" ? "帖子正文超出大小上限" : "帖子正文格式不正确")
    this.name = "PostDocError"
    this.code = code
  }
}

export type PostTitleCheck = { ok: true; value: string } | { ok: false; code: "invalid_title"; error: string }

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === "string" ? value : "")

/** 正文文字里的控制字符：换行与制表符保留，其余（含回车）一律去掉。 */
const TEXT_CONTROLS = /[\u0000-\u0008\u000B-\u000D\u000E-\u001F\u007F-\u009F]/g
/** 短标签（替代文字、文件名、错误说明）里的控制字符全部去掉，标签不换行。 */
const LABEL_CONTROLS = /[\u0000-\u001F\u007F-\u009F]/g

/** 去掉控制字符后截断到给定长度；空串返回 null。 */
function cleanLabel(value: unknown, max: number): string | null {
  const text = str(value).replace(LABEL_CONTROLS, "").slice(0, max)
  return text ? text : null
}

const SIMPLE_MARKS = ["bold", "italic", "strike", "underline", "code"] as const
type SimpleMark = (typeof SIMPLE_MARKS)[number]
const SIMPLE_MARK_SET: ReadonlySet<string> = new Set(SIMPLE_MARKS)
/** 样式按 schema 的固定顺序输出：同一份内容规范化后只有一种写法。 */
const MARK_ORDER = ["link", "highlight", "bold", "italic", "strike", "underline", "code"] as const

/** 链接只认不带账号信息、不含控制字符与空白的 http / https 地址。 */
export function isSafePostHref(href: unknown): href is string {
  if (typeof href !== "string" || href.length === 0 || href.length > HREF_MAX) return false
  if (/[\p{Cc}\p{Zs}\p{Zl}\p{Zp}]/u.test(href)) return false
  if (!/^https?:\/\//i.test(href)) return false
  try {
    const url = new URL(href)
    return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === ""
  } catch {
    return false
  }
}

export interface PostMediaRef { id: string; kind: MediaKind }

/** 从媒体地址取回媒体引用；不是平台内媒体地址，或分目录与 ID 对不上时为 null。 */
export function mediaRefOfSrc(src: unknown): PostMediaRef | null {
  if (typeof src !== "string") return null
  const match = MEDIA_SRC_RE.exec(src)
  if (!match) return null
  const [, dir, id, ext] = match as unknown as [string, string, string, string]
  const kind = EXTENSION_KIND.get(ext)
  if (!kind || !id.startsWith(dir)) return null
  return { id, kind }
}

export function checkPostTitle(raw: unknown): PostTitleCheck {
  if (typeof raw !== "string") return { ok: false, code: "invalid_title", error: "标题必须是字符串" }
  const value = raw.trim()
  if (Array.from(value).length > POST_TITLE_MAX) {
    return { ok: false, code: "invalid_title", error: `标题最多 ${POST_TITLE_MAX} 个字符` }
  }
  // 单行标题里的换行与制表符没有意义：拒掉，避免列表里被折成多行。
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return { ok: false, code: "invalid_title", error: "标题不能包含控制字符或换行" }
  return { ok: true, value }
}

class Sanitizer {
  constructor(private readonly notes: boolean) {}
  private nodes = 0
  private textLength = 0

  private budget(depth: number): void {
    if (++this.nodes > POST_DOC_MAX_NODES || depth > POST_DOC_MAX_DEPTH) throw new PostDocError("doc_too_large")
  }

  private countText(text: string): void {
    this.textLength += text.length
    if (this.textLength > POST_DOC_MAX_TEXT) throw new PostDocError("doc_too_large")
  }

  /**
   * 样式：只认白名单；链接另存 href；同一类样式只保留一个，按固定顺序输出。
   * 代码样式与其它样式互斥（编辑器里就是这样）：带代码样式的文字只留代码样式，否则编辑器打不开这份正文。
   */
  private marks(input: unknown): PostTextMark[] | undefined {
    if (!Array.isArray(input)) return undefined
    const byType = new Map<string, PostTextMark>()
    for (const mark of input) {
      if (!isObj(mark)) continue
      const type = str(mark.type)
      if (SIMPLE_MARK_SET.has(type)) byType.set(type, { type: type as SimpleMark })
      else if (this.notes && type === "highlight") {
        const color = isObj(mark.attrs) && noteColor(mark.attrs.color)
        if (color) byType.set(type, { type, attrs: { color } })
      } else if (type === "link") {
        const href = isObj(mark.attrs) ? mark.attrs.href : undefined
        if (isSafePostHref(href)) byType.set(type, { type, attrs: { href } })
      }
    }
    if (byType.has("code")) return [{ type: "code" }]
    const out = MARK_ORDER.flatMap(name => {
      const mark = byType.get(name)
      return mark ? [mark] : []
    })
    return out.length > 0 ? out : undefined
  }

  /**
   * 行内内容：文字与换行。其它节点按透明容器处理，深处的文字一并取上来，不丢字。
   * @param newlineAsText 代码块里把换行写成文字里的 \n（schema 不允许代码块出现换行节点）。
   */
  private inlines(input: unknown, depth: number, newlineAsText = false): PostInline[] {
    if (!Array.isArray(input)) return []
    const out: PostInline[] = []
    for (const item of input) {
      if (!isObj(item)) continue
      this.budget(depth)
      const type = str(item.type)
      if (type === "text") {
        const text = str(item.text).replace(TEXT_CONTROLS, "")
        if (!text) continue
        this.countText(text)
        const marks = this.marks(item.marks)
        out.push(marks ? { type: "text", text, marks } : { type: "text", text })
      } else if (type === "hardBreak") {
        out.push(newlineAsText ? { type: "text", text: "\n" } : { type: "hardBreak" })
      } else if (Array.isArray(item.content)) {
        out.push(...this.inlines(item.content, depth + 1, newlineAsText))
      }
    }
    return out
  }

  private listItem(content: unknown, depth: number): PostListItem {
    const blocks = this.blocks(content, depth)
    // 首块必须是段落：没有内容给一个空段落，首块是别的块时在前面补一个空段落。
    if (blocks.length === 0 || blocks[0]!.type !== "paragraph") blocks.unshift({ type: "paragraph" })
    return { type: "listItem", content: blocks }
  }

  /** 列表里只放列表项；直接落在列表里的其它块各自包成一个列表项。 */
  private listItems(input: unknown, depth: number): PostListItem[] {
    if (!Array.isArray(input)) return []
    const out: PostListItem[] = []
    for (const item of input) {
      if (!isObj(item)) continue
      if (str(item.type) === "listItem") out.push(this.listItem(item.content, depth))
      else for (const block of this.blocks([item], depth)) out.push({ type: "listItem", content: [block] })
    }
    return out
  }

  // 只在个人笔记启用。结构节点同样受正文深度、节点数和文字预算约束。
  private noteBlock(type: string, content: unknown, depth: number): NoteTable<PostBlock> | NoteTaskList<PostBlock> | NoteContents | undefined {
    if (type === "noteContents") return { type }
    if (type !== "taskList" && type !== "table") return
    if (!Array.isArray(content) || !content.length) throw new PostDocError("invalid_doc")
    if (type === "taskList") {
      const tasks = content.map((item): NoteTask<PostBlock> => {
        this.budget(depth + 1)
        if (!isObj(item) || item.type !== "taskItem" || !isObj(item.attrs) || typeof item.attrs.checked !== "boolean")
          throw new PostDocError("invalid_doc")
        return { type: "taskItem", attrs: { checked: item.attrs.checked }, content: this.listItem(item.content, depth + 2).content }
      })
      return { type, content: tasks }
    }
    let width = 0
    const rows = content.map((row): NoteRowBlock<PostBlock> => {
      this.budget(depth + 1)
      if (!isObj(row) || row.type !== "tableRow" || !Array.isArray(row.content) || !row.content.length ||
          (width && width !== row.content.length)) throw new PostDocError("invalid_doc")
      width = row.content.length
      const cells = row.content.map((cell): NoteCell<PostBlock> => {
        this.budget(depth + 2)
        if (!isObj(cell) || (cell.type !== "tableCell" && cell.type !== "tableHeader")) throw new PostDocError("invalid_doc")
        const blocks = this.blocks(cell.content, depth + 3)
        if (!blocks.length) throw new PostDocError("invalid_doc")
        return { type: cell.type, content: blocks }
      })
      return { type: "tableRow", content: cells }
    })
    return { type, content: rows }
  }

  private media(attrs: unknown, type: "image" | "audio" | "video"): PostMediaBlock | null {
    const src = isObj(attrs) ? attrs.src : undefined
    const ref = mediaRefOfSrc(src)
    // 不是平台内媒体地址、或扩展名与节点类型不符（把音频地址塞进图片节点）：整个节点丢弃。
    if (!ref || ref.kind !== type || typeof src !== "string") return null
    if (type === "image") {
      const alt = cleanLabel(isObj(attrs) ? attrs.alt : undefined, ALT_MAX)
      return alt ? { type, attrs: { src, alt } } : { type, attrs: { src } }
    }
    return { type, attrs: { src } }
  }

  private uploadPlaceholder(attrs: unknown): PostBlock | null {
    if (!isObj(attrs)) return null
    const kind = attrs.kind
    if (kind !== "image" && kind !== "audio" && kind !== "video") return null
    const name = cleanLabel(attrs.name, UPLOAD_NAME_MAX) ?? ""
    const error = cleanLabel(attrs.error, UPLOAD_ERROR_MAX)
    return { type: "uploadPlaceholder", attrs: error ? { kind, name, error } : { kind, name } }
  }

  /** 块级内容。直接落在块位置的行内内容（文字、换行）收进一个段落。 */
  blocks(input: unknown, depth: number): PostBlock[] {
    if (!Array.isArray(input)) return []
    const out: PostBlock[] = []
    let inlineBuffer: PostInline[] = []
    const flush = () => {
      if (inlineBuffer.length > 0) {
        out.push({ type: "paragraph", content: inlineBuffer })
        inlineBuffer = []
      }
    }
    for (const item of input) {
      if (!isObj(item)) continue
      this.budget(depth)
      const type = str(item.type)
      const content = item.content
      const attrs = isObj(item.attrs) ? item.attrs : {}
      switch (type) {
        case "text":
        case "hardBreak":
          // 行内节点在这里计一次数，交给 inlines 时会再计一次：只影响预算，不影响结果。
          inlineBuffer.push(...this.inlines([item], depth))
          break
        case "paragraph":
        case "heading": {
          flush()
          const inlines = this.inlines(content, depth + 1)
          const filled = inlines.length > 0 ? { content: inlines } : {}
          const level = this.notes && attrs.level === 1 ? 1 : attrs.level === 3 ? 3 : 2
          const textAlign = this.notes ? noteAlign(attrs.textAlign) : undefined
          if (type === "heading") out.push({ type, attrs: textAlign ? { level, textAlign } : { level }, ...filled })
          else out.push(textAlign ? { type, attrs: { textAlign }, ...filled } : { type, ...filled })
          break
        }
        case "codeBlock": {
          flush()
          // 代码块里只留纯文字：样式（加粗、链接等）在代码里没有意义。
          const text = this.inlines(content, depth + 1, true)
            .map((inline): { type: "text"; text: string } => ({ type: "text", text: inline.type === "text" ? inline.text : "\n" }))
          out.push(text.length > 0 ? { type, content: text } : { type })
          break
        }
        case "blockquote": {
          flush()
          const inner = this.blocks(content, depth + 1)
          // 空引用没有内容可显示，schema 也不接受：丢弃。
          if (inner.length > 0) out.push({ type, content: inner })
          break
        }
        case "bulletList":
        case "orderedList": {
          flush()
          // 列表每嵌套一层算一层深度：否则层层相套的列表不受深度上限约束。
          const items = this.listItems(content, depth + 1)
          if (items.length === 0) break
          const start = attrs.start
          const startAttr = typeof start === "number" && Number.isSafeInteger(start) && start >= 0 && start <= LIST_START_MAX && start !== 1
          out.push(type === "orderedList" && startAttr ? { type, attrs: { start }, content: items } : { type, content: items })
          break
        }
        case "image":
        case "audio":
        case "video": {
          flush()
          const media = this.media(attrs, type)
          if (media) out.push(media)
          break
        }
        case "uploadPlaceholder": {
          flush()
          const placeholder = this.uploadPlaceholder(attrs)
          if (placeholder) out.push(placeholder)
          break
        }
        case "horizontalRule":
          flush()
          out.push({ type })
          break
        default:
          if (this.notes) {
            const block = this.noteBlock(type, content, depth)
            if (block) {
              flush()
              out.push(block)
              break
            }
          }
          // 未知节点、放错位置的列表项与文档：当作透明容器，里面包着的块按原位置保留。
          if (Array.isArray(content)) {
            flush()
            out.push(...this.blocks(content, depth + 1))
          }
      }
    }
    flush()
    return out
  }
}

const encoder = new TextEncoder()

/**
 * 把任意输入收敛成规范化文档：非对象输入按空文档处理。
 * 超出规模上限时抛 PostDocError，调用方不得截断保存。
 */
export function sanitizePostDoc(value: unknown, mode: "post" | "note" = "post"): PostDoc {
  const content = isObj(value) && Array.isArray(value.content) ? value.content : []
  const sanitizer = new Sanitizer(mode === "note")
  let blocks: PostBlock[]
  try {
    blocks = sanitizer.blocks(content, 0)
  } catch (error) {
    // 超限按超限拒绝；其余意外错误（比如递归过深）同样按不合法拒绝，绝不部分保存。
    throw error instanceof PostDocError ? error : new PostDocError("invalid_doc")
  }
  const doc: PostDoc = { type: "doc", content: blocks.length > 0 ? blocks : [{ type: "paragraph" }] }
  if (encoder.encode(JSON.stringify(doc)).length > POST_DOC_MAX_BYTES) throw new PostDocError("doc_too_large")
  return doc
}

const inlineText = (nodes: readonly PostInline[] | undefined): string =>
  (nodes ?? []).map(node => (node.type === "text" ? node.text : "\n")).join("")

/** 会包着其它块的节点及其子块；其余节点返回空数组。 */
function childrenOf(node: PostAnyBlock): readonly PostAnyBlock[] {
  switch (node.type) {
    case "blockquote":
    case "taskList":
    case "taskItem":
    case "table":
    case "tableRow":
    case "tableHeader":
    case "tableCell":
    case "listItem":
    case "bulletList":
    case "orderedList":
      return node.content
    default:
      return []
  }
}

/** 正文纯文本：块之间换行，列表项各占一行；媒体、分隔线、上传占位与空段落不产生空行。 */
export function postDocPlainText(doc: PostDoc): string {
  const out: string[] = []
  const push = (line: string) => {
    if (line !== "") out.push(line)
  }
  const walk = (nodes: readonly PostAnyBlock[]) => {
    for (const node of nodes) {
      if (node.type === "paragraph" || node.type === "heading") push(inlineText(node.content))
      else if (node.type === "codeBlock") push(node.content?.map(text => text.text).join("") ?? "")
      else walk(childrenOf(node))
    }
  }
  walk(doc.content)
  return out.join("\n")
}

/** 把连续空白折成一个空格：摘要与搜索文本都基于它，纯空白的文档折完是空串。 */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function clip(text: string, max: number): string {
  const points = Array.from(text)
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : text
}

/** 列表摘要：正文去掉多余空白后的开头，超出长度以省略号收尾；没有文字时为空串。 */
export function postDocSummary(doc: PostDoc): string {
  return clip(collapse(postDocPlainText(doc)), POST_SUMMARY_MAX)
}

/** 搜索文本：与摘要同一口径，只是上限更长。 */
export function postDocSearchText(doc: PostDoc): string {
  return clip(collapse(postDocPlainText(doc)), POST_SEARCH_TEXT_MAX)
}

/** 正文是否有可发布的内容：一段非空白文字，或至少一个媒体。上传占位不算内容。 */
export function postDocHasContent(doc: PostDoc): boolean {
  const walk = (nodes: readonly PostAnyBlock[]): boolean => nodes.some(node => {
    switch (node.type) {
      case "paragraph":
      case "heading":
        return inlineText(node.content).trim() !== ""
      case "codeBlock":
        return (node.content ?? []).some(text => text.text.trim() !== "")
      case "image":
      case "audio":
      case "video":
        return true
      default:
        return walk(childrenOf(node))
    }
  })
  return walk(doc.content)
}

/** 正文引用的全部媒体（按「种类 + ID」去重，按出现顺序）。同一条媒体以不同种类出现时各算一条，校验时逐条核对。 */
export function postDocMediaRefs(doc: PostDoc): PostMediaRef[] {
  const refs = new Map<string, PostMediaRef>()
  const walk = (nodes: readonly PostAnyBlock[]) => {
    for (const node of nodes) {
      if (node.type === "image" || node.type === "audio" || node.type === "video") {
        const ref = mediaRefOfSrc(node.attrs.src)
        if (ref && !refs.has(`${ref.kind}:${ref.id}`)) refs.set(`${ref.kind}:${ref.id}`, ref)
      } else walk(childrenOf(node))
    }
  }
  walk(doc.content)
  return [...refs.values()]
}

/** 各类媒体的出现次数，列表行上显示「3 图 · 1 视频」用。 */
export function postDocMediaCounts(doc: PostDoc): Record<MediaKind, number> {
  const counts: Record<MediaKind, number> = { image: 0, audio: 0, video: 0 }
  const walk = (nodes: readonly PostAnyBlock[]) => {
    for (const node of nodes) {
      if (node.type === "image" || node.type === "audio" || node.type === "video") counts[node.type] += 1
      else walk(childrenOf(node))
    }
  }
  walk(doc.content)
  return counts
}

/** 正文里是否还有上传占位（上传中或上传失败的媒体）：有的话不能发布。 */
export function postDocHasPendingUploads(doc: PostDoc): boolean {
  const walk = (nodes: readonly PostAnyBlock[]): boolean => nodes.some(node =>
    node.type === "uploadPlaceholder" || walk(childrenOf(node)))
  return walk(doc.content)
}
