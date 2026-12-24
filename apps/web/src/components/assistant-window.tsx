import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { Proportions, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { dragWindow, fitsRatio, fitWindow, readWindowBox, type WindowBox, type Gesture, type Ratio } from '@/lib/assistantWindow'

export type WindowMode = 'floating' | 'full' | 'minimized'
export type LaunchOrigin = RefObject<DOMRect | undefined>

// Capture the source before the mobile sheet unmounts. The dialog's layout
// coordinates already include the saved ratio and current viewport bounds.
export function useAssistantEntrance(title: RefObject<HTMLElement | null>, origin: LaunchOrigin, mode: WindowMode) {
  useLayoutEffect(() => {
    const from = origin.current
    const node = title.current?.closest<HTMLElement>('[role="dialog"]')
    if (!from || !node || mode !== 'floating') return
    origin.current = undefined
    const x = from.left + from.width / 2 - node.offsetLeft - node.offsetWidth / 2
    const y = from.top + from.height / 2 - node.offsetTop - node.offsetHeight / 2
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const frames = reduced ? [{ opacity: 0 }, { opacity: 1 }] : [
      { transform: `translate(${x}px, ${y}px) scale(.12)`, opacity: .35 },
      { transform: `translate(${x * .32}px, ${y * .32 - 28}px) scale(.72)`, opacity: 1, offset: .66 },
      { transform: 'translate(0, 0) scale(1)', opacity: 1 },
    ]
    node.animate(frames, { duration: reduced ? 150 : 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
  }, [mode, origin, title])
}
const sides = { n: '上', s: '下', w: '左', e: '右' } as const
const corners = { nw: '左上', ne: '右上', sw: '左下', se: '右下' } as const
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
    // The minimized header has a 28px action row, two 12px insets and a divider.
    return { ...box, left: Math.max(16, Math.min(view.width - box.width - 16, left)),
      top: Math.max(16, Math.min(view.height - 53 - 16, top)) }
  }
  const drag = useRef<{ id: number; x: number; y: number; start: WindowBox; node: HTMLElement; next: WindowBox } | null>(null)
  const minimized = mode === 'minimized'
  useEffect(() => { drag.current = null }, [mode])
  // Radix portals the window outside the app. Block tabbing into the covered page.
  useLayoutEffect(() => {
    const app = document.getElementById('root')
    if (!app || mode !== 'full') return
    const previous = app.inert
    app.inert = true
    return () => { app.inert = previous }
  }, [mode])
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
      // A title double-click must not persist a viewport-clamped temporary box.
      if (active.next === active.start && active.x === e.clientX && active.y === e.clientY) {
        if (finish) drag.current = null
        return
      }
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
          if (active.next !== active.start) commit(active.next)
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

  const handles = mode === 'floating' && <>
    {(['n', 's', 'w', 'e'] as const).map(edge => {
      const horizontal = edge === 'n' || edge === 's'
      return <span key={edge} role="separator" tabIndex={0} data-edge={edge}
        aria-label={'从' + sides[edge] + '边调整大小'} aria-orientation={horizontal ? 'horizontal' : 'vertical'}
        aria-valuenow={Math.round(horizontal ? box.height : box.width)}
        aria-valuemax={horizontal ? view.height : view.width}
        className="assistant-edge absolute touch-none focus-visible:bg-ring" {...handle(edge)} />
    })}
    {(['nw', 'ne', 'sw', 'se'] as const).map(corner =>
      <Button key={corner} type="button" variant="ghost" size="icon-xs" aria-label={'从' + corners[corner] + '角调整大小'}
        title="拖动或用方向键调整大小" {...handle(corner)} data-corner={corner}
        className="assistant-corner absolute touch-none text-muted-foreground">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true"><path d="m5 13 8-8m-3 8 3-3" /></svg>
      </Button>)}
  </>
  return {
    style: mode === 'full' ? { left: 0, top: 0, width: '100%', height: '100dvh' } : position(minimized ? miniBox : box, minimized),
    move: mode === 'full' ? undefined : handle('move'), menu, handles,
  }
}
