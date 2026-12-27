import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { SidebarProvider } from '@/components/ui/sidebar'
import { readWidth, WidthDivider } from '@/components/width-divider'

const navigationWidthKey = 'workspace.navigation.width'
const sidebarEdgeRevealDistance = 12

function updateEdgeHover(shell: HTMLDivElement | null, pointerX: number | null, width: number) {
  shell?.toggleAttribute('data-sidebar-edge-hover', pointerX !== null && Math.abs(pointerX - width) <= sidebarEdgeRevealDistance)
}

export function navigationSize(viewport: number, preferred?: number) {
  const min = 216
  // Keep the default width available on tablets and leave room for multi-column pages.
  const max = Math.max(256, Math.min(400, Math.floor(viewport * 0.31)))
  return { min, max, width: Math.max(min, Math.min(preferred ?? 256, max)) }
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(true)
  const [preferred, setPreferred] = useState(() => readWidth(navigationWidthKey))
  const [viewport, setViewport] = useState(() => window.innerWidth)
  const shell = useRef<HTMLDivElement>(null)
  const pointerX = useRef<number | null>(null)
  useEffect(() => {
    const measure = () => setViewport(window.innerWidth)
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  const size = navigationSize(viewport, preferred)
  const { width } = size
  useEffect(() => updateEdgeHover(shell.current, pointerX.current, width), [width])
  return <SidebarProvider ref={shell} open={open} onOpenChange={setOpen} className="service-shell h-dvh overflow-hidden"
    style={{ '--sidebar-width': width + 'px' } as CSSProperties}
    onPointerMoveCapture={event => {
      if (event.pointerType !== 'mouse') return
      pointerX.current = event.currentTarget.contains(event.target as Node) ? event.clientX : null
      updateEdgeHover(event.currentTarget, pointerX.current, width)
    }}
    onPointerLeave={event => {
      pointerX.current = null
      updateEdgeHover(event.currentTarget, null, width)
    }}>
    {children}
    {open && <WidthDivider label="调整平台导航宽度" storageKey={navigationWidthKey} side="left"
      {...size} resize={setPreferred}
      className="fixed top-1/2 left-(--sidebar-width) z-20 hidden h-8 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden md:block" />}
  </SidebarProvider>
}
