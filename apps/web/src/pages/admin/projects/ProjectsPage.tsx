import { routeLabel } from '@/lib/router'
import { isValid, parseISO } from 'date-fns'
import { projectRequest } from './request'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, ChartNoAxesCombined, FolderPlus, ListChecks, RefreshCw, UsersRound } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { useHashTabs, subscribeHashChange } from '@/hooks/use-hash-tabs'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { EmptyState } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ProjectDialog } from './ProjectDialog'
import { lastSelection } from './taskWorkspace'
import { detailTask, editable, root, tabs, type Editor, type ProjectWorkspace, type Row, type Tab } from './model'

import { WorkspaceProjectIds } from './timeline'
import { Projects } from './Workspace'
import { Home } from './ProjectHome'
import { portfolio } from './portfolio'
import { TaskDetail } from './TaskDetail'
const ProjectCalendar = lazy(() => import('./Schedules').then((m) => ({ default: m.ProjectCalendar })))
const TeamChat = lazy(() => import('./team-chat/TeamChat'))
const nav = {
  overview: ['总览', ChartNoAxesCombined],
  projects: ['任务', ListChecks],
  calendar: ['日历', CalendarDays],
  members: ['团队成员', UsersRound],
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

export default function ProjectsPage({ username, unread, onUnread }: {
  username: string
  unread: number
  onUnread: (count: number) => void
}) {
  const [route, select] = useHashTabs(tabs, 'overview')
  const tab = route === 'mine' ? 'projects' : route
  const chatting = tab === 'members'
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
  const calendarDay =
    tab === 'calendar' && /^\d{4}-\d{2}-\d{2}$/.test(date) && isValid(parseISO(date)) ? date : undefined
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
          if (!task || (task.group && old.type !== 'detail') || task.cancelled || task.mine !== old.task.mine) return undefined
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
    if (chatting) return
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
  }, [refresh, chatting])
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
  const projectIds = useMemo(() => data?.projects.map((p) => p.id) ?? [], [data])
  const go = useCallback((id: string) => {
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
    window.location.hash = id === 'mine' ? 'mine' : 'projects/' + (id || 'all')
  }, [])
  const open = (key: Tab) => {
    if (key === 'projects' && data) return go(lastSelection(data))
    select(key)
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }
  const props = { refresh, edit, complete, pending, go }
  const current = !chatting && detailTask(data?.projects ?? [], editor, selected, linkedTask)
  return (
    <WorkspaceProjectIds.Provider value={projectIds}>
      <h1 className="sr-only">{routeLabel('/todo')}</h1>
      <WorkspaceTabs
        value={tab}
        onValueChange={(value) => open(value as Tab)}
        className={tab === 'overview' ? 'min-w-0 gap-5' : 'h-full min-w-0 gap-5'}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b pb-1">
          <div className="min-w-0 overflow-x-auto overflow-y-hidden pb-0.5">
            <TabsList variant="line" aria-label="日程视图" className="sm:gap-4">
              {tabs
                .filter((key) => key !== 'mine')
                .map((key) => {
                  const [title, Icon] = nav[key]
                  return (
                    <TabsTrigger value={key} key={key}>
                      <Icon aria-hidden className="hidden sm:block" />
                      {title}
                      {key === 'members' && unread > 0 && (
                        <Badge variant="outline" radius="full">
                          <span className="sr-only">未读消息 {unread} 条</span>
                          <span aria-hidden>{unread > 99 ? '99+' : unread}</span>
                        </Badge>
                      )}
                    </TabsTrigger>
                  )
                })}
            </TabsList>
          </div>
          {!chatting && (
            <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新项目" onClick={refresh}>
              <RefreshCw />
            </Button>
          )}
        </div>
        <TabsContent
          key={tab}
          value={tab}
          className={chatting ? 'flex min-h-0 min-w-0 flex-col' : tab === 'projects' ? 'flex min-h-96 min-w-0 flex-col' : 'flex min-w-0 flex-col gap-4'}
        >
          {chatting ? (
            <Suspense fallback={<Skeleton className="flex-1" />}>
              <TeamChat viewer={username} onUnread={onUnread} />
            </Suspense>
          ) : failed ? (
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
                <Projects
                  selected={route === 'mine' ? 'mine' : selected || lastSelection(data)}
                  data={data}
                  {...props}
                />
              ) : (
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
              )}
            </Suspense>
          )}
        </TabsContent>
      </WorkspaceTabs>
      {current && (
        <TaskDetail key={current.id} task={current} edit={edit} close={() => edit(undefined)} refresh={refresh} />
      )}
      {data && editor && editor.type !== 'detail' && (
        <ProjectDialog
          key={editor.type}
          panel={editor.type !== 'project'}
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
