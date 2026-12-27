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

export const blocks = [
  ['paragraph', '文本', '普通段落', '', 'text paragraph'],
  ['h1', '标题 1', '大号章节标题', '#', 'heading 1 一级标题'],
  ['h2', '标题 2', '中号章节标题', '##', 'heading 2 二级标题'],
  ['h3', '标题 3', '小号章节标题', '###', 'heading 3 三级标题'],
  ['bulletList', '项目列表', '无序列表', '-', 'bullet list'],
  ['orderedList', '编号列表', '有序步骤', '1.', 'numbered ordered list 有序列表'],
  ['taskList', '待办列表', '用复选框跟踪任务', '[ ]', 'to-do todo task list 任务清单'],
  ['blockquote', '引用', '突出显示一段引文', '>', 'quote'],
  ['codeBlock', '代码块', '等宽显示代码或命令', '```', 'code block'],
  ['horizontalRule', '分隔线', '用横线分隔章节', '---', 'divider hr'],
  ['table', '表格', '插入带表头的表格', '', 'table'],
  ['noteContents', '目录', '跳转到文档中的各级标题', '', 'contents toc 大纲'],
] as const

export type BlockCommand = (typeof blocks)[number][0]

export function matchingBlocks(query: string) {
  const search = query.toLowerCase().replaceAll(' ', '')
  return blocks.filter((row) => row.some((value) => value.toLowerCase().replaceAll(' ', '').includes(search)))
}

/** 仅匹配从段首到光标的命令。路径、选区、代码和没有匹配项的文本按普通输入处理。 */
export function slashRange({ selection }: EditorState) {
  const { empty, $from, from } = selection
  if (
    !empty ||
    $from.parent.type.name !== 'paragraph' ||
    $from.parentOffset !== $from.parent.content.size ||
    $from.parentOffset > 32
  )
    return
  const text = $from.parent.textBetween(0, $from.parentOffset, undefined, '\n')
  if (!text.startsWith('/') || text.includes('/', 1)) return
  const query = text.slice(1)
  if (query && (!query.trim() || !matchingBlocks(query).length)) return
  return { from: $from.start(), to: from, query }
}
