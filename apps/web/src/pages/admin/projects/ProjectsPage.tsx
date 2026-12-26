import { isValid, parseISO } from 'date-fns'
import { projectRequest } from './request'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, ChartNoAxesCombined, ChartNoAxesGantt, FolderPlus, ListChecks, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { useHashTabs, subscribeHashChange } from '@/hooks/use-hash-tabs'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ProjectDialog } from './ProjectDialog'
import { TaskGrid } from './TaskGrid'
import { editable, dueOrder, root, tabs, taskRows, type Editor, type ProjectWorkspace, type Row, type Tab } from './model'

import { WorkspaceProjectIds } from './timeline'
import { Projects } from './Workspace'
import { Home } from './ProjectHome'
import { portfolio } from './portfolio'
import { TaskDetail } from './TaskDetail'
const ProjectCalendar = lazy(() => import('./Schedules').then((m) => ({ default: m.ProjectCalendar })))
const nav = {
  overview: ['项目总览', ChartNoAxesCombined],
  mine: ['我的任务', ListChecks],
  projects: ['项目管理', ChartNoAxesGantt],
  calendar: ['项目日历', CalendarDays],
} as const

function Loading() {
  return (
    <div role="status" aria-label="正在加载项目" className="flex flex-col gap-4">
      <Skeleton className="h-10 w-48" />
      <Skeleton className="h-32" />
      <Skeleton className="h-64" />
    </div>
  )
}

