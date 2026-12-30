import type { ChatDrafts } from '@/lib/team-chat-drafts'
import { chatAddress, chatPeer } from './team-chat/conversation'
import { DraftProvider } from './drafts'
import { projectAddress, projectRoute } from './coordination'
import type { CalendarMemory } from './Schedules'
import { routeLabel } from '@/lib/router'
import { isValid, parseISO } from 'date-fns'
import { projectRequest } from './request'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, ChartNoAxesCombined, FolderPlus, ListChecks, Plus, MessagesSquare } from 'lucide-react'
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
  overview: ['项目总览', ChartNoAxesCombined, 'violet'],
  projects: ['项目任务', ListChecks, 'blue'],
  calendar: ['项目日历', CalendarDays, 'amber'],
  members: ['团队沟通', MessagesSquare, 'teal'],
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

type Props = { noticeSlot?: (node: HTMLDivElement | null) => void; drafts: ChatDrafts; username: string; unread: number; onUnread: (count: number) => void }

export default function ProjectsPage(props: Props) {
  return <DraftProvider username={props.username}><ProjectsContent {...props} /></DraftProvider>
}

function ProjectsContent({ username, unread, onUnread, drafts, noticeSlot }: Props) {
  const [route, select] = useHashTabs(tabs, 'overview')
  const tab = route === 'mine' ? 'projects' : route
  const tabStrip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Reveal the selected tab after the browser has handled focus scrolling.
    const frame = requestAnimationFrame(() => {
      const strip = tabStrip.current
      const selectedTab = strip?.querySelector('[role="tab"][aria-selected="true"]')
      if (!strip || !selectedTab || strip.scrollWidth <= strip.clientWidth) return
      const viewport = strip.getBoundingClientRect()
      const selected = selectedTab.getBoundingClientRect()
      if (selected.left < viewport.left) strip.scrollLeft += selected.left - viewport.left
      else if (selected.right > viewport.right) strip.scrollLeft += selected.right - viewport.right
    })
    return () => cancelAnimationFrame(frame)
  }, [tab])
  const chatting = tab === 'members'
  const [address, setAddress] = useState(() => (typeof window === 'undefined' ? '' : location.hash))
  const lastChat = useRef('')
  useEffect(() => {
    if (address === '#members' || address.startsWith('#members/')) lastChat.current = chatPeer(address)
  }, [address])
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
  const { selected, view, linkedTask } = projectRoute(address)
  const calendar = useRef<CalendarMemory>({})
  const lastView = useRef('')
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
    if (location.hash.startsWith('#members')) return
    if (next?.type === 'detail') {
      const base = location.hash.split('/')[0] || '#overview'
      const from = projectRoute(location.hash)
      if (!from.linkedTask) returnHash.current = location.hash || base
      const prefix = base === '#projects'
        ? projectAddress(next.task.project.id, from.view)
        : base + '/' + next.task.project.id
      history.replaceState(history.state, '', prefix + '/' + next.task.id)
      // Keep the source view mounted while the address points to the task.
      return
    } else if (projectRoute(location.hash).linkedTask) {
      const base = location.hash.split('/')[0]
      const from = projectRoute(location.hash)
      const fallback = base === '#projects' ? projectAddress(from.selected, from.view) : base
      history.replaceState(history.state, '', returnHash.current || fallback)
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
  useEffect(() => {
    if (tab === 'projects' && /^#(projects|mine)(\/|$)/.test(address) && !linkedTask) lastView.current = address
  }, [tab, address, linkedTask])
  const open = (key: Tab) => {
    if (key === 'members' && lastChat.current) {
      window.location.hash = chatAddress(lastChat.current)
      return
    }
    if (key === 'projects' && data) {
      if (!lastView.current) return go(lastSelection(data))
      window.location.hash = lastView.current
      return
    }
    setAddress('#' + key)
    select(key)
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }
  const props = { refresh, edit, complete, pending, go }
  const current = detailTask(data?.projects ?? [], editor, selected, chatting ? undefined : linkedTask)
  const contact = (task: Row) => {
    const peer = task.assignee.username
    const previous = drafts.read().get(peer)
    drafts.write(peer, { text: '', ...previous, name: task.assignee.name, task: task.id, clientId: undefined })
    setEditor(undefined)
    window.location.hash = chatAddress(peer)
  }
  return (
    <WorkspaceProjectIds.Provider value={projectIds}>
      <h1 className="sr-only">{routeLabel('/todo')}</h1>
      <WorkspaceTabs
        value={tab}
        onValueChange={(value) => open(value as Tab)}
        className={tab === 'overview' ? 'min-w-0 gap-5' : 'h-full min-w-0 gap-5'}
      >
        <div className="@container flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div ref={tabStrip} className="no-scrollbar! -m-1 flex min-w-0 max-w-full items-center overflow-x-auto overscroll-x-contain p-1">
            <TabsList aria-label="日程视图" className="shrink-0">
              {tabs
                .filter((key) => key !== 'mine')
                .map((key) => {
                  const [title, Icon, swatch] = nav[key]
                  return (
                    <TabsTrigger value={key} key={key} className="group/trigger">
                      <Icon data-icon="inline-start" data-swatch={swatch} aria-hidden
                        className="opacity-70 group-data-[state=active]/trigger:opacity-100" />
                      {title}
                      {key === 'members' && unread > 0 && (
                        <>
                          <span className="sr-only">未读消息 {unread} 条</span>
                          <Badge variant="outline" radius="full" aria-hidden className="hidden @min-[26rem]:inline-flex">
                            {unread > 99 ? '99+' : unread}
                          </Badge>
                          <span aria-hidden className="text-xs tabular-nums @min-[26rem]:hidden">{unread > 99 ? '99+' : unread}</span>
                        </>
                      )}
                    </TabsTrigger>
                  )
                })}
            </TabsList>
          </div>
          {tab === 'overview' && (
            <Button type="button" size="sm" title="新建项目" aria-label="新建项目" disabled={!data} onClick={() => edit({ type: 'project' })}>
              <Plus aria-hidden />
              <span>新建项目</span>
            </Button>
          )}
        </div>
        <TabsContent
          key={tab}
          value={tab}
          className={chatting
            ? '@container/chat flex min-h-[27rem] min-w-0 flex-col'
            : tab === 'projects'
              // Leave room for the Gantt rows when the directory and toolbar stack above them.
              ? 'flex min-h-[36rem] min-w-0 flex-col xl:min-h-[28rem]'
              : 'flex min-w-0 flex-col gap-4'}
        >
          {chatting ? (
            <Suspense fallback={<Skeleton className="flex-1" />}>
              <TeamChat noticeSlot={noticeSlot} viewer={username} onUnread={onUnread} peer={chatPeer(address)} drafts={drafts}
                data={data} failedProjects={failed} edit={edit} refreshProjects={refresh} />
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
                  action={tab !== 'overview' && (
                    <Button type="button" onClick={() => edit({ type: 'project' })}>
                      <FolderPlus />
                      新建项目
                    </Button>
                  )}
                />
              ) : tab === 'overview' ? (
                <Home selected={selected} data={data} {...props} />
              ) : tab === 'projects' ? (
                <Projects
                  view={view}
                  selected={route === 'mine' ? 'mine' : selected || lastSelection(data)}
                  data={data}
                  {...props}
                />
              ) : (
                <ProjectCalendar
                  key={selected}
                  memory={calendar}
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
        <TaskDetail key={current.id} task={current} contact={current.assignee.username === username ? undefined : contact} edit={edit} close={() => edit(undefined)} refresh={refresh}
          parentScroll={editor?.type === 'detail' ? editor.parentScroll : undefined} />
      )}
      {data && editor && editor.type !== 'detail' && (
        <ProjectDialog
          key={editor.type}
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
