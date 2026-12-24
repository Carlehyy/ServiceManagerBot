import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, ChartNoAxesCombined, ChartNoAxesGantt, FolderPlus, ListChecks, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ProjectDialog } from './ProjectDialog'
import { TaskGrid } from './TaskGrid'
import { root, tabs, taskRows, type Editor, type ProjectWorkspace, type Row, type Tab } from './model'

const Overview = lazy(() => import('./Overview').then(m => ({ default: m.Overview })))
const ProjectTimeline = lazy(() => import('./Schedules').then(m => ({ default: m.ProjectTimeline })))
const ProjectCalendar = lazy(() => import('./Schedules').then(m => ({ default: m.ProjectCalendar })))
const nav = {
  overview: ['项目总览', ChartNoAxesCombined], mine: ['我的任务', ListChecks],
  projects: ['项目管理', ChartNoAxesGantt], calendar: ['项目日历', CalendarDays],
} as const

function Loading() {
  return <div role="status" aria-label="正在加载项目" className="flex flex-col gap-4">
    <Skeleton className="h-10 w-48" /><Skeleton className="h-32" /><Skeleton className="h-64" />
  </div>
}

export default function ProjectsPage() {
  const [tab, select] = useHashTabs(tabs, 'overview')
  const [data, setData] = useState<ProjectWorkspace>()
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const [editor, edit] = useState<Editor>()
  const request = useRef<AbortController | null>(null)
  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    try {
      const next = await api<ProjectWorkspace>('GET', root, undefined, { signal: controller.signal })
      if (controller.signal.aborted) return
      setData(next)
      setFailed(false)
      edit(old => {
        if (!old) return old
        const project = old.type === 'detail' ? old.task.project : old.project
        const current = next.projects.find(p => p.id === project?.id)
        if (project && !current) return undefined
        if (old.type !== 'project' && old.task) {
          const task = current?.tasks.find(t => t.id === old.task?.id)
          if (!task || task.mine !== old.task.mine) return undefined
        }
        return old
      })
    } catch {
      if (!controller.signal.aborted) { setFailed(true); setData(undefined); edit(undefined) }
    }
  }, [])
  useEffect(() => {
    void refresh()
    const active = () => { if (!document.hidden) void refresh() }
    const timer = setInterval(active, 30000)
    window.addEventListener('focus', active)
    window.addEventListener('smbot:projects-changed', active)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', active)
      window.removeEventListener('smbot:projects-changed', active)
      request.current?.abort()
    }
  }, [refresh])
  const complete = useCallback(async (task: Row) => {
    setPending(true)
    try {
      await api('PATCH', root + '/tasks/' + task.id + '/progress', { revision: task.revision, progress: task.progress === 100 ? 0 : 100 })
    } catch (e) { toast.error(e instanceof ApiError ? e.message : '更新失败，请重试') }
    finally { await refresh(); setPending(false) }
  }, [refresh])
  const rows = useMemo(() => taskRows(data?.projects ?? [], tab === 'mine'), [data, tab])
  const canCreate = data?.projects.some(p => p.owned) ?? false
  const open = (key: Tab) => {
    select(key)
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }
  return <>
    <h1 className="sr-only">项目管理</h1>
    <WorkspaceTabs value={tab} onValueChange={value => open(value as Tab)} className="min-w-0 gap-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b pb-1">
        <div className="min-w-0 overflow-x-auto overflow-y-hidden pb-0.5">
          <TabsList variant="line" aria-label="项目视图" className="sm:gap-4">{tabs.map(key => {
            const [title, Icon] = nav[key]
            return <TabsTrigger value={key} key={key}><Icon aria-hidden className="hidden sm:block" />{title}</TabsTrigger>
          })}</TabsList>
        </div>
        <div className="flex items-center gap-2">
          {data && !data.projects.length && tab === 'overview' &&
            <Button type="button" size="sm" onClick={() => edit({ type: 'project' })}><FolderPlus />新建项目</Button>}
          <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新项目" onClick={refresh}><RefreshCw /></Button>
        </div>
      </div>
      <TabsContent key={tab} value={tab} className="flex min-w-0 flex-col gap-4">
        {failed ? <Alert variant="destructive"><AlertTitle>项目加载失败</AlertTitle><AlertDescription>请稍后重试</AlertDescription>
          <AlertAction><Button type="button" size="sm" variant="outline" onClick={refresh}>重试</Button></AlertAction></Alert>
          : !data ? <Loading /> : <Suspense fallback={<Loading />}>
            {tab === 'overview' && <Overview rows={rows} show={() => open('projects')} />}
            {tab === 'projects' ? <ProjectTimeline projects={data.projects} edit={edit} refresh={refresh} />
              : tab === 'calendar' ? <ProjectCalendar projects={data.projects} edit={edit} refresh={refresh} />
              : !data.projects.length ? <EmptyState title="还没有项目" desc="创建项目后就可以添加任务，或由同事委派任务给你。"
                action={tab === 'mine' && <Button type="button" onClick={() => edit({ type: 'project' })}><FolderPlus />新建项目</Button>} />
              : <TaskGrid username={data.me.username} rows={rows} mine={tab === 'mine'} edit={edit} canCreate={canCreate} complete={complete} pending={pending} />}
          </Suspense>}
      </TabsContent>
    </WorkspaceTabs>
    {data && editor && <ProjectDialog key={editor.type} panel={tab !== 'projects' && editor.type !== 'project'} editor={editor} data={data} edit={edit} close={() => edit(undefined)}
      saved={created => { edit(undefined); if (created) open('projects'); void refresh() }} />}
  </>
}
