import { AccountAvatar } from '@/components/account-avatar'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { ArrowLeft, RefreshCw, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { dataGridFeatures, DataGrid, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  CATEGORY_LABELS,
  FEEDBACK_CATEGORIES,
  FEEDBACK_CHANGED_EVENT,
  FEEDBACK_PAGE_SIZE,
  STATUS_LABELS,
  type FeedbackCategory,
  type FeedbackStatus,
  clampFeedbackPage,
  feedbackAuthorName,
  feedbackPageCount,
  formatFeedbackTime,
  statusBadgeVariant,
  statusDetailBadgeVariant,
} from '@/lib/feedback'
import {
  feedbackErrorMessage,
  feedbackImageUrl,
  listAdminFeedback,
  setFeedbackStatus,
  type AdminFeedbackView,
} from '@/lib/feedbackApi'

const PAGE_SIZE = FEEDBACK_PAGE_SIZE
const EMPTY_ITEMS: AdminFeedbackView[] = []
const GRID_I18N = {
  labels: {
    loading: '正在加载',
    empty: '暂无用户反馈',
    rowsPerPage: '每页行数',
    previousPage: '上一页',
    nextPage: '下一页',
    goToPage: (page: number) => `转到第 ${page} 页`,
    paginationEllipsis: '…',
  },
}

/** Radix Select 的 item value 不允许为空串：筛选项里的「全部」用 all 占位。 */
const ALL_FILTER = 'all'
const STATUS_OPTIONS: Array<{ value: FeedbackStatus | ''; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'pending', label: STATUS_LABELS.pending },
  { value: 'resolved', label: STATUS_LABELS.resolved },
]
const CATEGORY_OPTIONS: Array<{ value: FeedbackCategory | ''; label: string }> = [
  { value: '', label: '全部类型' },
  ...FEEDBACK_CATEGORIES.map(value => ({ value, label: CATEGORY_LABELS[value] })),
]
const selectValueOf = (value: string) => value || ALL_FILTER
const filterValueOf = <T extends string>(value: string) => (value === ALL_FILTER ? '' : value) as T

/** 提交人：显示名优先，有显示名时补一行工号便于核对；两行都截断，不把列撑宽。 */
function AuthorCell({ item }: { item: AdminFeedbackView }) {
  const name = feedbackAuthorName(item.user)
  const secondary = item.user.displayName?.trim() ? item.user.username : ''
  return <div className="flex min-w-0 items-center gap-2">
    <AccountAvatar name={name} avatarRef={item.user.avatarRef} size="sm" />
    <div className="min-w-0">
      <p className="truncate text-sm leading-5 font-medium text-foreground" title={name}>{name}</p>
      {secondary ? <p className="truncate text-xs leading-5 text-muted-foreground">{secondary}</p> : null}
    </div>
  </div>
}

function SubmittedAt({ iso }: { iso: string }) {
  return <time className="text-xs whitespace-nowrap text-muted-foreground tabular-nums" dateTime={iso}>{formatFeedbackTime(iso)}</time>
}

/** 详情里的截图：点一张放大，返回后回到网格；不看图时网格始终在原位。 */
function DetailImages({ item }: { item: AdminFeedbackView }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  /** 收起大图后要接住焦点的缩略图；大图卸掉、网格回来之后由 effect 聚焦。 */
  const pendingFocusRef = useRef<number | null>(null)

  // 换一条反馈时收起上一张放大的图。
  useEffect(() => { setOpenIndex(null) }, [item.id])

  // 收起大图后焦点回到刚才点开的那张缩略图，键盘用户不用重新找位置。
  useEffect(() => {
    if (openIndex !== null) return
    const index = pendingFocusRef.current
    if (index === null) return
    pendingFocusRef.current = null
    gridRef.current?.querySelector<HTMLElement>(`[data-image-index="${index}"]`)?.focus()
  }, [openIndex])

  if (item.images.length === 0) return <p className="text-sm text-muted-foreground">这条反馈没有截图。</p>
  const open = openIndex !== null ? item.images[openIndex] : undefined
  return <div className="flex flex-col gap-2">
    <div className="flex items-center gap-2">
      <h3 className="text-sm font-medium">截图（{item.images.length}）</h3>
      {open && <Button type="button" variant="ghost" size="sm" onClick={() => { pendingFocusRef.current = openIndex; setOpenIndex(null) }}>
        <ArrowLeft data-icon="inline-start" aria-hidden />收起大图
      </Button>}
    </div>
    {open
      ? <div
        role="img"
        aria-label={`第 ${open.index + 1} 张截图`}
        className="min-h-[50vh] w-full bg-muted bg-contain bg-center bg-no-repeat"
        style={{ backgroundImage: `url(${feedbackImageUrl(item.id, open.index)})` }}
      />
      : <div ref={gridRef} className="flex flex-wrap gap-2">
        {item.images.map(image => <Button
          key={image.index}
          type="button"
          variant="outline"
          size="icon-lg"
          aria-label={`查看第 ${image.index + 1} 张截图`}
          data-image-index={image.index}
          className="bg-cover bg-center bg-no-repeat"
          style={{ backgroundImage: `url(${feedbackImageUrl(item.id, image.index)})` }}
          onClick={() => setOpenIndex(image.index)}
        />)}
      </div>}
  </div>
}

