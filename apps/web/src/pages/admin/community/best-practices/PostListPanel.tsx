/**
 * 优秀实践列表：scope=all 是所有人的已发布帖子，scope=mine 是本人的全部帖子（草稿、已发布、已下线）。
 *
 * - 请求状态留在面板内：翻页、搜索失败不清空上次成功的结果。
 * - 「我的帖子」每一行可以发布、下线、删除；下线与删除先确认。发布前会先读一次帖子拿版本号，
 *   正文没填完、还有文件没传完这类情况由服务端判定并把原因直接显示出来。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { BookOpen, Ellipsis, EyeOff, PenLine, Search, Send, Trash2, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { EmptyState } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { editPostHash, LIST_HASH, MINE_HASH, NEW_POST_HASH, postHash } from './bestPracticesRoute'
import { CONFIRM_DELETE, CONFIRM_OFFLINE, PostConfirmDialog, type PostConfirmRequest } from './PostConfirmDialog'
import { formatPostTime, isPostNotFound, mediaCountsText, postBadge, postErrorMessage } from './postFormat'
import { deletePost, fetchPost, fetchPosts, publishPost, unpublishPost, type PostListResult, type PostView } from './postsApi'

export type PostListScope = 'all' | 'mine'

const PAGE_SIZES = [10, 20, 50]
type PostPageSize = (typeof PAGE_SIZES)[number]
const DEFAULT_PAGE_SIZE: PostPageSize = 20
/** 与服务端一致：关键词最多 50 个字。 */
const KEYWORD_MAX = 50
const SEARCH_DEBOUNCE_MS = 300

/** 列表容器：行被删掉、触发它的那一行不在了之后，焦点交还到这里。 */
const LIST_FOCUS_ID = 'best-practices-list'

const POST_GRID_I18N = {
  labels: {
    loading: '正在加载',
    empty: '暂无帖子',
    rowsPerPage: '每页条数',
    previousPage: '上一页',
    nextPage: '下一页',
    goToPage: (page: number) => `转到第 ${page} 页`,
    paginationEllipsis: '…',
  },
}
const POST_COLUMNS: ColumnDef<DataGridFeatures, PostView>[] = [{ accessorKey: 'id' }]

const postTitle = (post: PostView) => post.title.trim() || '未命名帖子'

function PostSkeleton() {
  return <div aria-hidden="true" className="flex flex-col">
    {Array.from({ length: 4 }, (_, index) => <div key={index} className="flex flex-col gap-2 py-3">
      <Skeleton className="h-5 w-2/5" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-3/4" />
      <div className="flex gap-3"><Skeleton className="h-4 w-16" /><Skeleton className="h-4 w-20" /></div>
    </div>)}
  </div>
}

/** 「我的帖子」里每一行的操作：编辑、发布或下线、删除。 */
function PostRowActions({ post, busy, onAct, returnFocusTo }: {
  post: PostView
  busy: boolean
  /** 执行行内操作。它结束后（无论成败）才关掉确认弹窗：关闭时焦点交还的这一行按钮已经恢复可用。 */
  onAct: (action: 'publish' | 'unpublish' | 'delete') => Promise<void>
  returnFocusTo: () => HTMLElement | null
}) {
  const [confirm, setConfirm] = useState<'unpublish' | 'delete' | null>(null)
  const request: PostConfirmRequest | null = confirm === 'delete'
    ? CONFIRM_DELETE(postTitle(post))
    : confirm === 'unpublish' ? CONFIRM_OFFLINE(postTitle(post)) : null
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={`「${postTitle(post)}」的操作`} disabled={busy}>
          {busy ? <Spinner /> : <Ellipsis />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-36">
        <DropdownMenuItem asChild><a href={editPostHash(post.id)}><PenLine />编辑</a></DropdownMenuItem>
        {post.status === 'published'
          ? <DropdownMenuItem disabled={busy} onSelect={() => setConfirm('unpublish')}><EyeOff />下线</DropdownMenuItem>
          : <DropdownMenuItem disabled={busy} onSelect={() => { void onAct('publish') }}><Send />发布</DropdownMenuItem>}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => setConfirm('delete')}><Trash2 />删除</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <PostConfirmDialog
      request={request}
      busy={busy}
      error=""
      onOpenChange={open => { if (!open) setConfirm(null) }}
      onConfirm={async () => {
        if (confirm) await onAct(confirm)
        setConfirm(null)
      }}
      returnFocusTo={returnFocusTo}
    />
  </>
}

