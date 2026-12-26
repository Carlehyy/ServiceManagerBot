import { Label } from '@/components/ui/label'
import { Fragment, useEffect, useState, useRef, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronsRight,
  Download,
  Ellipsis,
  FileCode2,
  FilePlus2,
  FileType2,
  FileText,
  Files,
  Folder,
  FolderInput,
  FolderUp,
  Globe,
  ImageIcon,
  LayoutGrid,
  List,
  PenLine,
  Plus,
  Search,
  RefreshCw,
  SlidersHorizontal,
  Tags,
  Trash2,
} from 'lucide-react'
import { knowledgeRequest, KNOWLEDGE_PATH } from './memberApi'
import { isAccessLostError } from './memberFlow'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { AlertDialogContent } from '@/components/dialog-content'
import {
  AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { EmptyState } from '@/components/layout'
import { IconTile } from '@/components/reui/icon-tile'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card'
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbSeparator } from '@/components/ui/breadcrumb'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { NameSearch, SortMenu } from './KnowledgeControls'
import { FileTags, RenameFolder } from './FileTags'
import { Directory } from './Directory'
import { DocumentList } from './DocumentList'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/reui/badge'
import { Frame } from '@/components/reui/frame'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import type { KnowledgeDocument as Doc, KnowledgeLibrary } from './memberApi'
import { documentStatusView, documentRemoveEntry, formatBytes, KNOWLEDGE_DOCUMENT_LIMIT } from './memberFlow'
import { browseFolder, formatName, sourceName } from './detailFlow'
import { pickKnowledgeFiles } from './memberFiles'
import { ImportDialog, type ImportSource } from './ImportDialog'
import { BatchActions, type Batch } from './BatchActions'
import { toast } from 'sonner'

