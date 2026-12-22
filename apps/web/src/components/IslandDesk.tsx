import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { ChevronDown, Circle, GripVertical, LogOut, Palette, Sparkles, Waves, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { island } from '@/lib/island'

const materials = [
  { id: 'black', label: '纯黑', Icon: Circle },
  { id: 'glass', label: '磨砂玻璃', Icon: Waves },
  { id: 'aurora', label: '动态极光', Icon: Sparkles },
]
const storageKey = 'smbot:island:material'
function savedMaterial() {
  try {
    const value = localStorage.getItem(storageKey)
    return materials.find(item => item.id === value)?.id ?? 'black'
  } catch { return 'black' }
}

export function IslandDesk({ children, logout }: { children: ReactNode; logout?: () => void }) {
  const [expanded, setExpanded] = useState(true)
  const [skin, setSkin] = useState(savedMaterial)
  const [label, setLabel] = useState('灵动岛')
  const [unread, setUnread] = useState(false)
  const start = useRef<{ x: number; y: number } | null>(null)
  const moved = useRef(false)
  const animate = useRef(false)
  const shell = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    document.documentElement.dataset.island = skin
    // Older clients draw a rectangular OS backdrop outside the clipped web surface.
    island?.material?.('black')
    try { localStorage.setItem(storageKey, skin) } catch { /* session only */ }
    return () => { delete document.documentElement.dataset.island }
  }, [skin])
  useEffect(() => island?.onExpand?.(() => { setExpanded(true); setUnread(false) }), [])
  useEffect(() => {
    const change = (event: Event) => {
      const next = (event as CustomEvent<string>).detail
      if (!expanded && label.endsWith(' · 回复中') && !next.endsWith(' · 回复中')) setUnread(true)
      setLabel(next)
    }
    const notice = () => { if (!expanded) setUnread(true) }
    window.addEventListener('island:notice', notice)
    window.addEventListener('island:status', change)
    return () => {
      window.removeEventListener('island:status', change)
      window.removeEventListener('island:notice', notice)
    }
  }, [expanded, label])
  useLayoutEffect(() => {
    document.body.classList.toggle('island-folded', !expanded)
    shell.current?.classList.toggle('island-opening', expanded && animate.current)
    shell.current?.classList.toggle('island-closing', !expanded && animate.current)
    island?.resize(expanded, animate.current)
    animate.current = false
  }, [expanded])
  useLayoutEffect(() => () => {
    document.body.classList.remove('island-folded')
    island?.resize(true)
  }, [])

  function begin(e: PointerEvent<HTMLElement>) {
    if (!e.isPrimary || e.button !== 0) return
    moved.current = false
    if (!island?.drag) return
    start.current = { x: e.screenX, y: e.screenY }
    e.currentTarget.setPointerCapture(e.pointerId)
    const edge = e.currentTarget.dataset.edge
    if (edge) island.resizeStart?.(edge, Math.round(e.screenX), Math.round(e.screenY))
    else island.drag('start', Math.round(e.screenX), Math.round(e.screenY))
  }
  function move(e: PointerEvent<HTMLElement>) {
    const from = start.current
    if (!from || !e.isPrimary) return
    if (!moved.current && Math.hypot(e.screenX - from.x, e.screenY - from.y) < 4) return
    moved.current = true
    island?.drag?.('move', Math.round(e.screenX), Math.round(e.screenY))
  }
  function finish() {
    if (start.current) island?.drag?.('end', 0, 0)
    start.current = null
  }
  const replying = label.endsWith(' · 回复中')
  const light = replying ? 'replying' : unread ? 'notice' : expanded ? 'open' : 'idle'
  const title = expanded ? '灵动岛' : label
  const fold = () => {
    animate.current = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setUnread(false)
    setExpanded(!expanded)
  }
  return <div ref={shell} className="island-shell flex h-dvh flex-col overflow-hidden" data-expanded={expanded}>
    <span key={light} aria-hidden="true" className="island-light" data-light={light} />
    <div className="island-toolbar flex shrink-0 items-center gap-1">
      <Button type="button" variant="ghost" className="island-handle min-w-0 flex-1 justify-start"
        title={expanded ? '拖动调整位置，点击收起' : '拖动调整位置，点击展开'}
        aria-expanded={expanded} onPointerDown={begin} onPointerMove={move} onLostPointerCapture={finish}
        onClick={event => { if (!event.detail || !moved.current) fold() }}>
        <span aria-hidden="true" className="island-wave" data-active={replying}>
          <i /><i /><i /><i /><i />
        </span>
        <span className="truncate">{title}</span>
        {unread && <span className="island-unread" role="status">有更新</span>}
        <GripVertical className="ml-auto text-muted-foreground" />
      </Button>
      {expanded && <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="外观与账户" title="外观与账户"><Palette /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!island?.hide && island?.quit && <DropdownMenuItem onSelect={island.quit}><X />退出旧版，从快捷方式重开</DropdownMenuItem>}
            <DropdownMenuLabel>灵动岛外观</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={skin} onValueChange={setSkin}>
              {materials.map(({ id, label: name, Icon }) => <DropdownMenuRadioItem key={id} value={id}><Icon />{name}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            {logout && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={logout}><LogOut />退出登录</DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="收起灵动岛" title="收起" onClick={fold}><ChevronDown /></Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={island?.hide ? '隐藏到托盘' : '收起旧版窗口'} title={island?.hide ? '隐藏到托盘，点击托盘图标恢复' : '旧版客户端仅支持收起，请更新客户端'}
          onClick={island?.hide ?? fold}><X /></Button>
      </>}
    </div>
    <div inert={!expanded} className="island-content min-h-0 flex-1 overflow-auto">{children}</div>
    {expanded && island?.resizeStart && ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'].map(edge =>
      <span key={edge} aria-hidden="true" className="island-edge" data-edge={edge} title="拖动调整窗口大小"
        onPointerDown={begin} onPointerMove={move} onLostPointerCapture={finish} />)}
  </div>
}
