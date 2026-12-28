import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, hide, offset, shift, size } from '@floating-ui/dom'
import { useEditorState, type Editor } from '@tiptap/react'
import {
  CodeXml,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListChecks,
  ListOrdered,
  ListTree,
  Minus,
  Quote,
  Table2,
  Type,
} from 'lucide-react'
import { IconTile } from '@/components/reui/icon-tile'
import { Frame } from '@/components/reui/frame'
import { Command, CommandGroup, CommandItem, CommandList, CommandShortcut } from '@/components/ui/command'
import { matchingBlocks, slashRange, type BlockCommand } from './documentEditing'

export const icons = {
  paragraph: Type,
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  bulletList: List,
  orderedList: ListOrdered,
  taskList: ListChecks,
  blockquote: Quote,
  codeBlock: CodeXml,
  horizontalRule: Minus,
  table: Table2,
  noteContents: ListTree,
}

function insertBlock(editor: Editor, key: BlockCommand) {
  const range = slashRange(editor.state)
  if (!range || !editor.isEditable) return
  const chain = editor.chain().focus().deleteRange(range)
  switch (key) {
    case 'paragraph':
      return chain.clearNodes().setParagraph().run()
    case 'h1':
      return chain.setHeading({ level: 1 }).run()
    case 'h2':
      return chain.setHeading({ level: 2 }).run()
    case 'h3':
      return chain.setHeading({ level: 3 }).run()
    case 'bulletList':
      return chain.toggleBulletList().run()
    case 'orderedList':
      return chain.toggleOrderedList().run()
    case 'taskList':
      return chain.toggleTaskList().run()
    case 'blockquote':
      return chain.setBlockquote().run()
    case 'codeBlock':
      return chain.setCodeBlock().run()
    case 'horizontalRule':
      return chain.setHorizontalRule().run()
    case 'table':
      return chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    case 'noteContents':
      return chain.insertContent({ type: 'noteContents' }).run()
  }
}

export function SlashMenu({ editor }: { editor: Editor }) {
  const range = useEditorState({
    editor,
    selector: ({ editor }) => (editor.isFocused ? slashRange(editor.state) : undefined),
  })
  const [dismissed, setDismissed] = useState<number>()
  useLayoutEffect(() => {
    if (!range || range.from !== dismissed) setDismissed(undefined)
  }, [range, dismissed])
  if (!range || range.from === dismissed) return null
  return createPortal(
    <BlockMenu
      key={range.from}
      editor={editor}
      from={range.from}
      query={range.query}
      dismiss={() => setDismissed(range.from)}
    />,
    document.body,
  )
}

function BlockMenu({
  editor,
  from,
  query,
  dismiss,
}: {
  editor: Editor
  from: number
  query: string
  dismiss: () => void
}) {
  const popup = useRef<HTMLDivElement>(null)
  const items = matchingBlocks(query)
  useLayoutEffect(() => {
    const list = popup.current!.querySelector<HTMLElement>('[data-slot=command-list]')!
    const fade = () => {
      const top = Math.min(40, Math.max(0, list.scrollTop))
      const bottom = Math.min(40, Math.max(0, list.scrollHeight - list.clientHeight - list.scrollTop))
      list.style.maskImage = `linear-gradient(transparent, black ${top}px, black calc(100% - ${bottom}px), transparent)`
    }
    const resize = new ResizeObserver(fade)
    resize.observe(list)
    list.addEventListener('scroll', fade)
    return () => {
      resize.disconnect()
      list.removeEventListener('scroll', fade)
    }
  }, [query])
  // 始终以斜杠的位置为锚点，筛选时菜单不随输入向右移动。
  useLayoutEffect(() => {
    const dom = editor.view.dom
    const panel = popup.current!
    let alive = true
    const anchor = {
      contextElement: dom,
      getBoundingClientRect() {
        if (editor.isDestroyed || from > editor.state.doc.content.size) return new DOMRect()
        const rect = editor.view.coordsAtPos(from)
        return new DOMRect(rect.left, rect.top, 0, rect.bottom - rect.top)
      },
    }
    const stop = autoUpdate(anchor, panel, () => {
      void computePosition(anchor, panel, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [
          offset(5),
          size({
            padding: 10,
            apply({ availableHeight }) {
              panel.style.setProperty('--available', Math.max(192, availableHeight - 16) + 'px')
            },
          }),
          flip({ padding: 10, fallbackStrategy: 'initialPlacement' }),
          shift({ padding: 10 }),
          hide(),
        ],
      }).then(({ x, y, middlewareData }) => {
        if (alive)
          Object.assign(panel.style, {
            left: x + 'px',
            top: y + 'px',
            visibility: middlewareData.hide?.referenceHidden ? 'hidden' : 'visible',
          })
      })
    })
    return () => {
      alive = false
      stop()
    }
  }, [editor, from])

  useLayoutEffect(() => {
    const dom = editor.view.dom
    // 焦点留在正文，交给 Command 处理循环选择与滚动，输入法选词不触发命令。
    function keydown(e: KeyboardEvent) {
      if (
        e.isComposing ||
        editor.view.composing ||
        e.keyCode === 229 ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey
      )
        return
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') dismiss()
      else
        popup.current
          ?.querySelector('[data-slot=command]')
          ?.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, bubbles: true, cancelable: true }))
    }
    dom.addEventListener('keydown', keydown, true)
    return () => dom.removeEventListener('keydown', keydown, true)
  }, [editor, dismiss])
  return (
    <div
      ref={popup}
      className="fixed invisible z-50 w-72 max-w-[calc(100vw-1.25rem)]"
      onMouseDown={(e) => e.preventDefault()}
    >
      <Frame variant="inverse" spacing="xs" dense>
        <Command key={query} loop shouldFilter={false} label="插入内容块">
          <CommandList className="scroll-py-10" style={{ maxHeight: 'min(18rem,var(--available,18rem))' }}>
            {['基础模块', '高级'].map((label, i) => {
              const group = items.filter(([key]) => (key === 'table' || key === 'noteContents') === (i === 1))
              return (
                group.length > 0 && (
                  <CommandGroup key={label} heading={label}>
                    {group.map(([key, title, description, shortcut]) => {
                      const Icon = icons[key]
                      return (
                        <CommandItem key={key} value={key} onSelect={() => insertBlock(editor, key)}>
                          <IconTile variant="elevated" size="sm">
                            <Icon aria-hidden className="text-foreground" />
                          </IconTile>
                          <span className="flex min-w-0 flex-col">
                            <span>{title}</span>
                            <span className="truncate text-xs text-muted-foreground">{description}</span>
                          </span>
                          <CommandShortcut>{shortcut}</CommandShortcut>
                        </CommandItem>
                      )
                    })}
                  </CommandGroup>
                )
              )
            })}
          </CommandList>
        </Command>
      </Frame>
    </div>
  )
}
