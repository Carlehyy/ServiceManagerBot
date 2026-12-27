import { useRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

export function readWidth(storageKey: string) {
  try {
    const value = Number(localStorage.getItem(storageKey))
    if (Number.isFinite(value) && value > 0) return value
  } catch { /* Private browsing */ }
}

export function WidthDivider({ label, storageKey, side, min, width, max, resize, className, children }: {
  label: string
  storageKey: string
  side: 'left' | 'right'
  min: number
  width: number
  max: number
  resize: (value?: number) => void
  className: string
  children?: ReactNode
}) {
  const adjust = (start: number, delta: number) =>
    Math.max(min, Math.min(max, Math.round(start + (side === 'left' ? delta : -delta))))
  const drag = useRef<{ x: number; width: number; id: number; next: number } | null>(null)
  const save = (value?: number) => {
    try {
      if (value === undefined) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, String(value))
    } catch { /* Private browsing */ }
  }
  return <div role="separator" aria-orientation="vertical" aria-label={label}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
    className={cn('width-divider cursor-col-resize touch-none select-none', className)}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { x: event.clientX, width, id: event.pointerId, next: width }
    }}
    onPointerMove={event => {
      const start = drag.current
      if (start?.id !== event.pointerId) return
      start.next = adjust(start.width, event.clientX - start.x)
      resize(start.next)
    }}
    onLostPointerCapture={event => {
      if (drag.current?.id !== event.pointerId) return
      if (drag.current.next !== drag.current.width) save(drag.current.next)
      drag.current = null
    }}
    onDoubleClick={() => { resize(); save() }}
    onKeyDown={event => {
      const delta = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
      if (!delta) return
      event.preventDefault()
      const next = adjust(width, delta)
      resize(next)
      save(next)
    }}>
    {children}
  </div>
}
