import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { SidebarProvider } from '@/components/ui/sidebar'
import { readWidth, WidthDivider } from '@/components/width-divider'

const navigationWidthKey = 'workspace.navigation.width'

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
  useEffect(() => {
    const measure = () => setViewport(window.innerWidth)
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  const size = navigationSize(viewport, preferred)
  return <SidebarProvider open={open} onOpenChange={setOpen} className="service-shell h-dvh overflow-hidden"
    style={{ '--sidebar-width': size.width + 'px' } as CSSProperties}>
    {children}
    {open && <WidthDivider label="调整平台导航宽度" storageKey={navigationWidthKey} side="left"
      {...size} resize={setPreferred}
      className="fixed top-1/2 left-(--sidebar-width) z-20 hidden h-8 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden md:block" />}
  </SidebarProvider>
}
