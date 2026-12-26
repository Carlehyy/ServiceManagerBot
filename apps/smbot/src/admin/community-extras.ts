import { isCoverIndex } from "./community-materials.js"
import { mediaRefOfSrc, POST_ID_RE } from "./post-doc.js"

export const topics = ["效率工具", "事件响应", "知识管理", "客户沟通", "项目协作", "其他"]
export interface Attachment {
  id: string
  name: string
  size: number
}
export interface PostExtras {
  topic: string
  summary: string
  weekly: boolean
  cover: string | number | null
  attachments: Attachment[]
}

export function attachmentName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= 150 &&
    name.trim() === name &&
    !/^[.]|[\\/:*?"<>|\p{Cc}\p{Cf}]|^(con|prn|aux|nul|com\d|lpt\d)\./iu.test(name) &&
    /^.+\.(pdf|docx?|xlsx?|pptx?|md|csv|txt|jpe?g|png|webp|zip)$/i.test(name)
  )
}

// 文件统一以二进制下载，不把 Office / ZIP 容器当成可在浏览器内显示的文档。
export function matchesAttachment(name: string, head: Buffer, imageMime?: string): boolean {
  const ext = name.split(".").pop()!.toLowerCase()
  const prefix = head.toString("latin1")
  switch (ext) {
    case "pdf":
      return prefix.startsWith("%PDF-")
    case "zip":
      return /^PK(\x03\x04|\x05\x06|\x07\x08)/.test(prefix)
    case "xlsx":
    case "docx":
    case "pptx":
      return prefix.startsWith("PK\x03\x04")
    case "xls":
    case "doc":
    case "ppt":
      return prefix.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
    case "csv":
    case "txt":
    case "md":
      return !/[\x00-\x08\x0b\x0e-\x1f]/.test(prefix) && !prefix.startsWith("MZ")
    default:
      return imageMime === "image/" + (ext === "jpg" ? "jpeg" : ext)
  }
}

export function parseExtras(input: unknown): PostExtras | null {
  if (!input || typeof input !== "object") return null
  const { topic, summary, weekly, cover, attachments } = input as PostExtras
  if (!topics.includes(topic) || typeof summary !== "string" || summary.length > 140 || typeof weekly !== "boolean") return null
  if (cover !== null && !isCoverIndex(cover) && mediaRefOfSrc(cover)?.kind !== "image") return null
  const coverId = mediaRefOfSrc(cover)?.id
  if (!Array.isArray(attachments) || attachments.length > 5) return null
  const files: Attachment[] = []
  for (const file of attachments) {
    if (
      !file ||
      typeof file.id !== "string" ||
      file.id === coverId ||
      !POST_ID_RE.test(file.id) ||
      !attachmentName(file.name) ||
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      files.some((f) => f.id === file.id || f.name === file.name)
    )
      return null
    files.push({ id: file.id, name: file.name, size: file.size })
  }
  return { topic, summary, weekly, cover, attachments: files }
}

export function storedExtras(raw: unknown): PostExtras | null {
  if (raw == null) return null
  const extras = parseExtras(JSON.parse(String(raw)))
  if (!extras) throw new Error("案例资料损坏")
  return extras
}

/** 按运行主机的本地周一零时统计话题，旧案例仍可在主列表阅读。 */
export function weekStart(now: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
}

export function extraIds(extras: PostExtras | null): string[] {
  const cover = mediaRefOfSrc(extras?.cover)
  return [...(cover ? [cover.id] : []), ...(extras?.attachments.map((f) => f.id) ?? [])]
}
