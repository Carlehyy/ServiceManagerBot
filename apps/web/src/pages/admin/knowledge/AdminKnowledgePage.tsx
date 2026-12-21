import { Overview } from './Overview'
import { useCallback, useEffect, useReducer, useRef, type Dispatch } from 'react'
import { Library, Plus, RefreshCw, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { CreateLibraryDialog, GrantsDialog } from './AdminKnowledgeDialogs'
import {
  classifyKnowledgeError,
  createSharedLibrary,
  listSharedLibraries,
  saveLibraryGrants,
  type CreateSharedLibraryInput,
  type SharedLibrary,
} from './adminKnowledgeApi'
import {
  adminKnowledgeReducer,
  grantsSaveInput,
  initialAdminKnowledgeState,
  KNOWLEDGE_FALLBACKS,
  libraryBadge,
  libraryLock,
  libraryLockHint,
  listAnnouncement,
  type AdminKnowledgeEvent,
  type AdminKnowledgeState,
} from './adminKnowledgeFlow'

/**
 * 共享知识库（/admin/knowledge）：管理员在这里新建共享库、给普通成员授予使用权限。
 * 只显示共享库；个人知识库由成员自己管理，这里没有入口。
 * 状态流转全部在 adminKnowledgeFlow 的 reducer 里，本组件只发请求、派发事件、渲染。
 */

const grantsText = (library: SharedLibrary) => library.grantCount === null ? '授权条数未知' : `${library.grantCount} 人已授权`

/**
 * 行上的「成员授权」。待核对或授权数据异常的库不给入口：按钮禁用，原因同时写成可见文字
 * （禁用的按钮不可聚焦，只放在 title 里读屏与键盘用户都看不到）。
 */
function LibraryAction({ library, narrow, onGrants }: { library: SharedLibrary; narrow: boolean; onGrants: (libraryId: string) => void }) {
  const lock = libraryLock(library)
  if (!lock) {
    return <Button type="button" variant="ghost" size="sm" aria-label={`成员授权：${library.name}`}
      data-library-grants={library.id} data-library-action={narrow ? 'narrow' : 'table'} onClick={() => onGrants(library.id)}>
      成员授权
    </Button>
  }
  const hintId = `admin-library-lock-${narrow ? 'narrow-' : ''}${library.id}`
  return <>
    <Button type="button" variant="ghost" size="sm" disabled aria-describedby={hintId}>成员授权</Button>
    <span id={hintId} className="text-xs text-muted-foreground">{libraryLockHint(lock)}</span>
  </>
}

/** 宽屏：共享库表格。表格在面板内横向滚动，不让整页横向滚动。 */
export function SharedLibraryTable({ libraries, onGrants }: {
  libraries: readonly SharedLibrary[]
  onGrants: (libraryId: string) => void
}) {
  return <Table className="min-w-[960px]">
    <TableCaption className="sr-only">共享库列表</TableCaption>
    <TableHeader><TableRow>
      <TableHead>名称</TableHead>
      <TableHead>描述</TableHead>
      <TableHead>成员授权</TableHead>
      <TableHead>状态</TableHead>
      <TableHead className="w-64 text-right">操作</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {libraries.map(library => <TableRow key={library.id} data-library-id={library.id}>
        <TableCell className="max-w-72 whitespace-normal break-words">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium">{library.name}</span>
            {/* ID 留给核对与反馈时指认是哪一个共享库。 */}
            <span className="font-mono text-xs text-muted-foreground break-all">{library.id}</span>
          </div>
        </TableCell>
        <TableCell className="max-w-80 whitespace-normal break-words text-muted-foreground">{library.description || '—'}</TableCell>
        <TableCell className="tabular-nums">{grantsText(library)}</TableCell>
        <TableCell><Badge variant={libraryBadge(library).variant}>{libraryBadge(library).label}</Badge></TableCell>
        <TableCell className="text-right"><span className="flex items-center justify-end gap-2">
          <LibraryAction library={library} narrow={false} onGrants={onGrants} />
        </span></TableCell>
      </TableRow>)}
    </TableBody>
  </Table>
}

/**
 * 窄屏（390px 到笔记本电脑窗口）：一条共享库一块，「成员授权」直接可见可点，不用在表格里横向滚动去找。
 * 信息与表格一致，只是堆叠起来。
 */
export function SharedLibraryStack({ libraries, onGrants }: {
  libraries: readonly SharedLibrary[]
  onGrants: (libraryId: string) => void
}) {
  return <ul aria-label="共享库列表" className="flex min-w-0 flex-col gap-4">
    {libraries.map(library => {
      const badge = libraryBadge(library)
      return <li key={library.id} data-library-id={library.id} className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-medium" title={library.name}>{library.name}</span>
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">{grantsText(library)}</span>
        {library.description && <span className="line-clamp-2 text-sm text-muted-foreground">{library.description}</span>}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <LibraryAction library={library} narrow onGrants={onGrants} />
        </div>
      </li>
    })}
  </ul>
}

/**
 * 页面本体：只渲染状态、把界面操作转成事件。单独导出，各个状态（加载、失败、空、刷新中）都能静态渲染核对。
 * submitCreate / saveGrants 由外层提供：它们负责发请求并把结果转成事件。
 */
export function AdminKnowledgeView({ state, dispatch, submitCreate, saveGrants }: {
  state: AdminKnowledgeState
  dispatch: Dispatch<AdminKnowledgeEvent>
  submitCreate: (input: CreateSharedLibraryInput) => Promise<void>
  saveGrants: () => Promise<void>
}) {
  const { load, list, create, grants } = state
  const pending = load.status === 'pending'

  /**
   * 关闭授权弹窗时接焦点的「成员授权」按钮：列表刷新会替换行节点，宽屏与窄屏又各有一个，
   * 所以按库 ID 找当前还在页面上、看得见的那个。
   */
  const findGrantsTrigger = () => {
    const libraryId = grants?.libraryId
    if (libraryId === undefined) return null
    const matches = Array.from(document.querySelectorAll<HTMLElement>('[data-library-grants]'))
      .filter(node => node.dataset.libraryGrants === libraryId)
    return matches.find(node => node.getClientRects().length > 0) ?? matches[0] ?? null
  }
  const findCreateTrigger = () => {
    const matches = Array.from(document.querySelectorAll<HTMLElement>('[data-library-create]'))
    return matches.find(node => node.getClientRects().length > 0) ?? matches[0] ?? null
  }

  const retry = () => dispatch({ type: 'refresh' })
  const openCreate = () => dispatch({ type: 'open-create' })
  const openGrants = (libraryId: string) => dispatch({ type: 'open-grants', libraryId })
  const listEmpty = list.loaded && list.libraries.length === 0
  const refreshButton = <Button type="button" variant="outline" disabled={pending} onClick={retry}>
    {pending ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" aria-hidden />}
    {pending ? '刷新中' : '刷新'}
  </Button>

  return <div className="flex min-w-0 flex-col gap-4">
    <PageHead title="知识治理" desc="检查知识服务与全平台使用情况" right={refreshButton} />
    <Overview pending={pending} />
    <span role="status" aria-live="polite" className="sr-only">{listAnnouncement(state)}</span>

    <Frame spacing="default">
      <FrameHeader className="gap-3">
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <FrameTitle role="heading" aria-level={2}>共享库</FrameTitle>
              {list.loaded && <Badge variant="outline">{list.libraries.length} 个</Badge>}
            </div>
            <FrameDescription>这里只管理平台创建的共享知识库，个人建库由创建者管理</FrameDescription>
          </div>
          {/* 列表为空时主操作放在空态里，同一区域只留一个主按钮。 */}
          {!listEmpty && <Button type="button" data-library-create disabled={!list.loaded || Boolean(grants)} onClick={openCreate}>
            <Plus data-icon="inline-start" aria-hidden />新建共享库
          </Button>}
        </div>
      </FrameHeader>

      {list.loaded && list.error && <FramePanel>
        <Alert variant="destructive">
          <TriangleAlert aria-hidden />
          <AlertTitle>刷新失败，当前显示上次读取的结果</AlertTitle>
          <AlertDescription>{list.error}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={retry}>
              {pending && <Spinner data-icon="inline-start" />}重试
            </Button>
          </AlertAction>
        </Alert>
      </FramePanel>}

      {!list.loaded && pending && <FramePanel>
        <div className="flex flex-col gap-3">
          <Skeleton className="h-10 w-full" />
          {[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-12 w-full" />)}
        </div>
      </FramePanel>}

      {!list.loaded && !pending && <FramePanel>
        <Alert variant="destructive">
          <TriangleAlert aria-hidden />
          <AlertTitle>共享库列表加载失败</AlertTitle>
          <AlertDescription>{list.error || KNOWLEDGE_FALLBACKS.list}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button>
          </AlertAction>
        </Alert>
      </FramePanel>}

      {list.loaded && list.hidden > 0 && <FramePanel>
        <Alert variant="warning">
          <AlertTitle>部分共享库没有显示</AlertTitle>
          <AlertDescription>
            有 {list.hidden} 个共享库的数据不完整，没有列在这里；如需核对请联系维护人员
          </AlertDescription>
        </Alert>
      </FramePanel>}

      {listEmpty && <FramePanel>
        <EmptyState icon={<Library aria-hidden />} title="还没有共享库" desc="新建一个共享库，再为成员授权"
          action={<Button type="button" data-library-create disabled={Boolean(grants)} onClick={openCreate}>
            <Plus data-icon="inline-start" aria-hidden />新建共享库
          </Button>} />
      </FramePanel>}

      {list.libraries.length > 0 && <FramePanel className="p-0">
        {/* 宽屏用表格，窄屏堆叠；两者由断点切换，同一时刻只显示一种。 */}
        <div className="hidden xl:block"><SharedLibraryTable libraries={list.libraries} onGrants={openGrants} /></div>
        <div className="p-4 xl:hidden"><SharedLibraryStack libraries={list.libraries} onGrants={openGrants} /></div>
      </FramePanel>}
    </Frame>

    <CreateLibraryDialog
      session={create}
      members={list.members}
      returnFocusTo={findCreateTrigger}
      onOpenChange={open => dispatch({ type: open ? 'open-create' : 'close-create' })}
      onField={(field, value) => dispatch({ type: 'create-field', field, value })}
      onGrants={change => dispatch({ type: 'create-grants', change })}
      onErrors={errors => dispatch({ type: 'create-errors', errors })}
      onSubmit={submitCreate}
    />
    <GrantsDialog
      session={grants}
      members={list.members}
      returnFocusTo={findGrantsTrigger}
      onOpenChange={open => dispatch({ type: open ? 'reload-grants' : 'close-grants' })}
      onReload={() => dispatch({ type: 'reload-grants' })}
      onChange={change => dispatch({ type: 'grants-change', change })}
      onSubmit={saveGrants}
    />
  </div>
}

export function AdminKnowledgePage() {
  const [state, dispatch] = useReducer(adminKnowledgeReducer, undefined, initialAdminKnowledgeState)
  const mounted = useRef(false)
  const createLock = useRef(false)
  const saveLock = useRef(false)
  const { load } = state

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // 列表请求：每次请求号变化且处于进行中时发一次；重新请求或离开页面时中止上一次。
  useEffect(() => {
    if (load.status !== 'pending') return
    const controller = new AbortController()
    let cancelled = false
    const seq = load.seq
    listSharedLibraries(controller.signal).then(
      result => { if (!cancelled) dispatch({ type: 'load-succeeded', seq, ...result }) },
      (error: unknown) => {
        if (cancelled) return
        dispatch({ type: 'load-failed', seq, message: classifyKnowledgeError(error, KNOWLEDGE_FALLBACKS.list).message })
      },
    )
    return () => { cancelled = true; controller.abort() }
  }, [load.status, load.seq])

  const submitCreate = useCallback(async (input: CreateSharedLibraryInput) => {
    // 同步锁先于首个 await：覆盖 React 还没刷新 disabled 时的重复点击与回车。
    if (createLock.current) return
    createLock.current = true
    dispatch({ type: 'create-started' })
    try {
      await createSharedLibrary(input)
      if (!mounted.current) return
      toast.success('共享库已新建')
      dispatch({ type: 'create-succeeded' })
    } catch (error) {
      if (mounted.current) dispatch({ type: 'create-failed', failure: classifyKnowledgeError(error, KNOWLEDGE_FALLBACKS.create) })
    } finally {
      createLock.current = false
    }
  }, [])

  const saveGrants = useCallback(async () => {
    const session = state.grants
    const input = grantsSaveInput(session, state.list.members)
    if (!session || !input || saveLock.current) return
    saveLock.current = true
    dispatch({ type: 'grants-started' })
    try {
      await saveLibraryGrants(session.libraryId, input)
      if (!mounted.current) return
      toast.success('授权已保存')
      dispatch({ type: 'grants-succeeded' })
    } catch (error) {
      if (mounted.current) dispatch({ type: 'grants-failed', failure: classifyKnowledgeError(error, KNOWLEDGE_FALLBACKS.grants) })
    } finally {
      saveLock.current = false
    }
  }, [state.grants, state.list.members])

  return <AdminKnowledgeView state={state} dispatch={dispatch} submitCreate={submitCreate} saveGrants={saveGrants} />
}
