import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { readWidth, WidthDivider } from '@/components/width-divider'
import { cn } from '@/lib/utils'

const minimum = { roster: 216, history: 244 }
type Side = keyof typeof minimum
const preference = { roster: 'employee.roster.width', history: 'employee.history.width' }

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

export function EmployeeColumns({ roster, history, collapsed, mobileChatOpen, children }: {
  roster: ReactNode; history?: ReactNode; collapsed: boolean; mobileChatOpen: boolean; children: ReactNode
}) {
  const container = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(1280)
  const [rosterWidth, setRosterWidth] = useState(() => readWidth(preference.roster))
  const [historyWidth, setHistoryWidth] = useState(() => readWidth(preference.history))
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
      <WidthDivider label="调整助手列表宽度" storageKey={preference.roster} side="left"
        min={minimum.roster} {...sizes.roster} resize={setRosterWidth}
        className="absolute inset-y-0 right-0 z-10 hidden w-3 translate-x-1/2 lg:block" />
    </div>
    {children}
    {history && <aside aria-label="当前助手会话" inert={collapsed}
      className="employee-rail relative flex min-h-0 min-w-0 shrink-0 flex-col bg-card"
      data-collapsed={collapsed} style={{ width: sizes.history.width }}>
      {!collapsed && <WidthDivider label="调整会话侧栏宽度" storageKey={preference.history} side="right"
        min={minimum.history} {...sizes.history} resize={setHistoryWidth}
        className="absolute inset-y-0 left-0 z-10 w-3 -translate-x-1/2" />}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 min-w-[244px] flex-1 flex-col">{history}</div>
      </div>
    </aside>}
  </div>
}
