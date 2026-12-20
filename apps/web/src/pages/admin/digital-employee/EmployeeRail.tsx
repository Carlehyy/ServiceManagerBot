import { useRef, useState, type ReactNode } from 'react'

const preference = 'employee.history.width'
const minimum = 244
const maximum = 560

export function EmployeeRail({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  const rail = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(() => {
    try { return Number(localStorage.getItem(preference)) || 292 } catch { return 292 }
  })
  const [dragging, setDragging] = useState(false)
  const resize = (value: number) => {
    const available = rail.current?.parentElement?.clientWidth ?? 1280
    const next = Math.max(minimum, Math.min(Math.round(value), maximum, Math.floor(available * 0.4)))
    setWidth(next)
    return next
  }
  const save = (value: number) => {
    try { localStorage.setItem(preference, String(value)) } catch { /* Private browsing */ }
  }
  return <aside ref={rail} aria-label="当前助手会话" inert={collapsed}
    className="employee-rail relative flex min-h-0 min-w-0 shrink-0 flex-col bg-card"
    data-dragging={dragging} data-collapsed={collapsed}
    style={{ width: collapsed ? 0 : Math.max(minimum, Math.min(width, maximum)) }}>
    <div role="separator" aria-orientation="vertical" aria-label="调整会话侧栏宽度"
      aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={width} tabIndex={0}
      className="employee-divider absolute inset-y-0 left-0 z-10 w-3 -translate-x-1/2 cursor-col-resize touch-none select-none"
      onPointerDown={event => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragging(true)
      }}
      onPointerMove={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId) && rail.current)
          resize(rail.current.getBoundingClientRect().right - event.clientX)
      }}
      onLostPointerCapture={() => { setDragging(false); save(width) }}
      onDoubleClick={() => save(resize(292))}
      onKeyDown={event => {
        const delta = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0
        if (!delta) return
        event.preventDefault()
        save(resize(width + delta))
      }} />
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 min-w-[244px] flex-1 flex-col">{children}</div>
    </div>
  </aside>
}
