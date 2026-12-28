import { Extension, Mark, type Editor } from '@tiptap/react'
import { Fragment, type ResolvedPos } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { Plugin, PluginKey, Selection, TextSelection, type EditorState } from '@tiptap/pm/state'
import { closeHistory } from '@tiptap/pm/history'
import { noteColor, noteAlign } from '../../../../../smbot/src/admin/note-contract'

export const Highlight = Mark.create({
  name: 'highlight',
  addAttributes() {
    return {
      color: {
        default: 'yellow',
        parseHTML: (element) => noteColor(element.dataset.color) ?? 'yellow',
        renderHTML: (attrs) => ({ 'data-color': noteColor(attrs.color) ?? 'yellow' }),
      },
    }
  },
  parseHTML: () => [{ tag: 'mark' }],
  renderHTML: ({ HTMLAttributes }) => ['mark', HTMLAttributes, 0],
})

export function alignText(editor: Editor, alignment: string) {
  if (!editor.isEditable) return false
  const {
    tr,
    selection: { from, to },
  } = editor.state
  const textAlign = noteAlign(alignment) ?? null
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (['heading', 'paragraph'].includes(node.type.name) && node.attrs.textAlign !== textAlign)
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, textAlign })
  })
  if (tr.docChanged) editor.view.dispatch(tr)
  return editor.commands.focus()
}

export type Action = 'duplicate' | 'delete' | 'up' | 'down' | 'insert' | { gap: number }

/** 手柄跟随第一层列表项。表格、引用和嵌套内容随所属块一起操作。 */
export function blockStart(hit: ResolvedPos) {
  if (hit.depth >= 2 && ['listItem', 'taskItem'].includes(hit.node(2).type.name)) return hit.before(2)
  return hit.depth ? hit.before(1) : hit.pos
}

/** 块起点和拖放间隙都用原文中的位置表示，删除后用 mapping 换算落点。 */
export function blockTransaction(state: EditorState, pos: number, action: Action) {
  const { doc, schema } = state
  if (!Number.isInteger(pos) || pos < 0 || pos >= doc.content.size) return
  const start = doc.resolve(pos)
  const { parent, nodeAfter: node } = start
  if (!node || start.depth > 1 || (start.depth === 1 && !['listItem', 'taskItem'].includes(node.type.name))) return
  const index = start.index()
  const end = pos + node.nodeSize
  const item = start.depth === 1
  const tr = closeHistory(state.tr)
  let target = pos
  if (action === 'insert') {
    const paragraph = schema.nodes.paragraph.create(null, schema.text('/'))
    const empty = node.type.name === 'paragraph' && !node.content.size
    const emptyItem = item && node.childCount === 1 && !node.firstChild?.content.size
    target = empty || emptyItem ? pos : end
    if (emptyItem) tr.replaceWith(pos + 1, end - 1, paragraph)
    else tr.replaceWith(target, empty ? end : target, item ? node.type.create(null, paragraph) : paragraph)
    return tr.setSelection(TextSelection.create(tr.doc, target + (item ? 3 : 2))).scrollIntoView()
  }
  const onlyItem = item && parent.childCount === 1
  if (action === 'duplicate') {
    tr.insert(end, node)
    target = end
  } else if (action === 'delete') {
    target = onlyItem ? pos - 1 : pos
    tr.delete(target, onlyItem ? end + 1 : end)
  } else {
    const neighbor = action === 'up' ? index - 1 : index + 2
    if (typeof action === 'string' && (neighbor < 0 || neighbor > parent.childCount)) return
    const gap = typeof action === 'string' ? start.posAtIndex(neighbor) : action.gap
    if (!Number.isInteger(gap) || gap < 0 || gap > doc.content.size || (gap >= pos && gap <= end)) return
    const dest = doc.resolve(gap)
    if (
      dest.depth > 1 ||
      (dest.depth === 1 && (!item || !dest.parent.canReplaceWith(dest.index(), dest.index(), node.type)))
    )
      return
    if (onlyItem && (gap === pos - 1 || gap === end + 1)) return
    tr.delete(onlyItem ? pos - 1 : pos, onlyItem ? end + 1 : end)
    target = tr.mapping.map(gap)
    tr.insert(target, item && dest.depth === 0 ? parent.copy(Fragment.from(node)) : node)
  }
  return tr.setSelection(Selection.near(tr.doc.resolve(target))).scrollIntoView()
}

export function actOnBlock(editor: Editor, pos: number, action: Action) {
  if (!editor.isEditable) return false
  const tr = blockTransaction(editor.state, pos, action)
  if (!tr) return false
  editor.view.dispatch(tr)
  editor.view.focus()
  return true
}

// 编辑器会清理直接写到正文 DOM 的属性。使用装饰，反馈不进入正文、历史或保存请求。
type Cue = { pos: number; mode: 'selected' | 'dragging' }
export const blockCue = new PluginKey<Cue | null>('noteBlockCue')
const feedback = new Plugin<Cue | null>({
  key: blockCue,
  state: {
    init: () => null,
    apply: (tr, prev) => (tr.docChanged ? null : tr.getMeta(blockCue) === undefined ? prev : tr.getMeta(blockCue)),
  },
  props: {
    decorations(state) {
      const cue = blockCue.getState(state)
      if (!cue) return null
      const node = state.doc.nodeAt(cue.pos)
      if (!node) return null
      return DecorationSet.create(state.doc, [
        Decoration.node(cue.pos, cue.pos + node.nodeSize, { ['data-note-' + cue.mode]: 'true' }),
      ])
    },
  },
})

export const BlockEditing = Extension.create({
  name: 'noteBlocks',
  addProseMirrorPlugins: () => [feedback],
  addGlobalAttributes() {
    return [
      {
        types: ['heading', 'paragraph'],
        attributes: {
          textAlign: {
            default: null,
            parseHTML: (element) => noteAlign(element.style.textAlign) ?? null,
            renderHTML: (attrs) => (noteAlign(attrs.textAlign) ? { style: 'text-align: ' + attrs.textAlign } : {}),
          },
        },
      },
    ]
  },
  addKeyboardShortcuts() {
    const block = (action: Action) => {
      const { selection } = this.editor.state
      if (!this.editor.isEditable || blockStart(selection.$from) !== blockStart(selection.$to)) return false
      return actOnBlock(this.editor, blockStart(selection.$from), action)
    }
    return {
      'Mod-d': () => block('duplicate'),
      'Mod-Shift-ArrowUp': () => block('up'),
      'Mod-Shift-ArrowDown': () => block('down'),
      'Mod-Shift-l': () => alignText(this.editor, 'left'),
      'Mod-Shift-e': () => alignText(this.editor, 'center'),
      'Mod-Shift-r': () => alignText(this.editor, 'right'),
      'Mod-j': () => alignText(this.editor, 'justify'),
    }
  },
})
