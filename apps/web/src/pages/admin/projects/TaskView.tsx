import { type Dispatch, type SetStateAction } from 'react'
import { ChevronDown, Save, SlidersHorizontal } from 'lucide-react'
import { toast } from 'sonner'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { priorities, type Project } from './model'

export const fields = {
  state: '状态',
  assignee: '负责人',
  priority: '优先级',
  project: '项目',
  progress: '进度',
  due: '截止日期',
  createdAt: '创建日期',
}
export const statuses = ['待办', '今天截止', '受阻', '已逾期', '已完成', '进行中', '待开始', '里程碑', '待排期', '全部']
export type TaskView = {
  projectId?: string
  filter: string
  priority: string
  dense: boolean
  completed: boolean
  hidden: string[]
  sorting: { id: string; desc: boolean }[]
}
const defaults: TaskView = {
  filter: '待办',
  priority: 'all',
  dense: true,
  completed: false,
  hidden: ['createdAt', 'assignee', 'priority'],
  sorting: [],
}

export function readView(key: string | null, storage?: Pick<Storage, 'getItem'>, fallback = defaults): TaskView {
  if (!key) return fallback
  try {
    const view = JSON.parse((storage ?? localStorage).getItem(key) ?? 'null')
    if (
      !view ||
      (view.projectId !== undefined && typeof view.projectId !== 'string') ||
      !statuses.includes(view.filter) ||
      !['all', ...Object.keys(priorities)].includes(view.priority) ||
      typeof view.dense !== 'boolean' ||
      typeof view.completed !== 'boolean' ||
      !Array.isArray(view.hidden) ||
      !view.hidden.every((id: string) => Object.hasOwn(fields, id)) ||
      !Array.isArray(view.sorting) ||
      !view.sorting.every(
        (s: { id: string; desc: boolean }) =>
          (s.id === 'title' || Object.hasOwn(fields, s.id)) && typeof s.desc === 'boolean',
      )
    )
      return fallback
    // In previously saved views, "全部" plus a hidden completion switch meant open work.
    if (view.filter === '全部' && !view.completed) return { ...view, filter: '待办' }
    return view
  } catch {
    return fallback
  }
}

export function readTableView(key: string, single: boolean) {
  return readView(key, undefined, {
    ...defaults,
    filter: '全部',
    completed: true,
    hidden: single ? ['createdAt', 'project'] : ['createdAt'],
  })
}

export function ViewControls({
  storageKey,
  view,
  change,
  projects,
  single,
  projectId,
  choose,
  count,
}: {
  single?: boolean
  projects: Project[]
  projectId: string
  choose: (id: string) => void
  count: number
  storageKey: string
  view: TaskView
  change: Dispatch<SetStateAction<TaskView>>
}) {
  const attributes = Object.entries(fields).filter(([id]) => !single || id !== 'project')
  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ ...view, projectId }))
      toast.success('已在本机保存视图')
    } catch {
      toast.error('无法保存视图，请检查浏览器存储设置')
    }
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline">
          <SlidersHorizontal />
          筛选{count > 0 && ' · ' + count}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-72 max-w-[calc(100vw-2rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto"
      >
        <PopoverTitle>筛选任务</PopoverTitle>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
          {!single && (
            <>
              <Label htmlFor="mine-project">项目</Label>
              <Select value={projectId || 'all'} onValueChange={(v) => choose(v === 'all' ? '' : v)}>
                <SelectTrigger id="mine-project" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="max-w-72">
                  <SelectItem value="all">全部项目</SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
          <Label htmlFor="mine-state">范围</Label>
          <Select
            value={view.filter}
            onValueChange={(filter) => change({ ...view, filter, completed: filter === '全部' })}
          >
            <SelectTrigger id="mine-state" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {statuses.map((f) => (
                <SelectItem key={f} value={f}>
                  {f}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Label htmlFor="mine-priority">优先级</Label>
          <Select value={view.priority} onValueChange={(priority) => change({ ...view, priority })}>
            <SelectTrigger id="mine-priority" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部优先级</SelectItem>
              {Object.entries(priorities).map(([value, name]) => (
                <SelectItem key={value} value={value}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button type="button" size="sm" variant="ghost" className="w-full justify-between">
              视图设置
              <ChevronDown />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              组内排序
              <Select
                value={view.sorting[0]?.id ?? 'auto'}
                onValueChange={(id) =>
                  change({ ...view, sorting: id === 'auto' ? [] : [{ id, desc: view.sorting[0]?.desc ?? false }] })
                }
              >
                <SelectTrigger aria-label="排序字段">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">默认顺序</SelectItem>
                  {[['title', '任务'], ...attributes].map(([key, label]) => (
                    <SelectItem key={key} value={key}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                type="button"
                disabled={!view.sorting.length}
                onClick={() => change({ ...view, sorting: [{ ...view.sorting[0], desc: !view.sorting[0].desc }] })}
              >
                {view.sorting[0]?.desc ? '降序' : '升序'}
              </Button>
            </div>
            <div className="flex items-center justify-between">
              紧凑行距
              <Switch
                aria-label="紧凑行距"
                checked={view.dense}
                onCheckedChange={(dense) => change({ ...view, dense })}
              />
            </div>
            <div className="flex items-center gap-2 border-t pt-3 font-medium">显示属性</div>
            <div className="grid grid-cols-2 gap-2">
              {attributes.map(([id, label]) => (
                <Label key={id}>
                  <Checkbox
                    checked={!view.hidden.includes(id)}
                    onCheckedChange={(on) =>
                      change({ ...view, hidden: on ? view.hidden.filter((key) => key !== id) : [...view.hidden, id] })
                    }
                  />
                  {label}
                </Label>
              ))}
            </div>
            <Button type="button" size="sm" variant="outline" onClick={save}>
              <Save />
              保存为默认视图
            </Button>
          </CollapsibleContent>
        </Collapsible>
      </PopoverContent>
    </Popover>
  )
}