export function PostListPanel({ scope }: { scope: PostListScope }) {
  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<PostPageSize>(DEFAULT_PAGE_SIZE)
  const [result, setResult] = useState<PostListResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const activeRequest = useRef<AbortController | null>(null)
  const requestSerial = useRef(0)
  const errorRef = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // 搜索词停顿 300 毫秒后再发请求，并且从第一页开始。
  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyword(keywordInput.trim())
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [keywordInput])

  const load = useCallback(() => {
    const serial = ++requestSerial.current
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    let correctingPage = false
    fetchPosts({ scope, keyword, page, pageSize }, controller.signal)
      .then(next => {
        if (controller.signal.aborted || serial !== requestSerial.current) return
        const lastPage = Math.max(1, Math.ceil(next.total / pageSize))
        if (page > lastPage) {
          correctingPage = true
          setPage(lastPage)
          return
        }
        setResult(next)
        setError(null)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || serial !== requestSerial.current) return
        setError(postErrorMessage(reason, '帖子加载失败，请稍后重试'))
      })
      .finally(() => {
        if (!controller.signal.aborted && serial === requestSerial.current && !correctingPage) setLoading(false)
      })
  }, [scope, keyword, page, pageSize])

  useEffect(() => {
    load()
    return () => activeRequest.current?.abort()
  }, [load])

  // 出错提示在列表上方：回到顶部并把焦点交给提示，重试按钮随之进入视野。
  useEffect(() => {
    if (error) {
      document.getElementById('admin-main')?.scrollTo({ top: 0 })
      errorRef.current?.focus()
    }
  }, [error])

  const changePageSize = (next: PostPageSize) => {
    setPageSize(next)
    setPage(1)
  }

  /** 行内操作：发布、下线要先读一次帖子的版本号；成功后刷新列表。 */
  const act = async (action: 'publish' | 'unpublish' | 'delete', post: PostView) => {
    if (busyId) return
    setBusyId(post.id)
    try {
      if (action === 'delete') {
        await deletePost(post.id)
        if (mounted.current) toast('已删除')
      } else {
        const detail = await fetchPost(post.id)
        if (action === 'publish') await publishPost(post.id, detail.revision)
        else await unpublishPost(post.id, detail.revision)
        if (mounted.current) toast(action === 'publish' ? '已发布，其他同事现在可以看到这篇帖子' : '已下线')
      }
      if (mounted.current) load()
    } catch (reason) {
      if (!mounted.current) return
      if (isPostNotFound(reason) && action !== 'publish') load()
      toast.error(postErrorMessage(reason, action === 'publish' ? '发布没有完成，请打开帖子检查后再试' : '操作没有完成，请稍后重试'))
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const selectScope = (value: string) => {
    if (value === scope || (value !== 'all' && value !== 'mine')) return
    window.location.hash = value === 'mine' ? MINE_HASH : LIST_HASH
  }

  const mine = scope === 'mine'
  const searching = keyword !== ''
  const pageCount = result ? Math.max(1, Math.ceil(result.total / pageSize)) : 1

  const pagination = useMemo(() => ({ pageIndex: page - 1, pageSize }), [page, pageSize])
  const table = useTable({
    features: dataGridFeatures,
    data: result?.items ?? [],
    columns: POST_COLUMNS,
    getRowId: item => item.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: result?.total ?? 0,
    state: { pagination },
    onPaginationChange: updater => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      if (next.pageSize !== pagination.pageSize) {
        changePageSize(next.pageSize as PostPageSize)
        return
      }
      if (next.pageIndex !== pagination.pageIndex) setPage(next.pageIndex + 1)
    },
  })

  const empty = (() => {
    if (mine) return searching
      ? { icon: <Search aria-hidden="true" />, title: '没有匹配的帖子', desc: '换个关键词试试' }
      : { icon: <BookOpen aria-hidden="true" />, title: '还没有写过帖子', desc: '把踩过的坑、好用的做法写下来，同事都能看到', action: true }
    return searching
      ? { icon: <Search aria-hidden="true" />, title: '没有找到相关的帖子', desc: '换个关键词，或者清除搜索看看全部帖子', clear: true }
      : { icon: <BookOpen aria-hidden="true" />, title: '还没有人分享实践', desc: '第一个来写：把一次处理过程、一个好用的办法讲清楚就够了', action: true }
  })()

  return <Frame>
    <FrameHeader className="gap-3">
      <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          <FrameTitle>{mine ? '我的帖子' : '优秀实践'}</FrameTitle>
          <FrameDescription>{mine ? '草稿只有你自己能看到，发布后所有同事都能看到' : '大家沉淀的做法与经验，可以按标题或正文搜索'}</FrameDescription>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ToggleGroup type="single" value={scope} onValueChange={selectScope} variant="outline" spacing={0} aria-label="帖子范围">
            <ToggleGroupItem value="all">全部</ToggleGroupItem>
            <ToggleGroupItem value="mine">我的</ToggleGroupItem>
          </ToggleGroup>
          <InputGroup className="w-full sm:w-64">
            <InputGroupAddon align="inline-start"><Search aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput
              type="search"
              value={keywordInput}
              maxLength={KEYWORD_MAX}
              autoComplete="off"
              aria-label="搜索帖子"
              placeholder="搜索标题或正文"
              onChange={event => setKeywordInput(event.target.value)}
            />
          </InputGroup>
          <Button asChild variant={result?.items.length === 0 && empty.action && !error ? 'outline' : 'default'}><a href={NEW_POST_HASH}><PenLine data-icon="inline-start" aria-hidden="true" />写帖子</a></Button>
        </div>
      </div>
    </FrameHeader>
    <p role="status" className="sr-only">{loading ? '正在加载帖子' : error ? '帖子加载失败' : result ? `共 ${result.total} 篇帖子，第 ${page} 页` : ''}</p>
    <FramePanel id={LIST_FOCUS_ID} tabIndex={-1} className="flex flex-col gap-3 outline-none" aria-busy={loading}>
      {error ? <div ref={errorRef} tabIndex={-1} className="outline-none">
        <Alert variant="destructive">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>帖子加载失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={load} disabled={loading}>重试</Button>
          </AlertAction>
        </Alert>
      </div> : null}
      {!result && loading ? <PostSkeleton /> : null}
      {result && result.items.length === 0 && !error ? <EmptyState
        icon={empty.icon}
        title={empty.title}
        desc={empty.desc}
        action={empty.action
          ? <Button asChild><a href={NEW_POST_HASH}><PenLine data-icon="inline-start" aria-hidden="true" />写帖子</a></Button>
          : empty.clear
            ? <Button type="button" variant="outline" onClick={() => setKeywordInput('')}>清除搜索</Button>
            : undefined}
      /> : null}
      {result && result.items.length > 0 ? <ul aria-label={mine ? '我的帖子列表' : '帖子列表'} className={cn('flex min-w-0 flex-col divide-y transition-opacity duration-150', loading && 'opacity-60')}>
        {result.items.map(post => {
          const badge = postBadge(post.status, post.hasUnpublishedChanges)
          const media = mediaCountsText(post.mediaCounts)
          const time = mine ? post.updatedAt : post.publishedAt ?? post.updatedAt
          return <li key={post.id} className="flex min-w-0 items-start gap-3 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <h3 className="min-w-0 text-base font-medium leading-6">
                <a
                  href={postHash(post.id)}
                  className="line-clamp-2 [overflow-wrap:anywhere] underline-offset-4 transition-colors duration-150 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
                >{postTitle(post)}</a>
              </h3>
              {post.summary ? <p className="line-clamp-2 text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]">{post.summary}</p> : null}
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {mine ? <Badge variant={badge.variant}><span className="max-w-full truncate">{badge.label}</span></Badge> : null}
                <span className="min-w-0 [overflow-wrap:anywhere]">{post.author.displayName || '同事'}</span>
                <time dateTime={time || undefined} className="tabular-nums">
                  <span className="sr-only">{mine ? '更新于 ' : '发布于 '}</span>{formatPostTime(time)}
                </time>
                {media ? <span className="tabular-nums">{media}</span> : null}
              </div>
            </div>
            {mine ? <div className="flex shrink-0 items-center">
              <PostRowActions
                post={post}
                busy={busyId === post.id}
                onAct={action => act(action, post)}
                returnFocusTo={() => document.getElementById(LIST_FOCUS_ID)}
              />
            </div> : null}
          </li>
        })}
      </ul> : null}
    </FramePanel>
    {result && result.total > 0 ? <FrameFooter>
      <nav aria-label="帖子分页" className="flex min-w-0 flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <p className="text-xs text-muted-foreground tabular-nums">共 {result.total} 篇{pageCount > 1 ? `，第 ${page} / ${pageCount} 页` : ''}</p>
        {/* 不给分页传加载态：那会把按钮换成骨架，键盘焦点随之丢失。 */}
        <div className="min-w-0 grow">
          <DataGrid table={table} recordCount={result.total} i18n={POST_GRID_I18N}>
            <DataGridPagination className="sm:flex-col lg:flex-row" sizes={PAGE_SIZES} info="第 {from}–{to} 篇" />
          </DataGrid>
        </div>
      </nav>
    </FrameFooter> : null}
  </Frame>
}
