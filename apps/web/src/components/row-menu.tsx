import { useRef, useState, type ReactNode } from 'react'
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'

export function RowMenu({ label, children, items }: { label: string; children: ReactNode; items: ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  return <ContextMenu onOpenChange={setOpen}>
    <ContextMenuTrigger asChild>
      <div ref={row} data-highlighted={open || undefined} className="relative flex min-w-0 flex-1 items-center rounded-md data-highlighted:bg-accent data-highlighted:ring-1 data-highlighted:ring-inset data-highlighted:ring-ring"
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          const box = event.currentTarget.getBoundingClientRect()
          event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.bottom }))
        }}>{children}</div>
    </ContextMenuTrigger>
    <ContextMenuContent aria-label={label} onCloseAutoFocus={event => {
      event.preventDefault()
      if (!document.activeElement?.closest('[role=dialog] input, [role=alertdialog]')) row.current?.querySelector('button')?.focus()
    }}>{items}</ContextMenuContent>
  </ContextMenu>
}
