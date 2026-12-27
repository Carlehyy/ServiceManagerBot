import { useEffect, useState, type MutableRefObject } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { ArrowUpRight, Bookmark, ChevronRight, Download, FolderOpen, Pin, Search, Star, X } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { bestPracticesHash, LIST_HASH, postHash } from './bestPracticesRoute'
import { line, meta, hover } from './PracticeElements'
import { formatBytes, postErrorMessage } from './postFormat'
import { useListScroll, type ScrollMemory } from './useListScroll'
import { SavedTabs, MaterialBookmark, materialSavesPath } from './PracticeSaves'
import { attachmentUrl, type SavedCounts, type Material, type MaterialFilter, type MaterialSort } from './postsApi'

function DownloadFile({ item, compact = false }: { item: Material; compact?: boolean }) {
  const { file, postId } = item
  return (
    <Button asChild variant={compact ? 'ghost' : 'outline'} size={compact ? 'icon-sm' : 'sm'}>
      <a href={attachmentUrl(file.id, postId)} download={file.name} aria-label={'下载 ' + file.name}>
        <Download data-icon={compact ? undefined : 'inline-start'} />
        {!compact && '下载'}
      </a>
    </Button>
  )
}

function Labels({ item, compact = false }: { item: Material; compact?: boolean }) {
  if (compact)
    return item.pinned ? (
      <Pin aria-label="置顶" className="size-3.5 shrink-0 text-primary" />
    ) : item.featured ? (
      <Star aria-label="精选" className="size-3.5 shrink-0 text-primary" />
    ) : null
  return (
    <>
      {item.pinned && (
        <Badge variant="primary-light">
          <Pin />
          置顶
        </Badge>
      )}
      {item.featured && (
        <Badge variant="outline">
          <Star />
          精选
        </Badge>
      )}
    </>
  )
}

export function MaterialSummary({ files, reload }: { files?: Material[]; reload?: () => void }) {
  return (
    <Frame dense>
      <FrameHeader className="flex-row items-center justify-between gap-2">
        <FrameTitle className={line}>
          <FolderOpen className="size-4" />
          实用资料
        </FrameTitle>
        <Button variant="ghost" size="sm" asChild>
          <a href={bestPracticesHash({ view: 'materials' })}>
            查看全部
            <ChevronRight data-icon="inline-end" />
          </a>
        </Button>
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-4">
        {!files ? (
          <Skeleton className="h-12 w-full" />
        ) : files.length === 0 ? (
          <p className={meta}>案例发布后，配套附件会展示在这里。</p>
        ) : (
          files.map((item) => (
            <div key={item.postId + item.file.id} className={cn(line, 'min-w-0')}>
              <FileType type={getFileType(item.file.name)} size="sm" />
              <a
                href={postHash(item.postId)}
                className={cn(hover, 'flex min-w-0 flex-1 flex-col gap-0.5')}
                title={item.file.name + ' · ' + item.title}
              >
                <span className="flex min-w-0 items-center gap-1 font-medium">
                  <Labels item={item} compact />
                  <span className="truncate">{item.file.name}</span>
                </span>
                <span className={cn(meta, 'truncate')}>{item.title}</span>
                <span className={cn(meta, 'tabular-nums')}>
                  {formatBytes(item.file.size)} · {item.downloads} 次下载
                </span>
              </a>
              <div className="flex items-center">
                <MaterialBookmark postId={item.postId} file={item.file} saved={item.saved} reload={reload} compact />
                <DownloadFile item={item} compact />
              </div>
            </div>
          ))
        )}
      </FramePanel>
    </Frame>
  )
}

export type MaterialQuery = { keyword: string; filter: MaterialFilter; sort: MaterialSort; page: number; pageSize: number }
const initial: MaterialQuery = { keyword: '', filter: 'all', sort: 'recommended', page: 1, pageSize: 10 }
const columns: ColumnDef<DataGridFeatures, Material>[] = [{ accessorKey: 'postId' }]
const keyOf = (item: Material) => item.postId + item.file.id
const filters = [
  ['all', '全部'],
  ['featured', '精选'],
  ['pinned', '置顶'],
] as const
const adminPath = '/api/admin/community/materials'
type Result = { items: Material[]; total: number; savedCounts?: SavedCounts }
type Control = 'pinned' | 'featured'

