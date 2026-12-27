import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

const minimum = { roster: 216, history: 244 }
type Side = keyof typeof minimum
const preference = { roster: 'employee.roster.width', history: 'employee.history.width' }

function readWidth(side: Side) {
  try {
    const value = Number(localStorage.getItem(preference[side]))
    if (Number.isFinite(value) && value > 0) return value
  } catch { /* Private browsing */ }
}

function clamp(side: Side, value: number, limit: number) {
  return Math.max(minimum[side], Math.min(Math.round(value), limit))
}

// Keep the chat usable when restoring desktop preferences in a narrower window.
export function railSizes(available: number, showHistory: boolean, rosterWidth?: number, historyWidth?: number) {
  const limit = Math.min(560, Math.floor(available * 0.4))
  const budget = available - 320
  const history = showHistory ? clamp('history', historyWidth ?? 328, Math.min(limit, budget - minimum.roster)) : 0
  const defaultRoster = Math.max(248, Math.min(available * 0.21, 288))
  const rosterMax = Math.max(minimum.roster, Math.min(limit, budget - history))
  const roster = clamp('roster', rosterWidth ?? defaultRoster, rosterMax)
  return {
    roster: { width: roster, max: rosterMax },
    history: { width: history, max: Math.max(minimum.history, Math.min(limit, budget - roster)) },
  }
}

function Divider({ side, width, max, resize }: {
  side: Side; width: number; max: number; resize: (value?: number) => void
}) {
  const left = side === 'roster'
  const drag = useRef<{ x: number; width: number; id: number; next: number } | null>(null)
  const save = (value?: number) => {
    try {
      if (value === undefined) localStorage.removeItem(preference[side])
      else localStorage.setItem(preference[side], String(value))
    } catch { /* Private browsing */ }
  }
  return <div role="separator" aria-orientation="vertical" aria-label={left ? '调整助手列表宽度' : '调整会话侧栏宽度'}
    aria-valuemin={minimum[side]} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
    className={cn('employee-divider absolute inset-y-0 z-10 w-3 cursor-col-resize touch-none select-none',
      left ? 'right-0 hidden translate-x-1/2 lg:block' : 'left-0 -translate-x-1/2')}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { x: event.clientX, width, id: event.pointerId, next: width }
    }}
    onPointerMove={event => {
      const start = drag.current
      if (start?.id !== event.pointerId) return
      start.next = clamp(side, start.width + (event.clientX - start.x) * (left ? 1 : -1), max)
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
      const next = clamp(side, width + (left ? delta : -delta), max)
      resize(next)
      save(next)
    }} />
}

export function EmployeeColumns({ roster, history, collapsed, mobileChatOpen, children }: {
  roster: ReactNode; history?: ReactNode; collapsed: boolean; mobileChatOpen: boolean; children: ReactNode
}) {
  const container = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(1280)
  const [rosterWidth, setRosterWidth] = useState(() => readWidth('roster'))
  const [historyWidth, setHistoryWidth] = useState(() => readWidth('history'))
  useLayoutEffect(() => {
    const element = container.current!
    const measure = () => setAvailable(element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const sizes = railSizes(available, !!history && !collapsed, rosterWidth, historyWidth)
  return <div ref={container} className="flex min-h-0 min-w-0 flex-1">
    <div className={cn(mobileChatOpen ? 'hidden' : 'flex', 'relative min-h-0 min-w-0 grow flex-col bg-card lg:flex lg:grow-0 lg:shrink-0')}
      style={{ width: sizes.roster.width }}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{roster}</div>
      <Divider side="roster" {...sizes.roster} resize={setRosterWidth} />
    </div>
    {children}
    {history && <aside aria-label="当前助手会话" inert={collapsed}
      className="employee-rail relative flex min-h-0 min-w-0 shrink-0 flex-col bg-card"
      data-collapsed={collapsed} style={{ width: sizes.history.width }}>
      {!collapsed && <Divider side="history" {...sizes.history} resize={setHistoryWidth} />}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 min-w-[244px] flex-1 flex-col">{history}</div>
      </div>
    </aside>}
  </div>
}
