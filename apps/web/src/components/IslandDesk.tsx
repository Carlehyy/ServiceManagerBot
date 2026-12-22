import { useEffect, useState, type ReactNode } from 'react'
import { AudioLines, ChevronUp, LogOut, X } from 'lucide-react'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { island } from '@/lib/island'

export function IslandDesk({ children, logout }: { children: ReactNode; logout: () => void }) {
  const [expanded, setExpanded] = useState(true)
  const [label, setLabel] = useState('数字员工')
  const [unread, setUnread] = useState(false)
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
  useEffect(() => {
    document.body.classList.toggle('island-folded', !expanded)
    island?.resize(expanded)
    return () => { document.body.classList.remove('island-folded'); island?.resize(true) }
  }, [expanded])
  return <div className="flex h-dvh flex-col overflow-hidden">
    <div className="flex shrink-0 items-center justify-center gap-1 py-1">
      <Button type="button" className="min-w-0 rounded-full" aria-expanded={expanded} onClick={() => { setUnread(false); setExpanded(!expanded) }}>
        {expanded ? <AudioLines /> : <Avatar size="sm"><AvatarFallback>{Array.from(label)[0]}</AvatarFallback></Avatar>}
        {unread && <span>有更新</span>}<span className="truncate">{label}</span>{expanded && <ChevronUp />}
      </Button>
      {expanded && <>
        <Button type="button" size="sm" variant="ghost" onClick={logout}><LogOut />退出登录</Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="退出灵动岛" onClick={() => island?.quit()}><X /></Button>
      </>}
    </div>
    <div hidden={!expanded} className="admin-page-enter min-h-0 flex-1">{children}</div>
  </div>
}
