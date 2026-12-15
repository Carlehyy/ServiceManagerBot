import { isRecord, PushError } from "./errors.js"

export const MESSAGE_TEXT_MAX = 6000
const MAX_NODES = 2400
const MAX_DEPTH = 12

function invalidDocument(): never {
  throw new PushError(400, "invalid_document", "消息仅支持段落、粗体、斜体和列表，请简化格式后重试")
}

export function validateMessageText(input: unknown): string {
  if (typeof input !== "string") throw new PushError(400, "invalid_text", "请输入消息正文")
  const normalized = input.replace(/\r\n?/g, "\n")
  if (/[\x00-\x08\x0b-\x1f\x7f\uD800-\uDFFF]/u.test(normalized)) {
    throw new PushError(400, "invalid_text", "正文包含不支持的字符")
  }
  const text = normalized.trim()
  if (!text) throw new PushError(400, "empty_text", "请输入消息正文")
  if (text.length > MESSAGE_TEXT_MAX) throw new PushError(400, "text_too_long", `纯文本不能超过 ${MESSAGE_TEXT_MAX} 字符`)
  return text
}

/** 仅解析编辑器约定的结构；预览与实际投递共用此处生成的纯文本。 */
export function documentToMessage(input: unknown): string {
  let nodes = 0
  let textLength = 0
  function visit(value: unknown, types: readonly string[], depth = 0): string {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES || !isRecord(value)
      || typeof value.type !== "string" || !types.includes(value.type)) invalidDocument()
    const { type, content, marks, attrs, text } = value
    const inline = type === "text" || type === "hardBreak"
    if (Object.keys(value).some((key) => !["type", "content", "marks", "attrs", "text"].includes(key))
      || (attrs !== undefined && type !== "orderedList") || (marks !== undefined && !inline)
      || (text !== undefined && type !== "text")) invalidDocument()
    if (inline) {
      if (content !== undefined || (marks !== undefined && (!Array.isArray(marks) || marks.length > 2
        || marks.some((mark) => !isRecord(mark) || Object.keys(mark).length !== 1 || (mark.type !== "bold" && mark.type !== "italic"))))) invalidDocument()
      if (type === "hardBreak") return "\n"
      if (typeof text !== "string") invalidDocument()
      textLength += text.length
      if (textLength > MESSAGE_TEXT_MAX) throw new PushError(400, "text_too_long", `纯文本不能超过 ${MESSAGE_TEXT_MAX} 字符`)
      return text
    }
    if (content !== undefined && !Array.isArray(content)) invalidDocument()
    const children: unknown[] = content ?? []
    if (type === "paragraph") return children.map((child) => visit(child, ["text", "hardBreak"], depth + 1)).join("")
    if (type === "doc" || type === "listItem") {
      if (type === "listItem" && (!isRecord(children[0]) || children[0].type !== "paragraph")) invalidDocument()
      return children.map((child) => visit(child, ["paragraph", "bulletList", "orderedList"], depth + 1)).join("\n")
    }
    if (!children.length) invalidDocument()
    let start = 1
    if (attrs !== undefined) {
      if (!isRecord(attrs) || Object.keys(attrs).some((key) => key !== "start" && key !== "type")
        || (attrs.type !== undefined && attrs.type !== null && attrs.type !== "1")) invalidDocument()
      if (attrs.start !== undefined) {
        if (typeof attrs.start !== "number" || !Number.isInteger(attrs.start) || attrs.start < 1 || attrs.start > 100_000) invalidDocument()
        start = attrs.start
      }
    }
    return children.map((child, i) => {
      const prefix = type === "orderedList" ? `${start + i}. ` : "- "
      const body = visit(child, ["listItem"], depth + 1).replaceAll("\n", `\n${" ".repeat(prefix.length)}`)
      return `${prefix}${body}`
    }).join("\n")
  }
  return validateMessageText(visit(input, ["doc"]))
}
