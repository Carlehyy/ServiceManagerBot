import { useEffect, useState, useRef, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Download,
  Ellipsis,
  FilePlus2,
  FileText,
  Folder,
  FolderInput,
  FolderUp,
  Globe,
  LayoutGrid,
  List,
  PanelLeft,
  PenLine,
  Plus,
  Search,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { knowledgeRequest, KNOWLEDGE_PATH } from './memberApi'
import { isAccessLostError } from './memberFlow'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { KnowledgeDocument as Doc, KnowledgeLibrary } from './memberApi'
import { documentStatusView, documentRemoveEntry, formatBytes, KNOWLEDGE_DOCUMENT_LIMIT } from './memberFlow'
import { folderTree, formatName, sourceName, visibleDocs } from './detailFlow'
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
      <SelectTrigger aria-label={label} size="sm">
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
function Directory({ docs, folder, choose }: { docs: Doc[]; folder: string; choose: (value: string) => void }) {
  const tree = folderTree(docs)
  const [collapsed, fold] = useState<string[]>([])
  function branch(path: string): ReactNode {
    const node = tree.get(path)!
    const closed = collapsed.includes(path)
    return (
      <li key={path} className="min-w-0">
        <div className="flex items-center">
          {node.children.length > 0 && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={(closed ? '展开' : '折叠') + node.name}
              aria-expanded={!closed}
              onClick={() => fold(closed ? collapsed.filter((x) => x !== path) : [...collapsed, path])}
            >
              {closed ? <ChevronRight /> : <ChevronDown />}
            </Button>
          )}
          <Button
            size="sm"
            className="min-w-0 flex-1 justify-start"
            variant={folder === path ? 'secondary' : 'ghost'}
            aria-pressed={folder === path}
            title={path || node.name}
            onClick={() => choose(path)}
          >
            <Folder />
            <span className="min-w-0 flex-1 truncate text-left">{node.name}</span>
            <span className="tabular-nums text-muted-foreground">{node.count}</span>
          </Button>
        </div>
        {!closed && node.children.length > 0 && <ul className="ps-3">{node.children.map(branch)}</ul>}
      </li>
    )
  }
  return (
    <Frame className="min-w-0">
      <FrameHeader>
        <FrameTitle>目录</FrameTitle>
      </FrameHeader>
      <FramePanel className="max-h-72 overflow-auto md:max-h-[62vh]">
        <ul aria-label="文档目录">{branch('')}</ul>
      </FramePanel>
    </Frame>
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
  async function reparse(doc: Doc) {
    if (retrying) return
    retryingId(doc.id)
    try {
      await knowledgeRequest(
        KNOWLEDGE_PATH + '/libraries/' + library.id + '/documents/' + doc.id + '/reparse',
        'POST',
        {},
      )
      if (!mounted.current) return
      toast.success('已重新提交解析')
      reload()
    } catch (e) {
      if (!mounted.current) return
      if (isAccessLostError(e)) lost()
      else toast.error('无法重新解析，请刷新后重试')
    } finally {
      retryingId('')
    }
  }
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
  const folder = folderTree(all).has(target) ? target : ''
  const visible = visibleDocs(all, folder, query, source, format, status, sort)
  const eligible = visible.filter((d) => d.status !== 'deleting')
  const chosen = eligible.filter((d) => checked.includes(d.id))
  const active = +!!source + +!!format + +!!status
  const writable = library.canManage
  const full = all.length >= KNOWLEDGE_DOCUMENT_LIMIT
  const filters = (values: string[], label: string) => [
    ['all', label],
    ...Array.from(new Set(values)).map((v) => [v, v]),
  ]
  const reset = () => {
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
  function name(d: Doc) {
    const Icon = d.manual ? PenLine : d.web ? Globe : FileText
    return (
      <div className="flex min-w-0 items-center gap-2">
        <Icon className="size-5 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-col gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="max-w-full justify-start"
            disabled={d.status === 'deleting'}
            title={d.name}
            onClick={() => open(d.id)}
          >
            <span className="truncate">{d.name}</span>
          </Button>
          <span className="truncate text-xs text-muted-foreground" title={d.folder}>
            {[sourceName(d), d.web || d.manual ? '' : formatBytes(d.size), d.folder].filter(Boolean).join(' · ')}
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
          <Button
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
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" aria-pressed={dir} onClick={() => toggleDir(!dir)}>
          <PanelLeft />
          目录
        </Button>
        <Input
          className="min-w-0 flex-1 basis-44"
          aria-label="搜索文档名称"
          placeholder="搜索文档名称"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            check([])
          }}
        />
        <Popover>
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline">
              <SlidersHorizontal />
              筛选{active ? ' · ' + active : ''}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <strong>筛选文档</strong>
              <Button size="sm" variant="ghost" onClick={reset}>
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
        <MenuSelect
          label="文档排序"
          value={sort}
          set={setSort}
          options={[
            ['new', '最近更新'],
            ['old', '最早更新'],
            ['name', '名称升序'],
            ['size', '文件大小'],
          ]}
        />
        <Button
          size="icon-sm"
          variant="outline"
          aria-label={grid ? '列表视图' : '卡片视图'}
          onClick={() => view(!grid)}
        >
          {grid ? <List /> : <LayoutGrid />}
        </Button>
        <Button
          size="sm"
          variant={finding ? 'secondary' : 'outline'}
          aria-expanded={finding}
          onClick={() => find(!finding)}
        >
          <Search />
          全文检索
        </Button>
        {writable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" disabled={busy || !docs || full}>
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
      {finding && <Frame>{search}</Frame>}
      {full && writable && <p className="text-sm">已达到每库 {KNOWLEDGE_DOCUMENT_LIMIT} 份文档的上限。</p>}
      {(problem || stalled) && (
        <div role="alert" className="flex items-center gap-2 text-sm">
          {problem || '后台仍在处理，自动刷新已暂停。'}
          <Button size="sm" variant="outline" onClick={reload}>
            重新加载
          </Button>
        </div>
      )}
      {!docs ? (
        !problem && <Skeleton className="h-48" />
      ) : (
        <div className={dir ? 'grid min-w-0 items-start gap-3 md:grid-cols-[14rem_minmax(0,1fr)]' : 'min-w-0'}>
          {dir && (
            <Directory
              docs={all}
              folder={folder}
              choose={(v) => {
                choose(v)
                check([])
              }}
            />
          )}
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Checkbox
                aria-label="全选当前文档"
                disabled={!eligible.length}
                checked={chosen.length === 0 ? false : chosen.length === eligible.length ? true : 'indeterminate'}
                onCheckedChange={(v) => check(v ? eligible.map((d) => d.id) : [])}
              />
              <h3 id="knowledge-documents-title" tabIndex={-1} className="min-w-0 flex-1 truncate text-sm font-medium">
                {folder || '全部文档'} · {visible.length}
              </h3>
              {!!chosen.length && (
                <>
                  <span className="text-xs">已选 {chosen.length}</span>
                  {(['下载', '移动', '删除'] as const).map(
                    (action) =>
                      (action === '下载' || writable) && (
                        <Button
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
                  <Button size="sm" variant="ghost" onClick={() => check([])}>
                    取消
                  </Button>
                </>
              )}
            </div>
            {!visible.length ? (
              <Frame>
                <FramePanel className="flex flex-col items-center gap-3">
                  {all.length
                    ? '没有符合条件的文档'
                    : writable
                      ? '添加文件、文件夹、网页或在线文章，开始整理资料。'
                      : '此知识库还没有文档。'}
                  {!!all.length && (
                    <Button size="sm" variant="outline" onClick={reset}>
                      清空筛选
                    </Button>
                  )}
                </FramePanel>
              </Frame>
            ) : grid ? (
              <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {visible.map((d) => (
                  <Frame key={d.id} className="min-w-0">
                    <FramePanel className="flex min-w-0 flex-col gap-3">
                      <div className="flex items-center justify-between gap-2">
                        {select(d)}
                        {badge(d)}
                        {actions(d)}
                      </div>
                      {name(d)}
                      <span className="text-xs text-muted-foreground">{time(d)}</span>
                    </FramePanel>
                  </Frame>
                ))}
              </div>
            ) : (
              <Frame className="min-w-0">
                <FramePanel>
                  <Table className="w-full table-fixed">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-9">
                          <span className="sr-only">选择</span>
                        </TableHead>
                        <TableHead>文档名称</TableHead>
                        <TableHead className="hidden w-32 lg:table-cell">更新时间</TableHead>
                        <TableHead className="hidden w-32 sm:table-cell">状态</TableHead>
                        <TableHead className="w-12">
                          <span className="sr-only">操作</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visible.map((d) => (
                        <TableRow key={d.id}>
                          <TableCell>{select(d)}</TableCell>
                          <TableCell>
                            {name(d)}
                            <div className="sm:hidden">{badge(d)}</div>
                          </TableCell>
                          <TableCell className="hidden lg:table-cell">{time(d)}</TableCell>
                          <TableCell className="hidden sm:table-cell">{badge(d)}</TableCell>
                          <TableCell>{actions(d)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </FramePanel>
              </Frame>
            )}
          </div>
        </div>
      )}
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
