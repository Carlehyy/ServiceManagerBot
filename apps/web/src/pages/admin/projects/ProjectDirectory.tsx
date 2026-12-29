import { useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Layers,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
} from 'lucide-react'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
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
          aria-label="搜索项目"
          placeholder="搜索项目"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            setExpanded({})
          }}
        />
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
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
            没有匹配的项目
          </span>
        )}
      </div>
    </>
  )
}

export function ProjectDirectory({ create, ...props }: Props) {
  const [collapsed, setCollapsed] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const add = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label="新建项目"
      title="新建项目"
      onClick={() => {
        setMobileOpen(false)
        create()
      }}
    >
      <Plus />
    </Button>
  )
  return (
    <>
      {collapsed ? (
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="展开项目清单"
          title="展开项目清单"
          className="hidden xl:inline-flex"
          onClick={() => setCollapsed(false)}
        >
          <PanelLeftOpen />
        </Button>
      ) : (
        <Frame spacing="sm" dense className="hidden w-[22%] min-w-52 max-w-72 shrink-0 xl:flex">
          <FrameHeader className="flex-row items-center gap-1">
            <FrameTitle className="flex-1">项目清单</FrameTitle>
            {add}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="收起项目清单"
              title="收起项目清单"
              onClick={() => setCollapsed(true)}
            >
              <PanelLeftClose />
            </Button>
          </FrameHeader>
          <FramePanel className="flex flex-1 flex-col gap-3">
            <DirectoryList {...props} />
          </FramePanel>
        </Frame>
      )}
      <div className="flex items-center justify-between gap-2 xl:hidden">
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button type="button" variant="outline" size="sm">
              <FolderOpen />
              项目清单
              <ChevronDown />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" aria-describedby={undefined}>
            <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
              <SheetTitle>项目清单</SheetTitle>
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
