import { createContext, useContext } from 'react'
import {
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditorState,
  type Editor,
  type NodeViewProps,
} from '@tiptap/react'
import { Button } from '@/components/ui/button'

export const DocumentName = createContext('')

export function useHeadings(editor: Editor) {
  return useEditorState({
    editor,
    selector: ({ editor }) => {
      const rows: { pos: number; label: string; level: number }[] = []
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading' && node.textContent.trim())
          rows.push({ pos, label: node.textContent, level: node.attrs.level })
      })
      return rows
    },
  })
}

function Contents({ editor }: NodeViewProps) {
  const title = useContext(DocumentName)
  const headings = useHeadings(editor)
  return (
    <NodeViewWrapper contentEditable={false} className="my-4">
      <nav aria-label="文内目录" className="flex flex-col items-start gap-1 border-l-2 pl-3">
        <span className="text-sm font-medium text-muted-foreground">目录</span>
        {[{ pos: -1, level: 1, label: title || '未命名笔记' }, ...headings].map(({ pos, label, level }) => (
          <Button
            key={pos}
            type="button"
            variant="link"
            size="sm"
            className={level === 1 ? 'max-w-full' : level === 2 ? 'ml-3 max-w-[95%]' : 'ml-6 max-w-[90%]'}
            onClick={() => {
              const target = pos === -1 ? editor.view.dom.closest('[data-note-scroll]') : editor.view.nodeDOM(pos)
              if (target instanceof HTMLElement) {
                if (pos === -1) target.scrollTop = 0
                else target.scrollIntoView({ block: 'start' })
              }
            }}
          >
            <span className="truncate">{label}</span>
          </Button>
        ))}
      </nav>
    </NodeViewWrapper>
  )
}

export const NoteContents = Node.create({
  name: 'noteContents',
  group: 'block',
  atom: true,
  parseHTML: () => [{ tag: 'div[data-note-contents]' }],
  renderHTML: () => ['div', { 'data-note-contents': '' }],
  addNodeView() {
    return ReactNodeViewRenderer(Contents)
  },
})
