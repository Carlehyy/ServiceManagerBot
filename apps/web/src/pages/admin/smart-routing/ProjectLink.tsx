import { useState } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Field, FieldLabel } from '@/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { root, type ProjectWorkspace } from '../projects/model'
import { linkRoutingItem, smartRoutingErrorMessage, type RoutingDetail } from './smartRoutingApi'

export function ProjectLink({ detail, refresh, navigate }: {
  detail: RoutingDetail; refresh: () => void; navigate?: () => void
}) {
  const { projectTask: linked, item } = detail
  const [reviewed, setReviewed] = useState(item)
  const stale = reviewed.updatedAt !== item.updatedAt || reviewed.eventCount !== item.eventCount
  const [space, setSpace] = useState<ProjectWorkspace>()
  const [project, setProject] = useState('')
  const [task, setTask] = useState('')
  const [title, setTitle] = useState(item.title.slice(0, 160))
  const [description, setDescription] = useState('')
  const [name, setName] = useState('')
  const [due, setDue] = useState('')
  const [busy, setBusy] = useState(false)
  const selected = space?.projects.find(p => p.id === project)
  const tasks = selected?.tasks.filter(t => !t.cancelled && !t.group) ?? []
  const current = tasks.find(t => t.id === task)
  const creating = project === 'new' || task === 'new'
  const valid = creating ? title.trim() && (selected || name.trim()) : current
  async function open() {
    setReviewed(item)
    setBusy(true)
    try {
      const next = await api<ProjectWorkspace>('GET', root)
      setSpace(next)
      setProject(next.projects.length ? '' : 'new')
      setTask('')
    } catch { toast.error('项目加载失败，请重试') }
    finally { setBusy(false) }
  }
  async function save() {
    if (!valid || busy) return
    const fields = { title, description, due }
    const target = selected ? {
      projectId: selected.id, projectRevision: selected.revision,
      ...(current ? { taskId: current.id, taskRevision: current.revision } : fields),
    } : { name, ...fields }
    setBusy(true)
    try {
      await linkRoutingItem(reviewed, target)
      window.dispatchEvent(new Event('smbot:projects-changed'))
      toast.success('已关联项目任务')
      setSpace(undefined)
    } catch (error) {
      toast.error(smartRoutingErrorMessage(error, '关联失败，请核对事项和任务后重试'))
      setSpace(undefined)
    } finally { refresh(); setBusy(false) }
  }
  if (detail.projectUnavailable) return <Button type="button" size="sm" variant="outline" onClick={refresh}>项目暂不可用，重试</Button>
  if (linked === null) return <p className="text-muted-foreground">关联任务已不可见</p>
  if (linked) return <div className="flex min-w-0 flex-col gap-1">
    <span className="break-all font-medium">{linked.project} · {linked.title}</span>
    <span className="text-muted-foreground">{linked.assignee} · {linked.cancelled ? '已取消' : (linked.blocked ? '受阻 · ' : '') + linked.progress + '%'} · {linked.due || '待排期'}</span>
    {linked.latest && <p className="line-clamp-2 break-all">{linked.latest}</p>}
    {!linked.cancelled && <Button asChild size="sm" variant="outline" className="self-start">
      <a href={`/todo#projects/${linked.projectId}/${linked.taskId}`} onClick={navigate}>查看项目任务</a>
    </Button>}
  </div>
  if (!detail.canLink) return null
  if (!space) return <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void open()}>关联项目任务</Button>
  return <div className="flex min-w-0 flex-col gap-3">
    <Select value={project} onValueChange={id => { setProject(id); setTask('') }} disabled={busy}>
      <SelectTrigger aria-label="选择项目" className="w-full min-w-0"><SelectValue placeholder="选择项目" /></SelectTrigger>
      <SelectContent>
        {space.projects.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
        <SelectItem value="new">新建项目</SelectItem>
      </SelectContent>
    </Select>
    {project === 'new' && <Input aria-label="新项目名称" placeholder="新项目名称" value={name} disabled={busy} maxLength={80} onChange={e => setName(e.target.value)} />}
    {selected && <Select value={task} onValueChange={setTask} disabled={busy}>
      <SelectTrigger aria-label="选择任务" className="w-full min-w-0"><SelectValue placeholder="选择已有任务" /></SelectTrigger>
      <SelectContent>
        {tasks.map(t => <SelectItem key={t.id} value={t.id}>{t.title} · {t.assignee.name} · {t.due || '待排期'}</SelectItem>)}
        {selected.owned && ['planning', 'active'].includes(selected.phase ?? '') && <SelectItem value="new">新建任务</SelectItem>}
      </SelectContent>
    </Select>}
    {creating && <>
      <Field><FieldLabel htmlFor="linked-title">任务名称</FieldLabel>
        <Input id="linked-title" value={title} maxLength={160} disabled={busy} onChange={e => setTitle(e.target.value)} /></Field>
      <Field><FieldLabel htmlFor="linked-due">截止日期（选填）</FieldLabel>
        <Input id="linked-due" type="date" value={due} disabled={busy} onChange={e => setDue(e.target.value)} /></Field>
      <Textarea aria-label="任务说明" placeholder="可填写已确认的决定和交付要求" value={description} disabled={busy}
        maxLength={4000} onChange={e => setDescription(e.target.value)} />
      <p className="text-muted-foreground">由我负责，项目成员能看到以上内容。原消息与对话保持私密。</p>
    </>}
    {current && <p className="text-muted-foreground">仅本人可见此关联，不改动原任务。</p>}
    {stale && <p role="status">事项已更新。请核对下方进展，再重新打开关联。</p>}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" type="button" disabled={busy || stale || !valid} onClick={() => void save()}>{creating ? '确认创建并关联' : '确认关联'}</Button>
      <Button size="sm" type="button" disabled={busy} variant="ghost" onClick={() => setSpace(undefined)}>取消</Button>
    </div>
  </div>
}