const gridColumns = (admin: boolean) =>
  admin
    ? '@min-[52rem]/materials:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_10rem_12rem]'
    : '@min-[52rem]/materials:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_10rem_11rem]'

function MaterialRow({
  item,
  admin,
  pending,
  reload,
  toggle,
}: {
  item: Material
  admin: boolean
  pending: boolean
  reload: () => void
  toggle: (item: Material, key: Control) => void
}) {
  const { file, title, postId, author } = item
  if (item.unavailable)
    return (
      <article aria-label={file.name} className="flex min-w-0 items-center gap-3">
        <FileType type={getFileType(file.name)} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <h3 title={file.name} className="truncate font-medium">
            {file.name}
          </h3>
          <Badge variant="outline">暂不可用</Badge>
        </div>
        <MaterialBookmark postId={postId} file={file} saved disabled={pending} reload={reload} />
      </article>
    )
  return (
    <article
      aria-label={file.name}
      className={cn('grid min-w-0 items-center gap-x-4 gap-y-2 grid-cols-[minmax(0,1fr)_auto]', gridColumns(admin))}
    >
      <div className="col-span-full flex min-w-0 items-center gap-3 @min-[52rem]/materials:col-span-1">
        <FileType type={getFileType(file.name)} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h3 title={file.name} className="truncate font-medium">
              {file.name}
            </h3>
            <Labels item={item} />
          </div>
          <span className={cn(meta, 'truncate tabular-nums')}>
            {file.name.split('.').pop()?.toUpperCase()} · {formatBytes(file.size)}
          </span>
        </div>
      </div>
      <div className="col-span-full flex min-w-0 flex-col gap-1 @min-[52rem]/materials:col-span-1">
        {admin ? (
          <span className="truncate" title={title}>
            {title}
          </span>
        ) : (
          <a href={postHash(postId)} title={title} className={cn(hover, 'flex min-w-0 items-center gap-1')}>
            <span className="truncate">{title}</span>
            <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" />
          </a>
        )}
        <span className={cn(meta, 'truncate')}>{author}</span>
      </div>
      <div
        className={cn(
          'flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 tabular-nums @min-[52rem]/materials:grid @min-[52rem]/materials:grid-cols-2',
          meta,
        )}
      >
        <span className="flex items-center gap-1" aria-label={'下载 ' + item.downloads + ' 次'} title="文件下载">
          <Download className="size-3.5" />
          {item.downloads}
        </span>
        <span className="flex items-center gap-1" aria-label={'资料收藏 ' + item.saves + ' 次'} title="资料收藏">
          <Bookmark className="size-3.5" />
          {item.saves}
        </span>
      </div>
      <div
        className={
          admin
            ? 'grid grid-cols-[repeat(2,5.5rem)] items-center justify-end gap-2'
            : 'grid grid-cols-[5rem_4.5rem] items-center justify-end gap-2'
        }
      >
        {admin ? (
          (['featured', 'pinned'] as const).map((key) => {
            const label = key === 'featured' ? '精选' : '置顶'
            const Icon = key === 'featured' ? Star : Pin
            return (
              <Button
                key={key}
                size="sm"
                variant={item[key] ? 'secondary' : 'outline'}
                disabled={pending}
                aria-pressed={item[key]}
                onClick={() => toggle(item, key)}
              >
                <Icon data-icon="inline-start" />
                {item[key] ? '取消' + label : label}
              </Button>
            )
          })
        ) : (
          <>
            <MaterialBookmark postId={postId} file={file} saved={item.saved} disabled={pending} reload={reload} />
            <DownloadFile item={item} />
          </>
        )}
      </div>
    </article>
  )
}

