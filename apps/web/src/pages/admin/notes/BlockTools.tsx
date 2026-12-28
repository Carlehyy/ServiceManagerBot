import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { Editor } from '@tiptap/react'
import { ArrowDown, ArrowUp, Check, Copy, GripVertical, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { blocks, type BlockCommand } from './documentEditing'
import { actOnBlock, blockStart, blockCue } from './documentBlocks'
import { icons } from './SlashMenu'
import { mod } from './SelectionTools'

function convert(editor: Editor, pos: number, kind: BlockCommand) {
  const { doc } = editor.state
  const node = doc.nodeAt(pos)!
  const wrap = node.isTextblock ? 1 : 2
  const chain = editor
    .chain()
    .focus()
    .setTextSelection({ from: pos + wrap, to: pos + node.nodeSize - wrap })
    .clearNodes()
  switch (kind) {
    case 'h1':
      return chain.setHeading({ level: 1 }).run()
    case 'h2':
      return chain.setHeading({ level: 2 }).run()
    case 'h3':
      return chain.setHeading({ level: 3 }).run()
    case 'paragraph':
      return chain.setParagraph().run()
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
  }
}

type Target = { pos: number; element: HTMLElement; top: number; left: number }
type Drag = { x: number; y: number; gap?: number; frame?: number }
function targetAt(editor: Editor, scroll: HTMLElement, x: number, y: number): Target | undefined {
  const dom = editor.view.dom
  const bounds = dom.getBoundingClientRect()
  if (x < bounds.left - 60 || x > bounds.right + 8 || y < bounds.top - 6 || y > bounds.bottom) return
  const hit = editor.view.posAtCoords({ left: Math.max(bounds.left + 1, Math.min(bounds.right - 1, x)), top: y })
  if (!hit) return
  const { doc } = editor.state
  const pos = blockStart(doc.resolve(hit.pos))
  const element = editor.view.nodeDOM(pos)
  if (!(element instanceof HTMLElement)) return
  const rect = element.getBoundingClientRect()
  if (y > rect.bottom + 16 || y < rect.top - 18) return
  const box = scroll.getBoundingClientRect()
  const line = parseFloat(getComputedStyle(element).lineHeight) || 28
  return {
    pos,
    element,
    top: rect.top - box.top + scroll.scrollTop + Math.min(line, rect.height) / 2,
    left: bounds.left - box.left,
  }
}

/** 用相邻块的中线划分落点，避免列表、表格内部的光标位置变成插入点。 */
function dropPosition(dom: HTMLElement, y: number) {
  const children = dom.children
  let low = 0,
    high = children.length
  while (low < high) {
    const mid = (low + high) >> 1
    const rect = children[mid].getBoundingClientRect()
    if (y < rect.top + rect.height / 2) high = mid
    else low = mid + 1
  }
  const above = children[low - 1]?.getBoundingClientRect().bottom
  const below = children[low]?.getBoundingClientRect().top
  return { gap: low, top: above == null ? below - 6 : below == null ? above + 6 : (above + below) / 2 }
}

export function BlockTools({ editor, scroll }: { editor: Editor; scroll: HTMLElement }) {
  const [target, setTarget] = useState<Target>()
  const [open, setOpen] = useState(false)
  const drag = useRef<Drag | null>(null)
  const line = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLDivElement>(null)

  function cancel() {
    if (drag.current?.frame) cancelAnimationFrame(drag.current.frame)
    drag.current = null
    if (line.current) line.current.hidden = true
    if (bar.current) bar.current.style.opacity = ''
    if (!editor.isDestroyed && blockCue.getState(editor.state)) editor.commands.setMeta(blockCue, null)
    setTarget(undefined)
    setOpen(false)
  }
  useEffect(() => {
    function hover(event: globalThis.PointerEvent) {
      if (
        open ||
        drag.current ||
        event.buttons ||
        event.pointerType === 'touch' ||
        bar.current?.contains(event.target as Node)
      )
        return
      const next = targetAt(editor, scroll, event.clientX, event.clientY)
      setTarget((prev) => (prev?.element === next?.element && prev?.top === next?.top ? prev : next))
    }
    function leave() {
      if (!drag.current && !open) setTarget(undefined)
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && drag.current) cancel()
    }
    scroll.addEventListener('pointermove', hover)
    scroll.addEventListener('pointerleave', leave)
    scroll.addEventListener('scroll', leave)
    window.addEventListener('keydown', escape)
    window.addEventListener('resize', cancel)
    window.addEventListener('blur', cancel)
    editor.on('update', cancel)
    return () => {
      scroll.removeEventListener('pointermove', hover)
      scroll.removeEventListener('pointerleave', leave)
      scroll.removeEventListener('scroll', leave)
      window.removeEventListener('keydown', escape)
      window.removeEventListener('resize', cancel)
      window.removeEventListener('blur', cancel)
      editor.off('update', cancel)
    }
  }, [editor, scroll, open])

  useEffect(() => {
    if (!target || !open) return
    editor.commands.setMeta(blockCue, { pos: target.pos, mode: 'selected' })
    return () => {
      if (!editor.isDestroyed && blockCue.getState(editor.state)) editor.commands.setMeta(blockCue, null)
    }
  }, [target, open, editor])

  useEffect(
    () => () => {
      if (drag.current?.frame) cancelAnimationFrame(drag.current.frame)
      if (!editor.isDestroyed && blockCue.getState(editor.state)) editor.commands.setMeta(blockCue, null)
    },
    [editor],
  )

  if (!target || target.pos >= editor.state.doc.content.size) return null
  const { pos, element, top, left } = target
  const start = editor.state.doc.resolve(pos)
  const node = start.nodeAfter
  if (!node) return null
  const end = pos + node.nodeSize
  const index = start.index()
  const kind = start.depth
    ? start.parent.type.name
    : node.type.name === 'heading'
      ? 'h' + node.attrs.level
      : node.type.name
  const convertible =
    node.isTextblock ||
    ((start.depth || kind === 'blockquote') && node.childCount === 1 && node.firstChild?.isTextblock)
  const label = blocks.find(([key]) => key === kind)?.[1]
  function move(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current
    if (!current) return
    if (current.gap == null && Math.hypot(event.clientX - current.x, event.clientY - current.y) < 4) return
    if (current.gap == null) {
      editor.commands.setMeta('noteTableTools', 'hide')
      editor.commands.setMeta('noteFormats', 'hide')
      editor.commands.setMeta(blockCue, { pos, mode: 'dragging' })
      if (bar.current) bar.current.style.opacity = '0'
    }
    if (current.frame) cancelAnimationFrame(current.frame)
    const { clientX: x, clientY: y } = event
    function update() {
      if (!current || !line.current || drag.current !== current) return
      const box = scroll.getBoundingClientRect()
      const rect = editor.view.dom.getBoundingClientRect()
      const list = start.depth ? element.parentElement : null
      const bounds = list?.getBoundingClientRect()
      const inside = list && bounds && y >= bounds.top && y <= bounds.bottom
      const drop = dropPosition(inside ? list : editor.view.dom, y)
      const top = drop.top
      const anchor = inside ? start : editor.state.doc.resolve(0)
      if (drop.gap > anchor.parent.childCount) return
      const gap = anchor.posAtIndex(drop.gap)
      current.gap = x < box.left || x > box.right || y < box.top || y > box.bottom ? -1 : gap
      const span = start.depth && start.parent.childCount === 1 ? 1 : 0
      line.current.hidden = current.gap < 0 || (gap >= pos - span && gap <= end + span)
      Object.assign(line.current.style, {
        top: top - box.top + scroll.scrollTop + 'px',
        left: rect.left - box.left + 'px',
        width: rect.width + 'px',
      })
      const before = scroll.scrollTop
      if (y < box.top + 40) scroll.scrollTop -= 10
      else if (y > box.bottom - 40) scroll.scrollTop += 10
      if (scroll.scrollTop !== before) current.frame = requestAnimationFrame(update)
    }
    update()
  }
  function release(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current
    if (!current) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    if (current.gap == null) {
      drag.current = null
      editor.commands.setMeta('noteTableTools', 'hide')
      editor.commands.setMeta('noteFormats', 'hide')
      setOpen(!open)
    } else {
      const gap = current.gap
      cancel()
      if (gap >= 0) actOnBlock(editor, pos, { gap })
    }
  }
  return (
    <>
      <div ref={line} hidden className="pointer-events-none absolute z-10 h-0.5 bg-foreground" />
      <div
        ref={bar}
        className="absolute z-10 hidden -translate-x-full -translate-y-1/2 items-center gap-0.5 pr-1 text-muted-foreground sm:flex"
        style={{ top, left }}
      >
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          title="添加内容块"
          aria-label="添加内容块"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => actOnBlock(editor, pos, 'insert')}
        >
          <Plus />
        </Button>
        <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="块操作"
              title="拖动排序，点击打开块操作"
              className="cursor-grab touch-none active:cursor-grabbing"
              onPointerDown={(e) => {
                e.preventDefault()
                if (e.button !== 0 || !e.isPrimary) return
                e.currentTarget.setPointerCapture(e.pointerId)
                drag.current = { x: e.clientX, y: e.clientY }
              }}
              onPointerMove={move}
              onPointerUp={release}
              onPointerCancel={cancel}
            >
              <GripVertical />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
            <DropdownMenuLabel>{label}</DropdownMenuLabel>
            {convertible && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <RefreshCw />
                  转换为
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-44">
                  {blocks.slice(0, 9).map(([key, title]) => {
                    const Icon = icons[key]
                    return (
                      <DropdownMenuItem
                        key={key}
                        onSelect={() => {
                          if (kind !== key) convert(editor, pos, key)
                        }}
                      >
                        <Icon />
                        {title}
                        {key === kind && <Check className="ml-auto" />}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <DropdownMenuItem onSelect={() => actOnBlock(editor, pos, 'duplicate')}>
              <Copy />
              创建副本<DropdownMenuShortcut>{mod}D</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={index === 0} onSelect={() => actOnBlock(editor, pos, 'up')}>
              <ArrowUp />
              上移
              <DropdownMenuShortcut>
                {mod}
                {mod === '⌘' ? '⇧' : 'Shift+'}↑
              </DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={index === start.parent.childCount - 1}
              onSelect={() => actOnBlock(editor, pos, 'down')}
            >
              <ArrowDown />
              下移
              <DropdownMenuShortcut>
                {mod}
                {mod === '⌘' ? '⇧' : 'Shift+'}↓
              </DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => actOnBlock(editor, pos, 'delete')}>
              <Trash2 />
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  )
}
