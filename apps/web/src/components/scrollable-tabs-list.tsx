import { type ReactNode, useEffect, useRef } from 'react'
import { TabsList } from '@/components/ui/tabs'

export function ScrollableTabsList({ value, children, 'aria-label': label }: {
  value: string
  children: ReactNode
  'aria-label': string
}) {
  const tabStrip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Reveal the selected tab after focus scrolling without moving the page.
    const frame = requestAnimationFrame(() => {
      const strip = tabStrip.current
      const selectedTab = strip?.querySelector('[role="tab"][aria-selected="true"]')
      if (!strip || !selectedTab || strip.scrollWidth <= strip.clientWidth) return
      const viewport = strip.getBoundingClientRect()
      const selected = selectedTab.getBoundingClientRect()
      if (selected.left < viewport.left) strip.scrollLeft += selected.left - viewport.left
      else if (selected.right > viewport.right) strip.scrollLeft += selected.right - viewport.right
    })
    return () => cancelAnimationFrame(frame)
  }, [value])

  return (
    <div ref={tabStrip} className="no-scrollbar! -m-1 flex min-w-0 max-w-full items-center overflow-x-auto overscroll-x-contain p-1">
      <TabsList aria-label={label} className="shrink-0">{children}</TabsList>
    </div>
  )
}
