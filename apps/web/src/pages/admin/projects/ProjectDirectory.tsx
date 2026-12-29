import { useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Layers,
  ListChecks,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { directoryGroups, pendingCount } from './taskWorkspace'
import { useProjectColor } from './useProjectColor'
import { editable, phaseNames, type Project } from './model'

type Props = {
  projects: Project[]
  selected: string
  mineCount: number
  go: (id: string) => void
  create: () => void
}

function DirectoryList({ projects, mineCount, selected, go }: Omit<Props, 'create'>) {
  const [search, setSearch] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const color = useProjectColor()
  const groups = directoryGroups(projects, search)
  function entry(id: string, label: string, count: number, project?: Project) {
    const active = selected === id
    return (
      <Button
        key={id}
        type="button"
        variant={active ? 'secondary' : 'ghost'}
        aria-current={active ? 'page' : undefined}
        className="w-full min-w-0 justify-start gap-2"
        title={label}
        onClick={() => go(id)}
      >
        {project ? (
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color(project) }} />
        ) : id === 'mine' ? (
          <ListChecks />
        ) : (
          <Layers />
        )}
        <span className="min-w-0 flex-1 truncate text-start">{label}</span>
        {project?.phase && (!editable(project) || project.phase === 'completed') ? (
          <span className="text-xs text-muted-foreground">{phaseNames[project.phase]}</span>
        ) : (
          count > 0 && <span className="text-xs text-muted-foreground tabular-nums" title="待办按未拆分任务和子任务统计">待办 {count}</span>
        )}
      </Button>
    )
  }
  return (
    <>
      <InputGroup>
        <InputGroupInput
          ref={input}
          aria-label="搜索项目"
          placeholder="搜索项目"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            setExpanded({})
          }}
        />
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        {search && <InputGroupAddon align="inline-end">
          <InputGroupButton type="button" size="icon-xs" aria-label="清空项目搜索" onClick={() => {
            setSearch('')
            setExpanded({})
            input.current?.focus()
          }}><X aria-hidden /></InputGroupButton>
        </InputGroupAddon>}
      </InputGroup>
      <div className="flex flex-col gap-1">
        {entry('mine', '我的任务', mineCount)}
        {entry(
          'all',
          '全部任务',
          projects.reduce((n, p) => n + pendingCount(p), 0),
        )}
      </div>
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain -mx-1 px-1 py-1">
        {groups.map(({ label, items, archived }) => {
          const open = expanded[label] ?? (!!search.trim() || !archived || items.some((p) => p.id === selected))
          return (
            <Collapsible key={label} open={open} onOpenChange={(value) => setExpanded({ ...expanded, [label]: value })}>
              <CollapsibleTrigger asChild>
                <Button type="button" size="sm" variant="ghost" className="w-full justify-start text-muted-foreground">
                  {open ? <ChevronDown /> : <ChevronRight />}
                  {label} <span className="tabular-nums">{items.length}</span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="flex min-w-0 flex-col gap-1">
                {items.map((p) => entry(p.id, p.name, pendingCount(p), p))}
              </CollapsibleContent>
            </Collapsible>
          )
        })}
        {!groups.length && (
          <span role="status" className="text-center text-sm text-muted-foreground">
            {search.trim() ? '没有匹配的项目' : '暂无项目'}
          </span>
        )}
      </div>
    </>
  )
}

export function ProjectDirectory({ create, ...props }: Props) {
  const [mobileOpen, setMobileOpen] = useState(false)
  return (
    <>
      <Frame spacing="sm" dense className="hidden w-[22%] min-w-52 max-w-72 shrink-0 xl:flex">
        <FrameHeader className="flex-row items-center gap-1">
          <FrameTitle className="flex-1">项目清单</FrameTitle>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="新建项目" title="新建项目" onClick={create}>
            <Plus />
          </Button>
        </FrameHeader>
        <FramePanel className="flex flex-1 flex-col gap-3">
          <DirectoryList {...props} />
        </FramePanel>
      </Frame>
      <div className="flex items-center justify-between gap-2 xl:hidden">
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button type="button" variant="outline" size="sm">
              <FolderOpen />
              项目清单
              <ChevronDown />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" aria-describedby={undefined} className="gap-0">
            <SheetHeader className="border-b">
              <SheetTitle>项目清单</SheetTitle>
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
              <DirectoryList
                {...props}
                go={(id) => {
                  setMobileOpen(false)
                  props.go(id)
                }}
              />
            </div>
          </SheetContent>
        </Sheet>
        <Button type="button" size="sm" variant="ghost" onClick={create}>
          <Plus />
          新建项目
        </Button>
      </div>
    </>
  )
}