export function MaterialsPage({
  admin = false,
  memory,
  scroll,
  saved = false,
}: {
  scroll?: ScrollMemory
  saved?: boolean
  admin?: boolean
  memory?: MutableRefObject<MaterialQuery | null>
}) {
  const [query, setQuery] = useState(() => memory?.current ?? initial)
  const [input, setInput] = useState(query.keyword)
  const [result, setResult] = useState<Result>()
  useListScroll(scroll, saved ? 'savedFiles' : 'materials', !!result)
  const [busy, setBusy] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const { sort, filter, keyword, page, pageSize } = query
  const reload = () => setRefresh((i) => i + 1)
  const change = (patch: Partial<MaterialQuery>) => setQuery((old) => ({ ...old, page: 1, ...patch }))
  useEffect(() => {
    if (input.trim() === keyword) return
    const timer = setTimeout(() => setQuery((old) => ({ ...old, keyword: input.trim(), page: 1 })), 300)
    return () => clearTimeout(timer)
  }, [keyword, input])
  useEffect(() => {
    if (memory) memory.current = query
    const controller = new AbortController()
    const { keyword, sort, filter, page, pageSize } = query
    const params = new URLSearchParams({
      keyword,
      ...(saved ? {} : { sort, filter }),
      page: String(page),
      pageSize: String(pageSize),
    })
    setBusy(true)
    setError('')
    api<Result>('GET', (admin ? adminPath : saved ? materialSavesPath : '/api/community/materials') + '?' + params, undefined, {
      signal: controller.signal,
    })
      .then((next) => {
        if (controller.signal.aborted) return
        const last = Math.max(1, Math.ceil(next.total / pageSize))
        if (page > last) {
          setQuery((old) => ({ ...old, page: last }))
          return
        }
        setResult(next)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(postErrorMessage(e, '读取资料失败'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [admin, saved, query, memory, refresh])

  async function toggle(item: Material, key: Control) {
    if (busy || saving || !admin) return
    setSaving(true)
    try {
      await api('PUT', adminPath, {
        postId: item.postId,
        mediaId: item.file.id,
        revision: item.revision,
        pinned: item.pinned,
        featured: item.featured,
        [key]: !item[key],
      })
      toast.success((item[key] ? '已取消' : '已') + (key === 'pinned' ? '置顶' : '精选'))
    } catch (e) {
      toast.error(postErrorMessage(e, '更改未保存，请重试'))
    } finally {
      setSaving(false)
      reload()
    }
  }

  const pagination = { pageIndex: page - 1, pageSize }
  const table = useTable({
    features: dataGridFeatures,
    columns,
    data: result?.items ?? [],
    getRowId: keyOf,
    manualPagination: true,
    autoResetPageIndex: false,
    enableSorting: false,
    rowCount: result?.total ?? 0,
    state: { pagination },
    onPaginationChange: (updater) => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      change({ page: next.pageSize === pageSize ? next.pageIndex + 1 : 1, pageSize: next.pageSize })
      document.getElementById('admin-main')?.scrollTo({ top: 0 })
    },
  })
  const filtered = !!keyword || filter !== 'all'
  return (
    <Frame dense className="mx-auto w-full min-w-0 max-w-[74rem] @container/materials">
      <FrameHeader>
        <div
          className={cn(
            'grid min-w-0 items-center gap-2',
            saved
              ? 'grid-cols-1 @min-[38rem]/materials:grid-cols-[auto_1fr]'
              : 'grid-cols-[1fr_auto] @min-[38rem]/materials:grid-cols-[auto_auto_1fr]',
          )}
        >
          {saved ? (
            <SavedTabs files counts={result?.savedCounts} />
          ) : (
            <>
              <div className={line}>
                <FrameTitle className={line}>
                  <FolderOpen className="size-4" />
                  实用资料
                </FrameTitle>
                <span className={cn(meta, 'hidden min-w-10 tabular-nums @min-[22rem]/materials:block')}>{result && result.total + ' 份'}</span>
              </div>
              <Tabs value={filter} onValueChange={(v) => change({ filter: v as MaterialFilter })}>
                <TabsList variant="line" aria-label="资料范围">
                  {filters.map(([id, text]) => (
                    <TabsTrigger key={id} value={id}>
                      {text}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </>
          )}
          <div className="col-span-full flex w-full min-w-0 items-center justify-self-end gap-2 @min-[38rem]/materials:col-span-1 @min-[38rem]/materials:max-w-[26rem]">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupInput
                aria-label="搜索资料"
                placeholder="搜索资料或案例"
                value={input}
                maxLength={50}
                onChange={(e) => setInput(e.target.value)}
              />
              <InputGroupAddon>
                <Search />
              </InputGroupAddon>
              {input && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton size="icon-xs" aria-label="清除搜索" onClick={() => setInput('')}>
                    <X />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
            {!saved && (
              <Select value={sort} onValueChange={(v) => change({ sort: v as MaterialSort })}>
                <SelectTrigger aria-label="资料排序" className="justify-self-end">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="recommended">综合推荐</SelectItem>
                  <SelectItem value="downloads">下载最多</SelectItem>
                  <SelectItem value="latest">最新发布</SelectItem>
                </SelectContent>
              </Select>
            )}
          </div>
        </div>
      </FrameHeader>
      <FramePanel>
        <section aria-label="资料列表" aria-busy={busy}>
          <span className="sr-only" role="status">
            {busy ? '正在加载资料' : result && !error ? '共 ' + result.total + ' 份资料' : ''}
          </span>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
              <AlertAction>
                <Button variant="outline" size="sm" onClick={reload}>
                  重试
                </Button>
              </AlertAction>
            </Alert>
          ) : !result ? (
            <div className="flex flex-col gap-4">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-14 w-full" />
              ))}
            </div>
          ) : result.items.length === 0 ? (
            <EmptyState
              icon={<FolderOpen />}
              title={filtered ? '没有符合条件的资料' : saved ? '还没有收藏资料' : '暂无实用资料'}
              desc={
                filtered ? '试试其他关键词或筛选条件' : saved ? '在资料列表或案例附件旁点击收藏' : '已发布案例的附件会显示在这里'
              }
              action={
                filtered ? (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setInput('')
                      setQuery(initial)
                    }}
                  >
                    清除筛选
                  </Button>
                ) : !admin ? (
                  <Button asChild variant="outline">
                    <a href={saved ? bestPracticesHash({ view: 'materials' }) : LIST_HASH}>
                      {saved ? '浏览实用资料' : '全部实践'}
                    </a>
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className={cn(meta, 'hidden gap-4 border-b pb-3 @min-[52rem]/materials:grid', gridColumns(admin))}>
                <span>资料名称</span>
                <span>来源案例</span>
                <div className="grid grid-cols-2 gap-4">
                  <span>下载量</span>
                  <span>资料收藏</span>
                </div>
                <span className="text-right">{admin ? '推荐管理' : '操作'}</span>
              </div>
              <div
                className={cn(
                  'flex min-w-0 flex-col divide-y [&>article]:py-4 [&>article:last-child]:pb-0',
                  busy && 'opacity-60',
                )}
              >
                {result.items.map((item) => (
                  <MaterialRow
                    reload={reload}
                    key={keyOf(item)}
                    item={item}
                    admin={admin}
                    pending={busy || saving}
                    toggle={toggle}
                  />
                ))}
              </div>
            </>
          )}
        </section>
      </FramePanel>
      {result && result.total > 10 && !error && (
        <FrameFooter>
          <DataGrid
            table={table}
            recordCount={result.total}
            i18n={{
              labels: {
                rowsPerPage: '每页条数',
                previousPage: '上一页',
                nextPage: '下一页',
                goToPage: (n: number) => '转到第 ' + n + ' 页',
                paginationEllipsis: '…',
              },
            }}
          >
            <DataGridPagination sizes={[10, 20, 50]} info="第 {from}–{to} 份" />
          </DataGrid>
        </FrameFooter>
      )}
    </Frame>
  )
}

export default function PracticeMaterialsPage() {
  return <MaterialsPage admin />
}