/** 详情正文：元信息、完整描述与截图网格式。标为已处理时给出处理时间。单独导出便于在 node 环境锁定内容。 */
export function FeedbackDetailBody({ item }: { item: AdminFeedbackView }) {
  return <div className="flex flex-col gap-4">
    <dl className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <dt className="text-xs text-muted-foreground">提交人</dt>
        <dd className="flex items-center gap-1.5 text-sm">
          <AccountAvatar name={feedbackAuthorName(item.user)} avatarRef={item.user.avatarRef} size="sm" />
          <span>{feedbackAuthorName(item.user)}</span>
          {item.user.displayName?.trim() ? <span className="text-xs text-muted-foreground">{item.user.username}</span> : null}
        </dd>
        <dt className="text-xs text-muted-foreground">提交时间</dt>
        <dd><SubmittedAt iso={item.createdAt} /></dd>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <dt className="text-xs text-muted-foreground">类型</dt>
        <dd><Badge variant="outline">{CATEGORY_LABELS[item.category]}</Badge></dd>
        <dt className="text-xs text-muted-foreground">处理状态</dt>
        <dd><Badge variant={statusDetailBadgeVariant(item.status)}>{STATUS_LABELS[item.status]}</Badge></dd>
        {item.resolvedAt ? <>
          <dt className="text-xs text-muted-foreground">处理时间</dt>
          <dd><SubmittedAt iso={item.resolvedAt} /></dd>
        </> : null}
      </div>
    </dl>
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">问题描述</h3>
      <p className="text-sm leading-6 whitespace-pre-wrap break-words">{item.description}</p>
    </section>
    <DetailImages item={item} />
  </div>
}

/** 详情弹窗：标题固定、正文随内容滚动；处理状态按钮跟着当前状态给出下一步动作。 */
function FeedbackDetailDialog({ item, busy, getTrigger, onClose, onToggleStatus }: {
  item: AdminFeedbackView | null
  busy: boolean
  /** 关闭后焦点交还打开详情的那一行「查看」按钮；列表刷新会重挂行节点，故按 id 活体查找。 */
  getTrigger: () => HTMLButtonElement | null
  onClose: () => void
  onToggleStatus: (item: AdminFeedbackView) => void
}) {
  const next = item?.status === 'resolved' ? 'pending' : 'resolved'
  return <Dialog open={item !== null} onOpenChange={open => { if (!open && !busy) onClose() }}>
    {item && <DialogContent className="sm:max-w-2xl" aria-busy={busy} returnFocusTo={getTrigger}>
      <DialogHeader>
        <DialogTitle>反馈详情</DialogTitle>
        <DialogDescription>完整描述与截图；处理完后可以标记为已处理。</DialogDescription>
      </DialogHeader>
      <FeedbackDetailBody item={item} />
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>关闭</Button>
        <Button type="button" disabled={busy} onClick={() => onToggleStatus(item)}>
          {busy && <Spinner data-icon="inline-start" />}
          {next === 'resolved' ? '标记已处理' : '标记待处理'}
        </Button>
      </DialogFooter>
    </DialogContent>}
  </Dialog>
}

/**
 * 用户反馈（/admin/feedback）：管理员查看全部反馈、按状态与类型筛选，并标记处理状态。
 * 数据走服务端筛选与分页；每条记录只有查看，删除留给提交人自己。
 */
