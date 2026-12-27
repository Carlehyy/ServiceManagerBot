import type { EditorState } from '@tiptap/pm/state'

export const titleLimit = 120

/** 单行标题按接口的 UTF-16 长度计数，替换选区时也要保留两侧原文。 */
export function titlePaste(text: string, { doc, selection }: EditorState) {
  const free = titleLimit - doc.textContent.length + selection.to - selection.from
  return text
    .replace(/\p{Cc}+/gu, ' ')
    .slice(0, Math.max(0, free))
    .replace(/[\uD800-\uDBFF]$/, '')
}

/** 只在段落中仅有一个斜杠且光标紧随其后时，把它当作格式命令。 */
export function slashRange({ selection }: EditorState) {
  const { empty, $from, from } = selection
  if (empty && $from.parent.type.name === 'paragraph' && $from.parentOffset === 1 && $from.parent.textContent === '/') {
    return { from: from - 1, to: from }
  }
}
