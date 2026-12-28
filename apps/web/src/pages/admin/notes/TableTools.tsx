import { useEditorState, type Editor } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import { Columns3, Columns2PlusRight, PanelTop, Rows3, Rows2PlusBottom, Trash2 } from 'lucide-react'
import { Frame } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Separator } from '@/components/ui/separator'

function selectedTable(editor: Editor) {
  const { $from } = editor.state.selection
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === 'table') return $from.before(depth)
  }
}

export function TableTools({ editor, scroll }: { editor: Editor; scroll: HTMLElement }) {
  const header = useEditorState({
    editor,
    selector: ({ editor }) => {
      const pos = selectedTable(editor)
      return pos != null && editor.state.doc.nodeAt(pos)?.firstChild?.firstChild?.type.name === 'tableHeader'
    },
  })
  return (
    <BubbleMenu
      editor={editor}
      pluginKey="noteTableTools"
      className="z-20"
      updateDelay={80}
      options={{ scrollTarget: scroll, placement: 'top-start', offset: 4, flip: true, shift: { padding: 8 } }}
      shouldShow={({ view, state }) =>
        (view.hasFocus() || !!view.dom.parentElement?.querySelector('[aria-expanded="true"]')) &&
        editor.isEditable &&
        state.selection.empty &&
        selectedTable(editor) != null
      }
      getReferencedVirtualElement={() => {
        const pos = selectedTable(editor)
        const element = pos != null && editor.view.nodeDOM(pos)
        return element instanceof HTMLElement ? element : null
      }}
    >
      <Frame variant="inverse" spacing="xs" className="w-fit">
        <div role="group" aria-label="表格操作" className="flex items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title="下方添加行"
            aria-label="下方添加行"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().addRowAfter().run()}
          >
            <Rows2PlusBottom />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title="右侧添加列"
            aria-label="右侧添加列"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().addColumnAfter().run()}
          >
            <Columns2PlusRight />
          </Button>
          <Separator orientation="vertical" />
          <Button
            type="button"
            variant={header ? 'secondary' : 'ghost'}
            size="icon-sm"
            title="表头行"
            aria-label="表头行"
            aria-pressed={header}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().toggleHeaderRow().run()}
          >
            <PanelTop />
          </Button>
          <Separator orientation="vertical" />
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild onPointerDownCapture={(e) => e.currentTarget.focus({ preventScroll: true })}>
              <Button type="button" variant="ghost" size="icon-sm" title="删除" aria-label="表格删除选项">
                <Trash2 />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" onCloseAutoFocus={(e) => e.preventDefault()}>
              <DropdownMenuLabel>删除</DropdownMenuLabel>
              <DropdownMenuItem
                onSelect={() => {
                  editor.chain().focus().deleteRow().run()
                }}
              >
                <Rows3 />
                删除行
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  editor.chain().focus().deleteColumn().run()
                }}
              >
                <Columns3 />
                删除列
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => {
                  editor.chain().focus().deleteTable().run()
                }}
              >
                <Trash2 />
                删除表格
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </Frame>
    </BubbleMenu>
  )
}