export default function ProjectsPage() {
  const [tab, select] = useHashTabs(tabs, 'overview')
  const [address, setAddress] = useState(() => (typeof window === 'undefined' ? '' : location.hash))
  const returnHash = useRef('')
  useEffect(
    () =>
      subscribeHashChange((hash) => {
        returnHash.current = ''
        setAddress(hash)
        setEditor(undefined)
      }),
    [],
  )
  const [, selected = '', linkedTask] = address.split('/')
  const [anchor, scope] = selected.split('~')
  const date = anchor.replace(/^full-/, '')
  const calendarDay = tab === 'calendar' && /^\d{4}-\d{2}-\d{2}$/.test(date) && isValid(parseISO(date)) ? date : undefined
  const [data, setData] = useState<ProjectWorkspace>()
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const edit = useCallback((next?: Editor) => {
    setEditor(next)
    if (next?.type === 'detail') {
      const base = location.hash.split('/')[0] || '#overview'
      if (!location.hash.split('/')[2]) returnHash.current = location.hash || base
      history.replaceState(history.state, '', base + '/' + next.task.project.id + '/' + next.task.id)
      // Keep the source view mounted while the address points to the task.
      return
    } else if (location.hash.split('/')[2]) {
      const [base, project] = location.hash.split('/')
      history.replaceState(history.state, '', returnHash.current || base + (base === '#projects' ? '/' + project : ''))
      returnHash.current = ''
    }
    setAddress(location.hash)
  }, [])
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
      setEditor((old) => {
        if (!old) return old
        const project = old.type === 'detail' ? old.task.project : old.project
        const current = next.projects.find((p) => p.id === project?.id)
        if (project && !current) return undefined
        if (old.type !== 'project' && old.task) {
          const task = current?.tasks.find((t) => t.id === old.task?.id)
          if (!task || task.group || task.cancelled || task.mine !== old.task.mine) return undefined
        }
        return old
      })
    } catch {
      if (!controller.signal.aborted) {
        setFailed(true)
        setData(undefined)
        edit(undefined)
      }
    }
  }, [])
  useEffect(() => {
    void refresh()
    const active = () => {
      if (!document.hidden) void refresh()
    }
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
  const complete = useCallback(
    async (task: Row) => {
      setPending(true)
      try {
        const url = root + '/tasks/' + task.id + '/progress'
        await projectRequest('PATCH', url, {
          revision: task.revision,
          ...(task.progress === 100 ? { action: task.undoable ? 'undo' : 'reopen' } : { progress: 100 }),
        })
        if (task.progress < 100)
          toast.success(task.milestone ? '任务已完成，里程碑已达成' : '已完成', {
            action: {
              label: '撤销',
              onClick: () => {
                void projectRequest('PATCH', url, { revision: task.revision + 1, action: 'undo' })
                  .catch((e) => toast.error(e instanceof ApiError ? e.message : '撤销失败'))
                  .finally(refresh)
              },
            },
          })
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '更新失败，请重试')
      } finally {
        await refresh()
        setPending(false)
      }
    },
    [refresh],
  )
  const rows = useMemo(
    () =>
      taskRows(data?.projects ?? [], true)
        .filter((row) => editable(row.project) || row.progress === 100)
        .sort((a, b) => Number(a.progress === 100) - Number(b.progress === 100) || dueOrder(a, b)),
    [data],
  )
  useEffect(() => {
    if (!linkedTask || !data) return
    const task = taskRows(data.projects).find((t) => t.id === linkedTask && t.project.id === selected)
    if (task) setEditor((old) => old ?? { type: 'detail', task })
  }, [linkedTask, selected, !!data])
  const projectIds = useMemo(() => data?.projects.map((p) => p.id) ?? [], [data])
  const canCreate = data?.projects.some((p) => p.owned && editable(p)) ?? false
  const open = (key: Tab) => {
    select(key)
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }
  function go(id: string) {
    if (id === 'mine') {
      open('mine')
      return
    }
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
    window.location.hash = 'projects' + (id ? '/' + id : '')
  }
  const props = { refresh, edit, complete, pending, go }
  const current = editor?.type === 'detail' ? taskRows(data?.projects ?? []).find((t) => t.id === editor.task.id) : undefined
  return (
    <WorkspaceProjectIds.Provider value={projectIds}>
      <h1 className="sr-only">项目管理</h1>
      <WorkspaceTabs value={tab} onValueChange={(value) => open(value as Tab)} className="min-w-0 gap-5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b pb-1">
          <div className="min-w-0 overflow-x-auto overflow-y-hidden pb-0.5">
            <TabsList variant="line" aria-label="项目视图" className="sm:gap-4">
              {tabs.map((key) => {
                const [title, Icon] = nav[key]
                return (
                  <TabsTrigger value={key} key={key}>
                    <Icon aria-hidden className="hidden sm:block" />
                    {title}
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新项目" onClick={refresh}>
              <RefreshCw />
            </Button>
          </div>
        </div>
        <TabsContent key={tab} value={tab} className="flex min-w-0 flex-col gap-4">
          {failed ? (
            <Alert variant="destructive">
              <AlertTitle>项目加载失败</AlertTitle>
              <AlertDescription>请稍后重试</AlertDescription>
              <AlertAction>
                <Button type="button" size="sm" variant="outline" onClick={refresh}>
                  重试
                </Button>
              </AlertAction>
            </Alert>
          ) : !data ? (
            <Loading />
          ) : (
            <Suspense fallback={<Loading />}>
              {!data.projects.length ? (
                <EmptyState
                  title="还没有项目"
                  desc="创建项目后即可添加任务，也可以接收同事分派的任务。"
                  action={
                    <Button type="button" onClick={() => edit({ type: 'project' })}>
                      <FolderPlus />
                      新建项目
                    </Button>
                  }
                />
              ) : tab === 'overview' ? (
                <Home selected={selected} data={data} {...props} />
              ) : tab === 'projects' ? (
                <Projects selected={selected} data={data} {...props} />
              ) : tab === 'calendar' ? (
                <ProjectCalendar
                  key={selected}
                  day={calendarDay}
                  focusDue={!!calendarDay && !selected.startsWith('full-')}
                  projects={(calendarDay && scope
                    ? portfolio(data.projects, scope).items.map((row) => row.project)
                    : data.projects
                  ).filter(editable)}
                  scope={calendarDay ? scope : undefined}
                  {...props}
                />
              ) : (
                <TaskGrid
                  go={go}
                  username={data.me.username}
                  rows={rows}
                  edit={edit}
                  canCreate={canCreate}
                  complete={complete}
                  refresh={refresh}
                  pending={pending}
                />
              )}
            </Suspense>
          )}
        </TabsContent>
      </WorkspaceTabs>
      {current && <TaskDetail key={current.id} task={current} edit={edit} close={() => edit(undefined)} refresh={refresh} />}
      {data && editor && editor.type !== 'detail' && (
        <ProjectDialog
          key={editor.type}
          panel={tab !== 'projects' && editor.type !== 'project'}
          editor={editor}
          data={data}
          close={() => edit(undefined)}
          saved={(created) => {
            edit(undefined)
            if (created) go(created)
            void refresh()
          }}
        />
      )}
    </WorkspaceProjectIds.Provider>
  )
}
