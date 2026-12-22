import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { ChevronDown, Circle, Info, RefreshCw, GripVertical, LogOut, Palette, Settings, Sparkles, Waves, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { IslandUpdateDialog, type UpdateView } from './IslandUpdateDialog'
import { island, type IslandActivity, type IslandUpdate } from '@/lib/island'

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

function SleepingCat() {
  return <svg aria-hidden="true" className="island-cat" viewBox="0 0 72 36" fill="currentColor">
    <g className="cat-breath">
      <path d="M19 28C13 14 22 7 35 7s22 8 22 17c0 6-6 7-12 7H24Z" />
      <path className="cat-patch" d="M29 8q4 8 7 0m3 0q3 10 7 1" />
    </g>
    <path className="cat-tail" d="M44 27q18 2 17-8t6-8" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round"/>
    <path d="M6 20 5 9q0-2 2-1l8 5q4-1 8 0l7-6q2-1 2 1l1 13q0 10-13 10H16Q4 31 6 20" />
    <path className="cat-face" d="M10 22q3 3 6 0m6 0q3 3 6 0m-10 3h2" strokeWidth="1.7" strokeLinecap="round" fill="none" />
    <path className="cat-dream" d="M38 4h5l-5 5h5" stroke="currentColor" strokeWidth="1.5" fill="none" />
  </svg>
}

export function IslandDesk({ children, logout }: { children: ReactNode; logout?: () => void }) {
  const [expanded, setExpanded] = useState(true)
  const [skin, setSkin] = useState(savedMaterial)
  const [update, setUpdate] = useState<IslandUpdate>()
  const [view, setView] = useState<UpdateView>()
  const attention = !!update?.latest || update?.phase === 'error'
  const check = () => { setView('check'); island?.update?.('check') }
  useEffect(() => island?.onUpdate?.((next, open) => {
    setUpdate(next)
    if (open) { setExpanded(true); setView(open) }
  }), [])
  const [activity, setActivity] = useState<IslandActivity>([])
  const [index, setIndex] = useState(0)
  const current = activity.length ? index % activity.length : 0
  const active = activity[current]
  // The sharing marker is redundant in the pill. Keep both ends of longer names distinguishable.
  const displayName = Array.from(active?.name.replace(/(.+)（已共享）$/, '$1') ?? '')
  useEffect(() => island?.onExport?.(state => {
    if (state === 'completed') toast.success('会话已导出')
    else if (state === 'cancelled') toast('已取消导出')
    else toast.error('导出中断，请重试')
  }), [])
  useEffect(() => {
    if (expanded || activity.length < 2) return
    const timer = window.setInterval(() => setIndex(i => (i + 1) % activity.length), 3000)
    return () => window.clearInterval(timer)
  }, [expanded, activity.length])
  useLayoutEffect(() => {
    const off = island?.onDock?.(edges => { document.body.dataset.dock = edges })
    return () => { off?.(); delete document.body.dataset.dock }
  }, [])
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
  useEffect(() => island?.onExpand?.(() => setExpanded(true)), [])
  useLayoutEffect(() => {
    const change = (event: Event) => setActivity((event as CustomEvent<IslandActivity>).detail)
    const notice = (event: Event) => setUnread((event as CustomEvent<boolean>).detail)
    window.addEventListener('island:unread', notice)
    window.addEventListener('island:status', change)
    return () => {
      window.removeEventListener('island:status', change)
      window.removeEventListener('island:unread', notice)
    }
  }, [])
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
  const replying = activity.some(a => a.thinking)
  useEffect(() => { island?.update?.(replying ? 'busy' : 'idle') }, [replying])
  const light = replying ? 'replying' : unread ? 'notice' : expanded ? 'open' : 'idle'
  const status = active?.thinking ? '正在思考' : '等待回答'
  const fold = () => {
    animate.current = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setExpanded(!expanded)
  }
  return <div ref={shell} className="island-shell flex h-dvh flex-col overflow-hidden" data-expanded={expanded}>
    <span aria-hidden="true" className="island-light" data-light={light}><i /></span>
    <div className="island-toolbar flex shrink-0 items-center gap-1">
      <Button type="button" variant="ghost" className="island-handle min-w-0 flex-1 justify-start"
        title={expanded ? '拖动调整位置，双击收起' : (active ? active.name + status + ' · ' : '') + '双击展开'}
        aria-label={expanded ? '双击收起灵动岛' : '双击展开灵动岛'}
        aria-expanded={expanded} onPointerDown={begin} onPointerMove={move} onLostPointerCapture={finish}
        onClick={event => { if (event.detail === 0) fold() }}
        onDoubleClick={() => { if (!moved.current) fold() }}>
        {expanded || active ? <span aria-hidden="true" className="island-wave" data-active={replying}>
          <i /><i /><i /><i /><i />
        </span> : <SleepingCat />}
        {expanded ? <span>SMBot</span> : active ? <>
          <span key={active.id} className="island-ticker flex min-w-0 items-center gap-1 text-xs">
            <span className="flex min-w-0">
              <span className="truncate">{displayName.slice(0, -2).join('')}</span>
              <span className="shrink-0">{displayName.slice(-2).join('')}</span>
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">{status}</span>
          </span>
          {activity.length > 1 && <span className="island-count text-xs">{current + 1}/{activity.length}</span>}
        </> : <span className="text-muted-foreground">{unread ? '有更新' : '休息中'}</span>}
        {unread && <span className="island-unread" role="status" aria-label="有更新" />}
        {!expanded && !active && <GripVertical aria-hidden className="ml-auto text-muted-foreground" />}
      </Button>
      {expanded && <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="切换外观" title="切换外观">
              <Palette aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuLabel>灵动岛外观</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={skin} onValueChange={setSkin}>
              {materials.map(({ id, label: name, Icon }) => <DropdownMenuRadioItem key={id} value={id}><Icon />{name}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="设置" title="设置与更新" className="relative">
              <Settings aria-hidden />{attention && <span className="island-update-dot" aria-label="更新提醒" />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuLabel>设置</DropdownMenuLabel>
            {!island?.hide && island?.quit && <DropdownMenuItem onSelect={island.quit}><X />退出旧版，从快捷方式重开</DropdownMenuItem>}
            {island?.update && <DropdownMenuItem onSelect={check}><RefreshCw />检查更新
              {attention && <span className="island-update-dot" />}
            </DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => setView('about')}><Info />关于 SMBot
              {update && <span className="ml-auto text-xs text-muted-foreground">v1.0.{update.current}</span>}
            </DropdownMenuItem>
            {logout && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={logout}><LogOut />退出登录</DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="收起灵动岛" title="收起为胶囊" onClick={fold}><ChevronDown aria-hidden /></Button>
        {island?.hide && <Button type="button" size="icon-sm" variant="ghost" aria-label="隐藏到托盘" title="隐藏窗口，从托盘或菜单栏恢复"
          onClick={island.hide}><X aria-hidden /></Button>}
      </>}
    </div>
    <IslandUpdateDialog view={view} state={update} busy={replying} close={() => setView(undefined)} check={check} />
    <div inert={!expanded} className="island-content min-h-0 flex-1 overflow-auto">{children}</div>
    {expanded && island?.resizeStart && ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'].map(edge =>
      <span key={edge} aria-hidden="true" className="island-edge" data-edge={edge} title="拖动调整窗口大小"
        onPointerDown={begin} onPointerMove={move} onLostPointerCapture={finish} />)}
  </div>
}
