import type { ReactNode } from 'react'
import { ClipboardList, Library, Ellipsis, Newspaper, Settings, SquarePen, Workflow } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'

type Navigation = {
  count?: number; busy: boolean
  settings: () => void; events: () => void; work: () => void; briefs: () => void
}

function actions({ count, busy, work, briefs, events }: Navigation) {
  return count === undefined ? [] : [
    { label: '工作事项', icon: ClipboardList, click: work, count, disabled: false },
    { label: '工作简报', icon: Newspaper, click: briefs, disabled: false },
    { label: '管理事件', icon: Workflow, click: events, disabled: busy },
  ]
}

function Pending({ count }: { count?: number }) {
  return count ? <Badge variant="warning-light" radius="full">{count}</Badge> : null
}

export function AssistantMenu({ ratios, ...nav }: Navigation & { ratios: ReactNode; results: () => void }) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" type="button" size={nav.count ? 'sm' : 'icon-sm'} aria-label="更多操作" title="更多操作">
        <Ellipsis /><Pending count={nav.count} />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-48">
      <DropdownMenuItem onSelect={nav.results}><Library />会话成果</DropdownMenuItem>
      {actions(nav).map(({ label, icon: Icon, click, count, disabled }) =>
        <DropdownMenuItem key={label} disabled={disabled} onSelect={click}>
          <Icon />{label}<Pending count={count} />
        </DropdownMenuItem>)}
      <DropdownMenuItem disabled={nav.busy} onSelect={nav.settings}><Settings />超级助理设置</DropdownMenuItem>
      {ratios && <><DropdownMenuSeparator />{ratios}</>}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function AssistantNavigation({ create, canCreate, ...nav }: Navigation & { create: () => void; canCreate: boolean }) {
  return <nav className="hidden shrink-0 flex-col gap-1 lg:flex" aria-label="助理工作区">
    <Button variant="outline" type="button" className="justify-start" onClick={create} disabled={!canCreate}><SquarePen />新对话</Button>
    {actions(nav).map(({ label, icon: Icon, count, click, disabled }) =>
      <Button key={label} variant="ghost" type="button" className="justify-start" onClick={click} disabled={disabled}>
        <Icon />{label}<Pending count={count} />
      </Button>)}
  </nav>
}
