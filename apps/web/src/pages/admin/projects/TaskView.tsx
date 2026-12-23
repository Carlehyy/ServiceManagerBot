import { type Dispatch, type SetStateAction } from 'react'
import { Columns3, Save, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { priorities } from './model'

export const fields = { state: '状态', assignee: '负责人', priority: '优先级', project: '项目', progress: '进度', due: '截止日期', createdAt: '创建日期' }
export const statuses = ['全部', '进行中', '待开始', '已完成', '已逾期']
export type TaskView = {
  filter: string; priority: string; dense: boolean; completed: boolean; hidden: string[]
  sorting: { id: string; desc: boolean }[]
}
const defaults: TaskView = { filter: '全部', priority: 'all', dense: true, completed: true, hidden: ['createdAt'], sorting: [] }

export function readView(key: string | null, storage?: Pick<Storage, 'getItem'>): TaskView {
  if (!key) return defaults
  try {
    const view = JSON.parse((storage ?? localStorage).getItem(key) ?? 'null')
    if (!view || !statuses.includes(view.filter) || !['all', ...Object.keys(priorities)].includes(view.priority)
      || typeof view.dense !== 'boolean' || typeof view.completed !== 'boolean'
      || !Array.isArray(view.hidden) || !view.hidden.every((id: string) => Object.hasOwn(fields, id))
      || !Array.isArray(view.sorting) || !view.sorting.every((s: { id: string; desc: boolean }) =>
        (s.id === 'title' || Object.hasOwn(fields, s.id)) && typeof s.desc === 'boolean')) return defaults
    return view
  } catch { return defaults }
}

export function ViewControls({ storageKey, view, change }: { storageKey: string; view: TaskView; change: Dispatch<SetStateAction<TaskView>> }) {
  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(view))
      toast.success('已在本机保存视图')
    } catch { toast.error('无法保存视图，请检查浏览器存储设置') }
  }
  return <div className="flex items-center gap-1">
    <Button type="button" size="sm" variant="ghost" aria-label="保存视图" title="保存视图" onClick={save}><Save /><span className="hidden sm:inline">保存视图</span></Button>
    <Popover>
      <PopoverTrigger asChild><Button type="button" size="sm" variant="outline" aria-label="视图设置"><Settings2 /><span className="hidden sm:inline">设置</span></Button></PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <PopoverTitle>任务队列</PopoverTitle>
        <div className="flex items-center justify-between gap-2">
          排序
          <Select value={view.sorting[0]?.id ?? 'auto'} onValueChange={id => change({ ...view, sorting: id === 'auto' ? [] : [{ id, desc: view.sorting[0]?.desc ?? false }] })}>
            <SelectTrigger aria-label="排序字段"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="auto">默认顺序</SelectItem>
              {Object.entries({ title: '任务', ...fields }).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button variant="outline" type="button" disabled={!view.sorting.length}
            onClick={() => change({ ...view, sorting: [{ ...view.sorting[0], desc: !view.sorting[0].desc }] })}>{view.sorting[0]?.desc ? '降序' : '升序'}</Button>
        </div>
        <div className="flex items-center justify-between">包含已完成
          <Switch aria-label="包含已完成" checked={view.completed}
            onCheckedChange={completed => change({ ...view, completed, filter: !completed && view.filter === '已完成' ? '全部' : view.filter })} />
        </div>
        <div className="flex items-center justify-between">紧凑行距
          <Switch aria-label="紧凑行距" checked={view.dense} onCheckedChange={dense => change({ ...view, dense })} />
        </div>
        <div className="flex items-center gap-2 border-t pt-3 font-medium"><Columns3 className="size-4" />显示属性</div>
        <div className="grid grid-cols-2 gap-2">
          {Object.entries(fields).map(([id, label]) => <Label key={id}>
            <Checkbox checked={!view.hidden.includes(id)} onCheckedChange={on =>
              change({ ...view, hidden: on ? view.hidden.filter(key => key !== id) : [...view.hidden, id] })} />{label}
          </Label>)}
        </div>
      </PopoverContent>
    </Popover>
  </div>
}
