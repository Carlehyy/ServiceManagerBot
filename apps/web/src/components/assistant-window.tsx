import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Proportions, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { dragWindow, fitsRatio, fitWindow, readWindowBox, type WindowBox, type Gesture, type Ratio } from '@/lib/assistantWindow'

export type WindowMode = 'floating' | 'full' | 'minimized'
const preference = 'smbot.assistant.window'
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight })
const labels: Record<Ratio, string> = { free: '自由调整', '3:4': '竖向 3∶4', '1:1': '方形 1∶1', '4:3': '横向 4∶3' }

function load() {
  try { return readWindowBox(localStorage.getItem(preference)) }
  catch { return null }
}

function position({ left, top, width, height }: WindowBox, minimized: boolean) {
  return { left, top, width, height: minimized ? 'auto' : height }
}

export function useAssistantWindow(mode: WindowMode | null) {
  const [saved, setSaved] = useState(load)
  const [view, setView] = useState(viewport)
  const box = fitWindow(saved, view)
  // Minimize against the bottom edge without overwriting the floating geometry.
  const [bar, setBar] = useState<{ left: number; top: number }>()
  const miniBox = fitBar(bar?.left ?? box.left, bar?.top ?? view.height)
  function fitBar(left: number, top: number) {
    // The minimized header has a 28px action row and the dialog's two 16px insets.
    return { ...box, left: Math.max(16, Math.min(view.width - box.width - 16, left)),
      top: Math.max(16, Math.min(view.height - 60 - 16, top)) }
  }
  const drag = useRef<{ id: number; x: number; y: number; start: WindowBox; node: HTMLElement; next: WindowBox } | null>(null)
  const minimized = mode === 'minimized'
  useEffect(() => { drag.current = null }, [mode])
  useEffect(() => {
    function resize() {
      drag.current = null
      setView(viewport())
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  function save(next: WindowBox | null) {
    setSaved(next)
    try {
      if (next) localStorage.setItem(preference, JSON.stringify(next))
      else localStorage.removeItem(preference)
    } catch { /* Browser storage is optional. */ }
  }

  function handle(gesture: Gesture) {
    const start = minimized ? miniBox : box
    const commit = minimized ? setBar : save
    function change(origin: WindowBox, dx: number, dy: number) {
      if (!minimized) return dragWindow(origin, view, gesture, dx, dy)
      return fitBar(origin.left + dx, origin.top + dy)
    }
    function update(e: PointerEvent, finish: boolean) {
      const active = drag.current
      if (!active || active.id !== e.pointerId) return
      const next = change(active.start, e.clientX - active.x, e.clientY - active.y)
      // Update only the dialog rectangle during capture. Commit once on release.
      active.next = next
      const style = position(next, minimized)
      for (const [key, value] of Object.entries(style)) {
        active.node.style.setProperty(key, typeof value === 'number' ? value + 'px' : value)
      }
      if (finish) {
        drag.current = null
        commit(next)
      }
    }
    return {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (e.button !== 0 || !e.isPrimary || drag.current) return
        const node = e.currentTarget.closest<HTMLElement>('[role="dialog"]')
        if (!node) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start, next: start, node }
      },
      onPointerMove: (e: PointerEvent) => update(e, false),
      onPointerUp: (e: PointerEvent) => update(e, true),
      onLostPointerCapture(e: PointerEvent) {
        const active = drag.current
        if (active?.id === e.pointerId) {
          drag.current = null
          commit(active.next)
        }
      },
      onKeyDown(e: KeyboardEvent) {
        const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
        const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
        if (dx || dy) {
          e.preventDefault()
          commit(change(start, dx * 16, dy * 16))
        }
      },
    }
  }

  const menu = mode === 'floating' && <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" size="icon-sm" variant="ghost" className="text-muted-foreground" aria-label="窗口比例" title="窗口比例"><Proportions /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-40">
      <DropdownMenuLabel>窗口比例</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={box.ratio} onValueChange={value => {
        const ratio = value as Ratio
        save(fitWindow({ ...box, ratio, width: Math.max(box.width, ratio === '4:3' ? 640 : 0) }, view))
      }}>
        {Object.entries(labels).map(([value, label]) => <DropdownMenuRadioItem key={value} value={value} disabled={!fitsRatio(value as Ratio, view)}>{label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => { setBar(undefined); save(null) }}><RotateCcw />恢复默认窗口</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>

  const corners = mode === 'floating' && (['nw', 'se'] as const).map(corner =>
    <Button key={corner} type="button" variant="ghost" size="icon-xs" aria-label={corner === 'nw' ? '从左上角调整大小' : '从右下角调整大小'}
      title="拖动或用方向键调整大小" {...handle(corner)}
      className={'absolute touch-none cursor-nwse-resize text-muted-foreground ' + (corner === 'nw' ? '-top-1 -left-1 rotate-180' : '-right-1 -bottom-1')}>
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true"><path d="m5 13 8-8m-3 8 3-3" /></svg>
    </Button>)
  return {
    style: mode === 'full' ? { left: 16, top: 16, width: 'calc(100% - 2rem)', height: 'calc(100dvh - 2rem)' } : position(minimized ? miniBox : box, minimized),
    move: mode === 'full' ? undefined : handle('move'), menu, corners,
  }
}