type Props = {
  library: KnowledgeLibrary
  docs?: Doc[]
  busy: boolean
  problem: string
  stalled: boolean
  reload: () => void
  lost: () => void
  open: (id: string, part?: number) => void
  remove: (d: Doc) => void
  download: (d: Doc) => void
  edit: (folder: string) => void
  search: ReactNode
}
function MenuSelect({
  label,
  options,
  value,
  set,
}: {
  label: string
  options: string[][]
  value: string
  set: (v: string) => void
}) {
  return (
    <Select value={value || 'all'} onValueChange={(v) => set(v === 'all' ? '' : v)}>
      <SelectTrigger aria-label={label} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([id, name]) => (
          <SelectItem key={id} value={id!}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
export function Documents({
  library,
  docs,
  busy,
  problem,
  stalled,
  open,
  remove,
  download,
  edit,
  search,
  reload,
  lost,
}: Props) {
  const [target, choose] = useState('')
  const [dir, toggleDir] = useState(() => typeof window === 'undefined' || window.innerWidth >= 768)
  const [retrying, retryingId] = useState('')
  const [imageDoc, analyze] = useState<Doc>()
  async function reparse(doc: Doc, images = false) {
    if (retrying) return
    retryingId(doc.id)
    try {
      await knowledgeRequest(
        KNOWLEDGE_PATH + '/libraries/' + library.id + '/documents/' + doc.id + '/reparse',
        'POST',
        images ? { images: true } : {},
      )
      if (!mounted.current) return
      analyze(undefined)
      toast.success(images ? '已提交图片解析，完成后可在画廊查看' : '已重新提交解析')
      reload()
    } catch (e) {
      if (!mounted.current) return
      if (isAccessLostError(e)) lost()
      else toast.error('无法重新解析，请刷新后重试')
    } finally {
      retryingId('')
    }
  }
  const [tagEditor, tagFiles] = useState<{ docs: Doc[]; anchor?: HTMLButtonElement }>()
  const [tags, filterTags] = useState<string[]>([])
  const [renaming, rename] = useState<{ from: string; count: number }>()
  const path = KNOWLEDGE_PATH + '/libraries/' + library.id
  const [grid, view] = useState(false)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const [format, setFormat] = useState('')
  const [status, setStatus] = useState('')
  const [sort, setSort] = useState('new')
  const [checked, check] = useState<string[]>([])
  const [batch, manage] = useState<Batch>()
  const [adding, add] = useState<ImportSource>()
  const [finding, find] = useState(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const all = docs ?? []
  const available = new Map(all.flatMap(d => d.tags ?? []).map(t => [t.id, t.name]))
  const { tree, folder, filtering, children, visible } = browseFolder(all, target, query, source, format, status, sort, tags)
  const hasFolders = tree.size > 1
  function navigate(path: string) {
    choose(path)
    check([])
  }
  const eligible = visible.filter((d) => d.status !== 'deleting')
  const chosen = eligible.filter((d) => checked.includes(d.id))
  const active = +!!source + +!!format + +!!status + tags.length
  const writable = library.canManage
  const full = all.length >= KNOWLEDGE_DOCUMENT_LIMIT
  const filters = (values: string[], label: string) => [
    ['all', label],
    ...Array.from(new Set(values)).map((v) => [v, v]),
  ]
  const reset = () => {
    filterTags([])
    setSource('')
    setFormat('')
    setStatus('')
    setQuery('')
    check([])
  }
  async function pick(directory: boolean) {
    try {
      const files = await pickKnowledgeFiles(directory)
      if (mounted.current && files.length) add({ files, directory })
    } catch {
      toast.error('无法打开选择器，请使用支持目录选择的浏览器')
    }
  }
  const selectAll = (
    <Checkbox
      aria-label="全选当前文档"
      disabled={!eligible.length}
      checked={chosen.length === 0 ? false : chosen.length === eligible.length ? true : 'indeterminate'}
      onCheckedChange={(value) => check(value ? eligible.map(d => d.id) : [])}
    />
  )
  function select(d: Doc) {
    return (
      <Checkbox
        aria-label={'选择 ' + d.name}
        disabled={d.status === 'deleting'}
        checked={checked.includes(d.id)}
        onCheckedChange={(v) => check(v ? [...checked, d.id] : checked.filter((id) => id !== d.id))}
      />
    )
  }
  function fileTags(d: Doc) {
    const labels = d.tags ?? []
    const content = labels.length ? <>
      <Badge variant="primary-light" className="min-w-0"><span className="truncate">{labels[0]!.name}</span></Badge>
      {labels.length > 1 && <span className="text-xs text-muted-foreground">+{labels.length - 1}</span>}
    </> : null
    const title = labels.map(t => t.name).join('、')
    if (!writable || d.status === 'deleting') return !content ? '—' : <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={'查看标签 ' + d.name} title={title} className="min-w-0 max-w-full">{content}</Button>
      </PopoverTrigger>
      <PopoverContent className="flex flex-wrap gap-2">
        {labels.map(t => <Badge key={t.id} variant="primary-light"><span className="truncate">{t.name}</span></Badge>)}
      </PopoverContent>
    </Popover>
    return <Button type="button" disabled={busy} size="sm" variant="ghost" aria-label={'文件标签 ' + d.name}
      title={title || '添加标签'} className="min-w-0 max-w-full" aria-haspopup="dialog" onClick={event => tagFiles({ docs: [d], anchor: window.innerWidth >= 768 ? event.currentTarget : undefined })}>
      {content ?? <><Plus /><span className="text-muted-foreground">添加标签</span></>}
    </Button>
  }
  function name(d: Doc) {
    const format = formatName(d)
    const Icon = d.manual ? PenLine : d.web ? Globe : format === 'MD' ? FileCode2 : format === 'PDF' ? FileType2 : FileText
    const swatch = d.manual ? 'violet' : d.web ? 'teal' : format === 'PDF' ? 'red' : format === 'DOCX' ? 'blue' : 'slate'
    return (
      <div className="flex min-w-0 items-center gap-2">
        <IconTile variant="soft" size="sm" data-swatch={swatch} aria-hidden>
          <Icon />
        </IconTile>
        <div className="flex min-w-0 flex-col gap-1">
          <Button type="button"
            variant="ghost"
            size="sm"
            className="max-w-full self-start justify-start"
            disabled={d.status === 'deleting'}
            title={d.name}
            onClick={() => open(d.id)}
          >
            <span className="truncate">{d.name}</span>
          </Button>
          <span className="truncate ps-2.5 text-xs text-muted-foreground" title={d.folder}>
            {[sourceName(d), format, d.web || d.manual ? '' : formatBytes(d.size), time(d), filtering && d.folder].filter(Boolean).join(' · ')}
          </span>
        </div>
      </div>
    )
  }
  function badge(d: Doc) {
    const state = documentStatusView(d.status)
    return (
      <Badge variant={state.variant}>
        {d.searchable && d.status === 'finalizing' ? '可检索 · 收尾中' : state.label}
      </Badge>
    )
  }
  function actions(d: Doc) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button"
            variant="ghost"
            size="icon-sm"
            disabled={busy || d.status === 'deleting'}
            aria-label={'操作 ' + d.name}
            data-knowledge-entry={documentRemoveEntry(d.id)}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => open(d.id)}>
            <FileText />
            查看文档
          </DropdownMenuItem>
          {!d.web && (
            <DropdownMenuItem onSelect={() => download(d)}>
              <Download />
              下载原文
            </DropdownMenuItem>
          )}
          {writable && (
            <>
              {d.canAnalyzeImages && (
                <DropdownMenuItem disabled={!!retrying} onSelect={() => analyze(d)}>
                  <ImageIcon />
                  图片描述与 OCR
                </DropdownMenuItem>
              )}
              {(d.status === 'failed' || d.status === 'cancelled') && (
                <DropdownMenuItem disabled={!!retrying} onSelect={() => void reparse(d)}>
                  <RefreshCw />
                  重新解析
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => manage({ action: '移动', docs: [d] })}>
                <FolderInput />
                移动到文件夹
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => remove(d)}>
                <Trash2 />
                删除
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }
  const time = (d: Doc) =>
    d.updated
      ? new Date(d.updated).toLocaleString('zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '—'
  return (
    <div className={hasFolders && dir ? 'grid min-w-0 gap-4 md:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[15rem_minmax(0,1fr)]' : 'min-w-0'}>
      {hasFolders && dir && <Directory tree={tree} folder={folder} choose={navigate}
        rename={writable && !busy ? from => rename({ from, count: tree.get(from)!.count }) : undefined} close={() => toggleDir(false)} />}
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 border-b pb-3">
          <div className="me-auto flex min-w-0 max-w-full items-center gap-1">
            {hasFolders && !dir && <Button type="button" variant="ghost" size="icon" aria-label="展开目录"
              title="展开目录" onClick={() => toggleDir(true)}><ChevronsRight aria-hidden /></Button>}
            <Breadcrumb aria-label="文件夹路径" className="min-w-0">
              <BreadcrumbList>
                {['全部文档', ...folder.split('/').filter(Boolean)].map((name, i, parts) => {
                  const path = parts.slice(1, i + 1).join('/')
                  return <Fragment key={path}>
                    {i > 0 && <BreadcrumbSeparator />}
                    <BreadcrumbItem className="min-w-0 max-w-full">
                      {i === parts.length - 1
                        ? <h2 id="knowledge-documents-title" tabIndex={-1} aria-current="page" title={name}
                            className="min-w-0 truncate font-medium text-foreground">{name}</h2>
                        : <Button type="button" variant="ghost" size="sm" className="max-w-full" onClick={() => navigate(path)}>
                            <span className="truncate">{name}</span>
                          </Button>}
                    </BreadcrumbItem>
                  </Fragment>
                })}
                {docs && <BreadcrumbItem className="text-xs tabular-nums">{visible.length} 个文档{children.length > 0 && ' / ' + children.length + ' 个文件夹'}</BreadcrumbItem>}
              </BreadcrumbList>
            </Breadcrumb>
          </div>
          <div className="flex w-full min-w-0 flex-wrap items-center gap-1 sm:w-auto">
            <div className="min-w-0 flex-1 basis-28 sm:w-52 sm:flex-none">
              <NameSearch label="搜索文档名称" value={query} change={value => { setQuery(value); check([]) }} />
            </div>
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" variant={active ? 'secondary' : 'outline'} title="筛选" aria-label={active ? '筛选，已选 ' + active + ' 项' : '筛选'}>
                  <SlidersHorizontal aria-hidden /><span className="hidden sm:inline">筛选</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <strong>筛选文档</strong>
                  <Button type="button" size="sm" variant="ghost" onClick={reset}>
                    清空筛选
                  </Button>
                </div>
                <MenuSelect
                  label="文件类型"
                  options={filters(all.map(formatName), '全部类型')}
                  value={format}
                  set={(v) => {
                    setFormat(v)
                    check([])
                  }}
                />
                <MenuSelect
                  label="解析状态"
                  options={[
                    ['all', '全部状态'],
                    ...Array.from(new Set(all.map((d) => d.status))).map((v) => [v, documentStatusView(v).label]),
                  ]}
                  value={status}
                  set={(v) => {
                    setStatus(v)
                    check([])
                  }}
                />
                <MenuSelect
                  label="来源"
                  options={filters(all.map(sourceName), '全部来源')}
                  value={source}
                  set={(v) => {
                    setSource(v)
                    check([])
                  }}
                />
              </PopoverContent>
            </Popover>
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" variant={tags.length ? 'secondary' : 'ghost'} size="icon" title="文件标签"
                  aria-label="筛选标签"><Tags /></Button>
              </PopoverTrigger>
              <PopoverContent className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <strong>文件标签</strong>
                  <Button size="sm" variant="ghost" onClick={() => { filterTags([]); check([]) }}>全部</Button>
                </div>
                <div className="flex max-h-64 flex-col gap-2 overflow-auto">
                  {[['untagged', '未打标签'] as const, ...available.entries()].map(([id, name]) =>
                    <Label key={id} className="flex min-w-0 cursor-pointer items-center gap-2">
                      <Checkbox checked={tags.includes(id)} onCheckedChange={on => {
                        filterTags(on ? [...tags, id] : tags.filter(t => t !== id))
                        check([])
                      }} />
                      <span className="truncate">{name}</span>
                    </Label>)}
                </div>
                {writable && <Button variant="outline" size="sm" onClick={() => tagFiles({ docs: [] })}>管理标签</Button>}
              </PopoverContent>
            </Popover>
            <SortMenu label="文档排序" value={sort} change={setSort}
              options={{ new: '最近更新', old: '最早更新', name: '名称升序', size: '文件大小' }} />
            <ToggleGroup type="single" aria-label="文档视图" value={grid ? 'grid' : 'list'} spacing={1}
              onValueChange={value => { if (value) view(value === 'grid') }}>
              <ToggleGroupItem value="grid" aria-label="卡片视图" title="卡片视图"><LayoutGrid aria-hidden /></ToggleGroupItem>
              <ToggleGroupItem value="list" aria-label="列表视图" title="列表视图"><List aria-hidden /></ToggleGroupItem>
            </ToggleGroup>
            <div className="flex w-full items-center justify-between gap-2 sm:w-auto">
              <Button type="button" variant={finding ? 'secondary' : 'ghost'} title="全文检索" aria-label="全文检索"
                aria-expanded={finding} onClick={() => find(!finding)}>
                <Search aria-hidden />全文检索
              </Button>
              {writable && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" disabled={busy || !docs || full}>
                      <Plus />
                      添加文档
                      <ChevronDown />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => void pick(false)}>
                      <FilePlus2 />
                      上传文档
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void pick(true)}>
                      <FolderUp />
                      上传文件夹
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => add('web')}>
                      <Globe />
                      导入网页
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => edit(folder)}>
                      <PenLine />
                      在线编辑
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </div>
        </div>
        {finding && <Frame>{search}</Frame>}
        {!!tags.length && <div className="flex flex-wrap items-center gap-2">
          {tags.map(t => <Badge variant="primary-light" key={t} className="max-w-full"><span className="truncate">{t === 'untagged' ? '未打标签' : available.get(t) ?? '已移除'}</span></Badge>)}
          <Button variant="ghost" size="sm" onClick={() => { filterTags([]); check([]) }}>清空标签</Button>
        </div>}
        {full && writable && <p className="text-sm">已达到每库 {KNOWLEDGE_DOCUMENT_LIMIT} 份文档的上限。</p>}
        {(problem || stalled) && (
          <Alert variant={problem ? 'destructive' : 'warning'}>
            <AlertTitle>{problem ? '文档操作失败' : '自动刷新已暂停'}</AlertTitle>
            <AlertDescription>{problem || '后台仍在处理，请稍后重新加载。'}</AlertDescription>
            <AlertAction><Button type="button" size="sm" variant="outline" onClick={reload}>重新加载</Button></AlertAction>
          </Alert>
        )}
        {!docs && !problem && <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">正在加载文档</span>
          {[0, 1, 2].map(i => <Skeleton key={i} className="h-16 w-full" />)}
        </div>}
        {!!children.length && (!dir || !visible.length) && <section aria-label="子文件夹" className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">文件夹 · {children.length}</h3>
          <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-3">
            {children.map(path => <Button type="button" key={path} variant="outline" title={path}
              className="min-w-0 justify-start" onClick={() => navigate(path)}>
              <Folder aria-hidden /><span className="min-w-0 flex-1 truncate text-left">{tree.get(path)!.name}</span>
              <span className="text-xs text-muted-foreground tabular-nums">{tree.get(path)!.count} 份</span>
            </Button>)}
          </div>
        </section>}
        {docs && !visible.length && !children.length && <EmptyState
          icon={<Files aria-hidden />}
          title={filtering ? '没有符合条件的文档' : '还没有文档'}
          desc={filtering ? '换个关键词，或清空筛选条件。' : writable ? '添加文件、文件夹、网页或在线文章，开始整理资料。' : '维护者添加文档后即可阅读。'}
          action={filtering ? <Button type="button" variant="outline" onClick={reset}>清空筛选</Button>
            : writable && <Button type="button" variant="outline" disabled={busy || full} onClick={() => void pick(false)}>上传文档</Button>}
        />}
        {!!visible.length && <>
          {(grid || !!chosen.length) && <div className="flex flex-wrap items-center gap-2">
            {grid && <>{selectAll}<span className="text-xs text-muted-foreground">全选</span></>}
            {!!chosen.length && (
              <>
                <span className="text-xs">已选 {chosen.length}</span>
                {writable && <Button variant="outline" size="sm" disabled={busy} onClick={() => tagFiles({ docs: chosen })}>批量打标</Button>}
                {(['下载', '移动', '删除'] as const).map(
                  (action) =>
                    (action === '下载' || writable) && (
                      <Button type="button"
                        key={action}
                        variant="outline"
                        size="sm"
                        disabled={busy || (action === '下载' && chosen.some((d) => d.web))}
                        onClick={() => manage({ action, docs: chosen })}
                      >
                        {action}
                      </Button>
                    ),
                )}
                <Button type="button" size="sm" variant="ghost" onClick={() => check([])}>
                  取消
                </Button>
              </>
            )}
          </div>}
          {grid ? (
            <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))] gap-4">
              {visible.map(d => (
                <Card size="sm" key={d.id} className="min-w-0 justify-between">
                  <CardHeader className="min-w-0 gap-3">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">{name(d)}</div>
                      {actions(d)}
                    </div>
                    {d.summary && <CardDescription className="line-clamp-3 wrap-anywhere">{d.summary}</CardDescription>}
                  </CardHeader>
                  <CardContent className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">{select(d)}{fileTags(d)}</div>
                    {badge(d)}
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : <DocumentList selectAll={selectAll} rows={visible.map(d => ({
            id: d.id, select: select(d), name: name(d), tags: fileTags(d), status: badge(d), actions: actions(d),
          }))} />}
        </>}
      </div>
      {writable && tagEditor && <FileTags {...tagEditor} path={path} lost={lost} reload={reload}
        close={() => { tagFiles(undefined); check([]) }} />}
      {writable && renaming && <RenameFolder {...renaming} path={path} lost={lost} reload={reload} close={() => rename(undefined)}
        renamed={to => {
          if (folder === renaming.from || folder.startsWith(renaming.from + '/')) navigate(to + folder.slice(renaming.from.length))
        }} />}
      {writable && adding && (
        <ImportDialog
          source={adding}
          folder={folder}
          count={all.length}
          library={library}
          close={() => {
            add(undefined)
            reset()
          }}
          reload={reload}
          lost={lost}
        />
      )}
      {writable && imageDoc && (
        <AlertDialog open onOpenChange={open => { if (!open && !retrying) analyze(undefined) }}>
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle>生成图片描述并识别文字？</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                将使用工作区模型重新解析「{imageDoc.name}」中的图片。解析会重建索引并更新 Wiki，期间该文档可能暂时无法检索。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={!!retrying}>取消</AlertDialogCancel>
              <Button disabled={!!retrying} onClick={() => void reparse(imageDoc, true)}>
                {!!retrying && <Spinner data-icon="inline-start" />}开始解析
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {batch && (
        <BatchActions
          batch={batch}
          libraryId={library.id}
          reload={reload}
          lost={lost}
          close={() => {
            manage(undefined)
            check([])
          }}
        />
      )}
    </div>
  )
}