export function FeedbackAdminPage() {
  const [status, setStatus] = useState<FeedbackStatus | ''>('')
  const [category, setCategory] = useState<FeedbackCategory | ''>('')
  const [page, setPage] = useState(1)
  const [items, setItems] = useState<AdminFeedbackView[] | null>(null)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [detail, setDetail] = useState<AdminFeedbackView | null>(null)
  const [statusBusy, setStatusBusy] = useState(false)
  /** 打开详情的那一行「查看」按钮；列表刷新会重挂行，关闭时优先按 id 找活体节点，回退到原元素。 */
  const detailTriggerRef = useRef<HTMLButtonElement | null>(null)
  const detailIdRef = useRef<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setError(null)
    listAdminFeedback({ status, category, page, pageSize: PAGE_SIZE }, controller.signal)
      .then(result => {
        if (cancelled) return
        const target = clampFeedbackPage(page, result.total, result.pageSize || PAGE_SIZE)
        if (target !== page) {
          setPage(target)
          return
        }
        setItems(result.items)
        setTotal(result.total)
      })
      .catch((reason: unknown) => {
        if (cancelled || controller.signal.aborted) return
        setError(feedbackErrorMessage(reason, '反馈列表加载失败，请稍后重试'))
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [status, category, page, reloadKey])

  const reload = useCallback(() => setReloadKey(key => key + 1), [])

  const openDetail = useCallback((item: AdminFeedbackView, trigger: HTMLButtonElement) => {
    detailTriggerRef.current = trigger
    detailIdRef.current = item.id
    setDetail(item)
  }, [])

  const toggleStatus = async (item: AdminFeedbackView) => {
    if (statusBusy) return
    const next: FeedbackStatus = item.status === 'resolved' ? 'pending' : 'resolved'
    setStatusBusy(true)
    try {
      const result = await setFeedbackStatus(item.id, next)
      setDetail(result.feedback)
      toast.success(next === 'resolved' ? '已标记为已处理' : '已标记为待处理')
      reload()
      // 侧栏的待处理计数与列表同源，改完状态就广播一次。
      window.dispatchEvent(new Event(FEEDBACK_CHANGED_EVENT))
    } catch (reason: unknown) {
      toast.error(feedbackErrorMessage(reason, '处理状态修改失败，请稍后重试'))
    } finally {
      setStatusBusy(false)
    }
  }

  const rows = items ?? EMPTY_ITEMS
  const pagination = useMemo(() => ({ pageIndex: page - 1, pageSize: PAGE_SIZE }), [page])
  const columns = useMemo<ColumnDef<DataGridFeatures, AdminFeedbackView>[]>(() => [
    {
      id: 'author',
      header: ({ column }) => <DataGridColumnHeader column={column} title="提交人" />,
      size: 160,
      cell: ({ row }) => <AuthorCell item={row.original} />,
    },
    {
      id: 'category',
      header: ({ column }) => <DataGridColumnHeader column={column} title="类型" />,
      size: 90,
      cell: ({ row }) => <Badge variant="outline">{CATEGORY_LABELS[row.original.category]}</Badge>,
    },
    {
      id: 'description',
      header: ({ column }) => <DataGridColumnHeader column={column} title="描述摘要" />,
      size: 320,
      cell: ({ row }) => <p className="truncate text-sm" title={row.original.description}>{row.original.description}</p>,
    },
    {
      id: 'images',
      header: ({ column }) => <DataGridColumnHeader column={column} title="截图数" />,
      size: 90,
      cell: ({ row }) => <span className="text-sm tabular-nums">{row.original.images.length}</span>,
    },
    {
      id: 'status',
      header: ({ column }) => <DataGridColumnHeader column={column} title="状态" />,
      size: 100,
      cell: ({ row }) => <Badge variant={statusBadgeVariant(row.original.status)}>{STATUS_LABELS[row.original.status]}</Badge>,
    },
    {
      id: 'createdAt',
      accessorKey: 'createdAt',
      header: ({ column }) => <DataGridColumnHeader column={column} title="提交时间" />,
      size: 140,
      cell: ({ row }) => <SubmittedAt iso={row.original.createdAt} />,
    },
    {
      id: 'actions',
      header: ({ column }) => <DataGridColumnHeader column={column} title="操作" />,
      size: 90,
      meta: { headerClassName: 'text-right', cellClassName: 'text-right' },
      cell: ({ row }) => <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={`查看 ${feedbackAuthorName(row.original.user)} 的反馈`}
        data-feedback-view={row.original.id}
        onClick={event => openDetail(row.original, event.currentTarget)}
      >查看</Button>,
    },
  ], [openDetail])
  const table = useTable({
    features: dataGridFeatures,
    data: rows,
    columns,
    getRowId: item => item.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: total,
    state: { pagination },
    onPaginationChange: updater => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      if (next.pageIndex !== pagination.pageIndex) setPage(next.pageIndex + 1)
    },
  })

  const pages = feedbackPageCount(total, PAGE_SIZE)
  const hasFilters = status !== '' || category !== ''
  const clearFilters = () => {
    setStatus('')
    setCategory('')
    setPage(1)
  }

  return <>
    <div className="flex min-w-0 flex-col gap-4">
      <PageHead
        title="用户反馈"
        desc="查看平台同事提交的问题与建议，并标记处理状态"
        right={<Button type="button" variant="outline" onClick={reload} disabled={loading}>
          {loading ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}{loading ? '刷新中' : '刷新'}
        </Button>}
      />

      <Frame spacing="sm" className="min-w-0">
        <FrameHeader className="gap-3">
          <div className="flex min-w-0 flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
            <div className="flex min-w-0 flex-col gap-0.5">
              <FrameTitle role="heading" aria-level={2}>反馈列表</FrameTitle>
              <FrameDescription>按处理状态与类型筛选，最新的在前</FrameDescription>
            </div>
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center xl:justify-end">
              <div className="w-full sm:w-36">
                <Label htmlFor="feedback-status" className="sr-only">处理状态</Label>
                <Select value={selectValueOf(status)} onValueChange={value => { setStatus(filterValueOf<FeedbackStatus>(value)); setPage(1) }}>
                  <SelectTrigger id="feedback-status" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper" className="w-(--radix-select-trigger-width)"><SelectGroup>
                    {STATUS_OPTIONS.map(option => <SelectItem key={option.value || ALL_FILTER} value={selectValueOf(option.value)}>{option.label}</SelectItem>)}
                  </SelectGroup></SelectContent>
                </Select>
              </div>
              <div className="w-full sm:w-36">
                <Label htmlFor="feedback-category-filter" className="sr-only">反馈类型</Label>
                <Select value={selectValueOf(category)} onValueChange={value => { setCategory(filterValueOf<FeedbackCategory>(value)); setPage(1) }}>
                  <SelectTrigger id="feedback-category-filter" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper" className="w-(--radix-select-trigger-width)"><SelectGroup>
                    {CATEGORY_OPTIONS.map(option => <SelectItem key={option.value || ALL_FILTER} value={selectValueOf(option.value)}>{option.label}</SelectItem>)}
                  </SelectGroup></SelectContent>
                </Select>
              </div>
              <Button type="button" variant="ghost" className="self-start sm:self-center" disabled={!hasFilters} onClick={clearFilters}>清除筛选</Button>
              {items ? <span className="text-xs text-muted-foreground">共 {total} 条</span> : null}
            </div>
          </div>
        </FrameHeader>

        {/* 错误态只看 error，不看 items：上次成功结果恰好是空列表时同样要给出提示与重试。 */}
        {error ? <div className="p-4"><Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>{rows.length > 0 ? '刷新失败，当前显示上次成功结果' : '用户反馈加载失败'}</AlertTitle>
          <AlertDescription className="break-words">{error}</AlertDescription>
          <AlertAction><Button type="button" size="sm" variant="outline" onClick={reload}>重试</Button></AlertAction>
        </Alert></div> : null}

        {!items && loading ? <FramePanel className="p-0" aria-busy={loading}>
          <div role="status" className="flex flex-col gap-2 p-4" aria-label="正在加载用户反馈">
            {Array.from({ length: 5 }, (_, index) => <Skeleton key={index} className="h-12 w-full" />)}
          </div>
        </FramePanel> : null}

        {!error && items && rows.length === 0 ? <FramePanel className="p-0" aria-busy={loading}>
          <EmptyState
            title={hasFilters ? '没有符合当前条件的反馈' : '还没有收到用户反馈'}
            desc={hasFilters ? '可调整筛选条件，或清除筛选后查看全部反馈。' : undefined}
            action={hasFilters
              ? <Button type="button" variant="outline" onClick={clearFilters}>清除筛选</Button>
              : <Button type="button" variant="outline" onClick={reload}><RefreshCw data-icon="inline-start" />刷新</Button>}
          />
        </FramePanel> : null}

        {items && rows.length > 0 ? <>
          <FramePanel className="p-0" aria-busy={loading}>
            <DataGrid table={table} recordCount={total} isLoading={loading} i18n={GRID_I18N} tableClassNames={{ base: 'min-w-[880px]' }}>
              <DataGridScrollArea orientation="horizontal" role="region" aria-label="用户反馈列表"><DataGridTable /></DataGridScrollArea>
            </DataGrid>
          </FramePanel>
          <FrameFooter>
            <nav aria-label="用户反馈分页" className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">第 {page} / {pages} 页</span>
              <div className="min-w-0 grow">
                <DataGrid table={table} recordCount={total} isLoading={loading} i18n={GRID_I18N}>
                  <DataGridPagination sizes={[PAGE_SIZE]} info="共 {count} 条" />
                </DataGrid>
              </div>
            </nav>
          </FrameFooter>
        </> : null}
      </Frame>
    </div>

    <FeedbackDetailDialog
      item={detail}
      busy={statusBusy}
      getTrigger={() => (detailIdRef.current
        ? document.querySelector<HTMLButtonElement>(`[data-feedback-view="${detailIdRef.current}"]`)
        : null) ?? detailTriggerRef.current}
      onClose={() => setDetail(null)}
      onToggleStatus={item => void toggleStatus(item)}
    />
  </>
}
