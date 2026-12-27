/**
 * 优秀实践列表：scope=all 是所有人的已发布帖子，scope=mine 是本人的全部帖子（草稿、已发布、已下线）。
 *
 * - 请求状态留在面板内：翻页、搜索失败不清空上次成功的结果。
 * - 「我的帖子」每一行可以发布、下线、删除；下线与删除先确认。发布前会先读一次帖子拿版本号，
 *   正文没填完、还有文件没传完这类情况由服务端判定并把原因直接显示出来。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import {
  ArrowUpRight,
  Bookmark,
  Clock3,
  Flame,
  Grid2X2,
  LayoutList,
  MessageCircle,
  Paperclip,
  Star,
  Users,
  X,
  BookOpen,
  PenLine,
  Search,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { Frame, FramePanel, FrameHeader, FrameTitle, FrameFooter } from '@/components/reui/frame'
import { EmptyState } from '@/components/layout'
import { Button } from '@/components/ui/button'

import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { bestPracticesHash, LIST_HASH, NEW_POST_HASH, postHash } from './bestPracticesRoute'
import { Creation, SavedCase, type PostAction } from './PersonalPractice'
import { formatPostTime, isPostNotFound, mediaCountsText, postErrorMessage } from './postFormat'
import {
  blankExtras,
  type Highlights,
  deletePost,
  fetchPost,
  fetchPosts,
  publishPost,
  unpublishPost,
  type PostListResult,
  type PostView,
  type PostStatus,
  type Social,
} from './postsApi'

import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SavedTabs } from './PracticeSaves'
import { MaterialSummary } from './MaterialsPage'
import { Category, Cover, Portrait, Reactions, column, hover, line, meta, row } from './PracticeElements'

export type PostListScope = 'all' | 'mine' | 'saved'
const modes = [
  ['recommended', '推荐', Star],
  ['latest', '最新', Clock3],
  ['hot', '热门', Flame],
] as const

function Aside({
  data,
  filter,
  onWeekly,
  reload,
}: {
  reload: () => void
  data?: Highlights
  filter: (q: string) => void
  onWeekly: () => void
}) {
  return (
    <aside aria-label="社区动态" className={column}>
      <Frame dense>
        <FrameHeader className="flex-row items-center justify-between gap-2">
          <FrameTitle className={line}>
            <MessageCircle className="size-4" />
            本周话题
          </FrameTitle>
          <Button variant="outline" asChild>
            <a href={bestPracticesHash({ view: 'weekly' })}>
              参与分享
              <ArrowUpRight data-icon="inline-end" />
            </a>
          </Button>
        </FrameHeader>
        <FramePanel className="flex flex-col gap-2">
          <a
            href={LIST_HASH}
            onClick={(e) => {
              e.preventDefault()
              onWeekly()
            }}
            className={cn('text-balance text-base font-medium leading-6', hover)}
          >
            {data?.question ?? (data ? '查看本周话题' : <Skeleton className="h-6 w-48" />)}
          </a>
          <span className={meta}>{data?.participants ? data.participants + ' 人参与' : '分享你的交接经验'}</span>
        </FramePanel>
      </Frame>
      <MaterialSummary reload={reload} files={data?.files} />
      {!!data?.authors.length && (
        <Frame dense>
          <FrameHeader>
            <FrameTitle className={line}>
              <Users className="size-4" />
              社区作者
            </FrameTitle>
          </FrameHeader>
          <FramePanel className={column}>
            {data.authors.map(({ name, count, avatarRef }, i) => (
              <a
                key={i}
                href={LIST_HASH}
                className={cn(line, 'min-w-0', hover)}
                onClick={(e) => {
                  e.preventDefault()
                  filter(name)
                }}
              >
                <Portrait name={name} avatarRef={avatarRef} />
                <span className="min-w-0 flex-1 truncate" title={name}>
                  {name}
                </span>
                <span className={cn(meta, 'shrink-0 tabular-nums')}>{count} 篇</span>
              </a>
            ))}
          </FramePanel>
        </Frame>
      )}
    </aside>
  )
}

const MIN_PAGE_SIZE = 10
const PAGE_SIZES = [MIN_PAGE_SIZE, 20, 50]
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

const statusOptions = [
  ['all', '全部'],
  ['draft', '草稿'],
  ['published', '已发布'],
  ['unpublished', '已下线'],
] as const

const feedGrid = 'grid min-w-0 gap-x-5 gap-y-6 @min-[39rem]/feed:grid-cols-2'
function PostSkeleton({ list, personal }: { list: boolean; personal: boolean }) {
  return (
    <div aria-hidden="true" className={list ? column : feedGrid}>
      {Array.from({ length: 4 }, (_, index) =>
        personal ? (
          <div key={index} className="flex min-w-0 items-center gap-4">
            <Skeleton className="aspect-[1.82] w-24 shrink-0 @sm/feed:w-32" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-1/2" />
            </div>
            {list && <Skeleton className="hidden h-7 w-56 @min-[52rem]/feed:block" />}
          </div>
        ) : (
          <div key={index} className="flex min-w-0 flex-col gap-2">
            {!list && <Skeleton className="aspect-[1.82] w-full" />}
            <Skeleton className="h-5 w-2/5" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <div className="flex gap-3">
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-4 w-20" />
            </div>
          </div>
        ),
      )}
    </div>
  )
}

export interface ListPosition {
  sort: string
  topic: string
  weekly: boolean
  list: boolean
  status: PostStatus | 'all'
  keyword: string
  page: number
  pageSize: PostPageSize
  top: number
}
export function PostListPanel({
  scope,
  memory,
}: {
  scope: PostListScope
  memory?: Partial<Record<PostListScope, ListPosition>>
}) {
  const [prior] = useState(() => memory?.[scope])
  const restoreTop = useRef(prior?.top)
  const [sort, setSort] = useState(prior?.sort ?? 'recommended')
  const [topic, setTopic] = useState(prior?.topic ?? '全部场景')
  const [weekly, setWeekly] = useState(prior?.weekly ?? false)
  const [list, setList] = useState(prior?.list ?? scope !== 'all')
  const [status, setStatus] = useState<PostStatus | 'all'>(prior?.status ?? 'all')
  const [refresh, setRefresh] = useState(0)
  const [keywordInput, setKeywordInput] = useState(prior?.keyword ?? '')
  const [keyword, setKeyword] = useState(prior?.keyword ?? '')
  const [page, setPage] = useState(prior?.page ?? 1)
  const [pageSize, setPageSize] = useState<PostPageSize>(prior?.pageSize ?? DEFAULT_PAGE_SIZE)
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
    return () => {
      mounted.current = false
    }
  }, [])

  // 仅在当前社区页面内保留各列表的位置。等内容撑开滚动区后再复位。
  useLayoutEffect(() => {
    const main = document.getElementById('admin-main')
    if (!memory || !main) return
    const position = { sort, topic, weekly, list, status, keyword, page, pageSize, top: restoreTop.current ?? main.scrollTop }
    memory[scope] = position
    const remember = () => {
      position.top = main.scrollTop
    }
    main.addEventListener('scroll', remember, { passive: true })
    return () => main.removeEventListener('scroll', remember)
  }, [memory, scope, sort, topic, weekly, list, status, keyword, page, pageSize])
  useLayoutEffect(() => {
    if (!result || restoreTop.current === undefined) return
    document.getElementById('admin-main')?.scrollTo({ top: restoreTop.current })
    restoreTop.current = undefined
  }, [result])

  // 搜索词停顿 300 毫秒后再发请求，并且从第一页开始。
  useEffect(() => {
    if (keywordInput.trim() === keyword) return
    const timer = setTimeout(() => {
      setKeyword(keywordInput.trim())
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [keywordInput, keyword])

  const load = useCallback(() => {
    const serial = ++requestSerial.current
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    let correctingPage = false
    fetchPosts(
      {
        scope,
        status: status === 'all' ? undefined : status,
        keyword,
        page,
        pageSize,
        sort: scope === 'all' ? sort : 'latest',
        topic: topic === '全部场景' ? '' : topic,
        weekly,
        highlights: scope === 'all',
      },
      controller.signal,
    )
      .then((next) => {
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
  }, [scope, keyword, page, pageSize, sort, topic, weekly, status])

  useEffect(() => {
    load()
    return () => activeRequest.current?.abort()
  }, [load, refresh])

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
  const act = async (action: PostAction, post: PostView) => {
    if (busyId) return
    setBusyId(post.id)
    try {
      if (action === 'delete') {
        await deletePost(post.id)
        if (mounted.current) toast('已删除')
      } else {
        const detail = await fetchPost(post.id)
        if (detail.updatedAt !== post.updatedAt || detail.status !== post.status) {
          if (mounted.current) {
            toast.error('这篇案例已在别处更新，请核对后再操作')
            setRefresh((n) => n + 1)
          }
          return
        }
        if (action === 'publish') await publishPost(post.id, detail.revision)
        else await unpublishPost(post.id, detail.revision)
        if (mounted.current) toast(action === 'publish' ? '已发布，其他同事现在可以看到这篇帖子' : '已下线')
      }
      if (mounted.current) setRefresh((n) => n + 1)
    } catch (reason) {
      if (!mounted.current) return
      if (isPostNotFound(reason)) setRefresh((n) => n + 1)
      toast.error(
        postErrorMessage(reason, action === 'publish' ? '发布没有完成，请打开帖子检查后再试' : '操作没有完成，请稍后重试'),
      )
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const mine = scope === 'mine'
  const saved = scope === 'saved'
  // 行内操作期间可能已切换筛选，刷新当前查询，避免旧请求覆盖新的结果。
  function updateSocial(id: string, social: Social) {
    setResult((old) => old && { ...old, items: old.items.map((item) => (item.id === id ? { ...item, social } : item)) })
    if (saved && !social.saved) setRefresh((n) => n + 1)
  }
  const filtered = keyword !== '' || weekly || topic !== '全部场景'
  const searching = status !== 'all' || filtered
  function filter(q = '', onlyWeekly = false) {
    setStatus('all')
    setKeywordInput(q)
    setKeyword(q)
    setWeekly(onlyWeekly)
    setTopic('全部场景')
    setPage(1)
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
  }
  const pageCount = result ? Math.max(1, Math.ceil(result.total / pageSize)) : 1

  const pagination = useMemo(() => ({ pageIndex: page - 1, pageSize }), [page, pageSize])
  const table = useTable({
    features: dataGridFeatures,
    data: result?.items ?? [],
    columns: POST_COLUMNS,
    getRowId: (item) => item.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: result?.total ?? 0,
    state: { pagination },
    onPaginationChange: (updater) => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      if (next.pageSize !== pagination.pageSize) {
        changePageSize(next.pageSize as PostPageSize)
        return
      }
      if (next.pageIndex !== pagination.pageIndex) setPage(next.pageIndex + 1)
    },
  })

  const empty = (() => {
    if (searching && (mine || saved))
      return {
        icon: <Search />,
        title: mine ? '没有符合条件的创作' : '没有符合条件的收藏',
        desc: mine ? '试试其他状态、场景或关键词' : '试试其他场景或关键词',
        clear: true,
      }
    if (saved && !searching)
      return { icon: <Bookmark />, title: '还没有收藏案例', desc: '在案例下方点击收藏，之后可以在这里找到它', browse: true }
    if (mine)
      return {
        icon: <BookOpen aria-hidden="true" />,
        title: '还没有创作案例',
        desc: '草稿只有你自己能看到，发布后同事就能阅读',
        action: true,
      }
    return searching
      ? {
          icon: <Search aria-hidden="true" />,
          title: '没有找到相关的帖子',
          desc: '换个关键词，或者清除搜索看看全部帖子',
          clear: true,
        }
      : {
          icon: <BookOpen aria-hidden="true" />,
          title: '还没有人分享实践',
          desc: '分享一次处理过程，或上传一份同事能用的模板',
          action: true,
        }
  })()

  return (
    <div
      className={cn(
        'grid min-w-0 items-start gap-4',
        scope === 'all' &&
          '@min-[57rem]/community:grid-cols-[minmax(0,1fr)_16rem] @min-[61rem]/community:grid-cols-[minmax(0,1fr)_18rem]',
      )}
    >
      <Frame dense className="min-w-0 @container/feed">
        <FrameHeader>
          <div
            className={cn(
              'grid grid-cols-[1fr_auto] items-center gap-2',
              mine
                ? '@min-[38rem]/feed:grid-cols-[auto_1fr_auto] @min-[52rem]/feed:grid-cols-[auto_auto_1fr_auto]'
                : '@min-[38rem]/feed:grid-cols-[auto_1fr_auto]',
            )}
          >
            {scope === 'all' ? (
              <Tabs
                value={sort}
                onValueChange={(v) => {
                  setSort(v)
                  setPage(1)
                }}
              >
                <TabsList variant="line" aria-label="实践排序">
                  {modes.map(([value, label, Icon]) => (
                    <TabsTrigger key={value} value={value}>
                      <Icon className="hidden @min-[38rem]/feed:block" />
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            ) : saved ? (
              <SavedTabs counts={result?.savedCounts} />
            ) : (
              <div className={line}>
                <FrameTitle>我的创作</FrameTitle>
                {result && <span className={cn(meta, 'min-w-8 tabular-nums')}>{result.total} 篇</span>}
              </div>
            )}

            {mine && (
              <Tabs
                value={status}
                className="col-span-full row-start-2 @min-[52rem]/feed:col-span-1 @min-[52rem]/feed:row-auto @min-[52rem]/feed:ml-4"
                onValueChange={(value) => {
                  const next = statusOptions.find(([key]) => key === value)
                  if (next) {
                    setStatus(next[0])
                    setPage(1)
                  }
                }}
              >
                <TabsList variant="line" aria-label="创作状态" className="w-full @min-[38rem]/feed:w-fit">
                  {statusOptions.map(([key, label]) => (
                    <TabsTrigger key={key} value={key}>
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            )}
            <div
              className={cn(
                'col-span-full flex min-w-0 items-center justify-end gap-2',
                mine ? 'row-start-3' : 'row-start-2',
                '@min-[38rem]/feed:col-span-1 @min-[38rem]/feed:row-auto',
              )}
            >
              <InputGroup className="min-w-0 flex-1 @min-[38rem]/feed:max-w-60">
                <InputGroupAddon align="inline-start">
                  <Search aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  type="search"
                  aria-label="搜索帖子"
                  autoComplete="off"
                  maxLength={KEYWORD_MAX}
                  placeholder={mine ? '搜索案例或附件' : '搜索案例、作者或附件'}
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                />
              </InputGroup>

              <Category
                all
                value={topic}
                onChange={(v) => {
                  setTopic(v)
                  setPage(1)
                }}
              />
            </div>
            <ToggleGroup
              type="single"
              variant="outline"
              spacing={0}
              aria-label="排列方式"
              value={list ? 'list' : 'grid'}
              onValueChange={(v) => v && setList(v === 'list')}
            >
              <ToggleGroupItem value="grid" aria-label="双列图文">
                <Grid2X2 />
              </ToggleGroupItem>
              <ToggleGroupItem value="list" aria-label="列表">
                <LayoutList />
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
        </FrameHeader>
        <FramePanel className="flex min-w-0 flex-col gap-4">
          {mine && <p className="sr-only">草稿只有你自己能看到，发布后所有同事都能看到</p>}
          {filtered && (scope === 'all' || !!result?.total) && (
            <div className={row}>
              <span>
                {weekly ? '本周话题 · ' : ''}找到 {result?.total ?? 0} 篇实践
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => filter()}>
                清除筛选
                <X />
              </Button>
            </div>
          )}
          <p role="status" className="sr-only">
            {loading ? '正在加载帖子' : error ? '帖子加载失败' : result ? `共 ${result.total} 篇帖子，第 ${page} 页` : ''}
          </p>
          <div id={LIST_FOCUS_ID} tabIndex={-1} className="flex flex-col gap-3 outline-none" aria-busy={loading}>
            {error ? (
              <div ref={errorRef} tabIndex={-1} className="outline-none">
                <Alert variant="destructive">
                  <TriangleAlert aria-hidden="true" />
                  <AlertTitle>帖子加载失败</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                  <AlertAction>
                    <Button type="button" variant="outline" size="sm" onClick={load} disabled={loading}>
                      重试
                    </Button>
                  </AlertAction>
                </Alert>
              </div>
            ) : null}
            {!result && loading ? <PostSkeleton list={list} personal={mine || saved} /> : null}
            {result && result.items.length === 0 && !error ? (
              <EmptyState
                icon={empty.icon}
                title={empty.title}
                desc={empty.desc}
                action={
                  empty.browse ? (
                    <Button asChild variant="outline">
                      <a href={LIST_HASH}>浏览全部实践</a>
                    </Button>
                  ) : empty.action ? (
                    <Button asChild>
                      <a href={NEW_POST_HASH}>
                        <PenLine data-icon="inline-start" aria-hidden="true" />
                        分享案例
                      </a>
                    </Button>
                  ) : empty.clear ? (
                    <Button type="button" variant="outline" onClick={() => filter()}>
                      {scope === 'all' ? '清除搜索' : '清除筛选'}
                    </Button>
                  ) : undefined
                }
              />
            ) : null}
            {result && result.items.length > 0 && (
              <div
                key={sort + topic + page + list + weekly + status}
                className={cn(
                  'practice-reveal',
                  list
                    ? scope === 'all'
                      ? column
                      : 'flex min-w-0 flex-col divide-y [&>article]:py-4 [&>article:first-child]:pt-0 [&>article:last-child]:pb-0'
                    : feedGrid,
                  loading && 'opacity-60',
                )}
              >
                {result.items.map((post) => {
                  if (mine)
                    return (
                      <Creation
                        key={post.id}
                        post={post}
                        busy={busyId === post.id}
                        locked={!!busyId || loading}
                        onAct={(action) => act(action, post)}
                        returnFocusTo={() => document.getElementById(LIST_FOCUS_ID)}
                      />
                    )
                  if (saved)
                    return (
                      <SavedCase
                        reload={() => setRefresh((n) => n + 1)}
                        key={post.id}
                        post={post}
                        onChange={(social) => updateSocial(post.id, social)}
                      />
                    )
                  const s = post.extras ?? blankExtras()

                  return (
                    <article
                      key={post.id}
                      className={cn('flex min-w-0 flex-col gap-2', list && 'border-b pb-4 last:border-0 last:pb-0')}
                    >
                      <a
                        href={postHash(post.id)}
                        className={cn(
                          'practice-feature group flex min-w-0 grow flex-col gap-3',
                          list && 'flex-row-reverse items-center gap-4',
                          hover,
                        )}
                      >
                        {s.cover !== null && (
                          <div className={cn('w-full', list && 'w-28 shrink-0 sm:w-48')}>
                            <Cover value={s.cover} />
                          </div>
                        )}
                        <div className="flex w-full min-w-0 flex-col gap-1.5">
                          <div className={cn(line, 'flex-wrap', meta)}>
                            <span>{s.topic}</span>
                            {s.attachments.length > 0 && (
                              <>
                                <span aria-hidden className="size-1 rounded-full bg-muted-foreground/40" />
                                <span className="flex items-center gap-1">
                                  <Paperclip className="size-3.5" />
                                  {s.attachments.length} 份附件
                                </span>
                              </>
                            )}
                          </div>
                          <h2 className="practice-entry line-clamp-2 text-base leading-6 font-semibold">
                            {post.title || '未命名草稿'}
                          </h2>
                          <p
                            className={cn(
                              'practice-entry text-pretty text-sm leading-6 text-muted-foreground',
                              s.cover === null && !list ? 'line-clamp-4' : 'line-clamp-2',
                            )}
                          >
                            {post.summary || mediaCountsText(post.mediaCounts)}
                          </p>
                        </div>
                      </a>
                      <div className="flex min-w-0 items-center justify-between gap-1">
                        <div className={cn(line, 'min-w-0')}>
                          <Portrait name={post.author.displayName} avatarRef={post.author.avatarRef} size="sm" />
                          <span className="truncate text-sm font-medium" title={post.author.displayName}>
                            {post.author.displayName}
                          </span>
                          <span className={cn(meta, 'shrink-0 whitespace-nowrap')}>{formatPostTime(post.publishedAt)}</span>
                        </div>
                        <Reactions post={post} onChange={(social) => updateSocial(post.id, social)} />
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </div>
        </FramePanel>
        {result && result.total > MIN_PAGE_SIZE ? (
          <FrameFooter>
            <nav
              aria-label="帖子分页"
              className="flex min-w-0 flex-col gap-3 @min-[44rem]/feed:flex-row @min-[44rem]/feed:items-center @min-[44rem]/feed:justify-between"
            >
              <p className="text-xs text-muted-foreground tabular-nums">
                共 {result.total} 篇{pageCount > 1 ? `，第 ${page} / ${pageCount} 页` : ''}
              </p>
              {/* 不给分页传加载态：那会把按钮换成骨架，键盘焦点随之丢失。 */}
              <div className="min-w-0 grow">
                <DataGrid table={table} recordCount={result.total} i18n={POST_GRID_I18N}>
                  <DataGridPagination
                    className="sm:flex-col @min-[44rem]/feed:flex-row"
                    sizes={PAGE_SIZES}
                    info="第 {from}–{to} 篇"
                  />
                </DataGrid>
              </div>
            </nav>
          </FrameFooter>
        ) : null}
      </Frame>
      {scope === 'all' && (
        <Aside
          reload={() => setRefresh((n) => n + 1)}
          data={result?.highlights}
          filter={filter}
          onWeekly={() => filter('', true)}
        />
      )}
    </div>
  )
}
