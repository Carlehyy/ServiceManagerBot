import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChevronDown, Download, Ellipsis, FileText, Folder, FolderPlus, History,
  RefreshCw, Trash2, Upload } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Spinner } from '@/components/spinner'
import { accepted } from './AssistantFiles'
import { folderRequest, folderError, folderUrl, leaf, parent, textFile,
  type FolderAction, type FolderEntry, type FolderLocation, type FolderPreview, type FolderSession } from './folder'

type Props = {
  session: FolderSession; busy: boolean; location: FolderLocation
  navigate: (location: FolderLocation) => void; select: (entry: FolderEntry) => void
  preview: (value: FolderPreview) => void; edit: (action: FolderAction) => void
}

function RowActions({ item, history, busy, edit, readOnly }: {
  item: FolderEntry; history: () => void; busy: boolean; readOnly: boolean; edit: Props['edit']
}) {
  if (readOnly && item.directory) return null
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={'更多操作 ' + item.path}><Ellipsis /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {!item.directory && <>
        <DropdownMenuItem asChild><a href={folderUrl(item) + '&download=1'} download={leaf(item.path)}><Download />下载</a></DropdownMenuItem>
        <DropdownMenuItem onSelect={history}><History />历史版本</DropdownMenuItem>
      </>}
      {!readOnly && <>
        {!item.directory && textFile(item.path) && <DropdownMenuItem disabled={busy} onSelect={() => edit({ op: 'edit', item })}>编辑文本</DropdownMenuItem>}
        <DropdownMenuItem disabled={busy} onSelect={() => edit({ op: 'rename', item })}>重命名</DropdownMenuItem>
        <DropdownMenuItem disabled={busy} onSelect={() => edit({ op: 'move', item })}>移动</DropdownMenuItem>
        <DropdownMenuItem disabled={busy} onSelect={() => edit({ op: 'copy', item })}>复制</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => edit({ op: 'trash', item })}>
          <Trash2 />移入回收站
        </DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function FolderRow({ item, location, select, navigate, preview, busy, session, edit, history }: Props & {
  item: FolderEntry; history: () => void
}) {
  const name = leaf(item.path)
  const located = location.locate === item.path && (!location.version || location.version === item.version)
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => { if (located) row.current?.scrollIntoView({ block: 'nearest' }) }, [located])
  if (location.tab === 'bin') return <div className="flex min-w-0 flex-wrap items-center gap-1">
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="wrap-anywhere">{item.path}</span>
      <span className="text-xs text-muted-foreground">{new Date(item.modified).toLocaleString()}</span>
    </div>
    {!session.readOnly && <Button type="button" variant="outline" size="sm" disabled={busy}
      onClick={() => edit({ op: 'restore', item })}>还原</Button>}
  </div>
  if (!item.directory && !accepted.split(',').some(ext => name.toLowerCase().endsWith(ext)))
    return <p className="text-sm wrap-anywhere">{name} · 暂不支持</p>
  return <div ref={row} className="flex min-w-0 items-center gap-1" aria-current={located || undefined}>
    <Button type="button" variant={located ? 'secondary' : 'ghost'} size="sm"
      className="min-w-0 flex-1 justify-start" title={item.path} aria-label={(item.directory ? '打开目录 ' : '预览 ') + name}
      onClick={() => item.directory ? navigate({ tab: 'folder', path: item.path }) : preview({ entry: item })}>
      {item.directory ? <Folder aria-hidden /> : <FileText aria-hidden />}<span className="truncate">{name}</span>
    </Button>
    {!item.directory && <Button type="button" size="sm" variant="outline" aria-label={'选择 ' + name}
      disabled={busy} onClick={() => select(item)}>选用</Button>}
    <RowActions item={item} edit={edit} history={history} busy={busy} readOnly={session.readOnly} />
  </div>
}

type Entries = { current?: FolderEntry; rows: FolderEntry[]; more?: boolean }

function Directory(props: Props) {
  const { session: { username, readOnly }, busy, location, navigate, select, preview, edit } = props
  const { path, tab, locate } = location
  const bin = tab === 'bin'
  const [history, setHistory] = useState<string>()
  const [view, setView] = useState<Entries>()
  const [load, setLoad] = useState({ offset: 0, seek: !!locate })
  const [pending, setPending] = useState(true)
  const [error, fail] = useState('')
  function refresh() {
    setView(undefined)
    setLoad({ offset: 0, seek: !!locate })
    setPending(true)
  }
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const { offset } = load
    setPending(true)
    fail('')
    void folderRequest({ username, readOnly }, bin ? { op: 'bin', offset }
      : history ? { op: 'versions', path: history, offset } : { op: 'list', path, offset }, signal)
      .then(result => {
        if (signal.aborted) return
        const rows = result.entries
        if (!rows || (result.more && !rows.length)) throw Error()
        setView(old => ({
          current: result.entry, rows: offset && old ? [...old.rows, ...rows] : rows, more: result.more,
        }))
        if (load.seek && locate && !history && result.more && !rows.some(item => item.path === locate))
          setLoad({ offset: offset + rows.length, seek: true })
      })
      .catch(e => { if (!signal.aborted) fail(folderError(e)) })
      .finally(() => { if (!signal.aborted) setPending(false) })
    return () => controller.abort()
  }, [username, readOnly, load, path, history, bin, locate])
  const rows = view?.rows ?? []
  const current = view?.current
  const editions = history && current ? [current, ...rows] : []
  const found = locate && rows.find(item => item.path === locate)
  return <div className="flex min-w-0 flex-col gap-3">
    <div className="flex min-w-0 items-center gap-1">
      {!bin && (history || path) && <Button type="button" size="icon-sm" variant="ghost"
        aria-label={history ? '返回目录' : '返回上级'} onClick={() => {
          if (history) { setHistory(undefined); refresh() }
          else navigate({ tab: 'folder', path: parent(path), locate: path })
        }}><ArrowUp /></Button>}
      <span className="min-w-0 flex-1 truncate font-medium" title={history || path}>
        {bin ? '已删除' : history ? '历史版本 · ' + leaf(history) : path || '根目录'}
      </span>
      <Button type="button" size="icon-sm" variant="ghost" aria-label="刷新目录" onClick={refresh} disabled={pending}>
        <RefreshCw />
      </Button>
    </div>
    {!bin && !history && <div className="flex flex-wrap items-center gap-1">
      <Button type="button" size="sm" disabled={busy || pending || !current?.directory || !!error}
        onClick={() => current && select(current)}>选此目录</Button>
      {!readOnly && <>
        <Button type="button" variant="outline" size="sm" disabled={busy || !current} onClick={() => edit({ op: 'upload', path })}>
          <Upload />上传
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" disabled={busy || !current}>新建<ChevronDown /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => edit({ op: 'mkdir', path })}><FolderPlus />新建目录</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => edit({ op: 'create', path })}><FileText />新建文本</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>}
    </div>}
    {!history && !pending && !error && location.version && (!found || found.version !== location.version) &&
      <Alert variant="warning"><AlertDescription className="wrap-anywhere">
        {locate} {found ? '已更改，下方显示的是当前版本。' : '已移走或删除。'}
      </AlertDescription></Alert>}
    {view && !history && !rows.length && !error && <Empty><EmptyHeader>
      <EmptyTitle>{bin ? '回收站为空' : '目录为空'}</EmptyTitle>
    </EmptyHeader></Empty>}
    {history ? <div className="flex min-w-0 flex-col gap-2">
      {editions.map((entry, index) => <div key={entry.version} className="flex min-w-0 flex-col items-start gap-1">
        <span className="text-xs text-muted-foreground">{index ? '历史' : '当前'} · {new Date(entry.modified).toLocaleString()}</span>
        <div className="flex flex-wrap gap-1">
          <Button type="button" size="sm" variant="outline" onClick={() => preview({ entry, previous: editions[index + 1] })}>
            {editions[index + 1] && textFile(entry.path) ? '预览与对比' : '预览'}
          </Button>
          {!!index && !readOnly && current && <Button type="button" size="sm" variant="ghost" disabled={busy}
            onClick={() => edit({ op: 'revert', item: current, previous: entry })}>恢复</Button>}
        </div>
      </div>)}
      {view && !rows.length && <p className="text-xs text-muted-foreground">还没有历史版本</p>}
    </div> : rows.length > 0 && <Frame spacing="sm" className="min-w-0">
      <FramePanel className="flex min-w-0 flex-col gap-2">
        {rows.map(item => <FolderRow key={item.path + ':' + item.version} {...props} item={item}
          history={() => { setHistory(item.path); refresh() }} />)}
      </FramePanel>
    </Frame>}
    {error ? <Alert variant="destructive"><AlertDescription>{error}
      <Button type="button" size="sm" variant="outline" onClick={refresh}>重试</Button>
    </AlertDescription></Alert> : pending ? <div role="status" aria-label="读取目录" className="flex flex-col gap-2">
      {view ? <Spinner /> : <><Skeleton className="h-7" /><Skeleton className="h-7" /></>}
    </div> : view?.more && <Button type="button" size="sm" variant="ghost"
      onClick={() => setLoad({ offset: rows.length, seek: false })}>加载更多</Button>}
  </div>
}

export function FolderPanel({ children, active, ...props }: Props & { children: ReactNode; active: boolean }) {
  const { tab, path } = props.location
  return <Tabs value={tab} className="min-w-0 gap-3" onValueChange={value => {
    if (value === 'files' || value === 'folder' || value === 'bin') props.navigate({ tab: value, path })
  }}>
    <TabsList className="w-full shrink-0" aria-label="工作文件分区">
      <TabsTrigger value="files">附件</TabsTrigger>
      <TabsTrigger value="folder">个人目录</TabsTrigger>
      <TabsTrigger value="bin">回收站</TabsTrigger>
    </TabsList>
    <TabsContent value="files"><div className="flex min-w-0 flex-col gap-3">{children}</div></TabsContent>
    {tab !== 'files' && <TabsContent value={tab}>
      {active && <Directory key={JSON.stringify([tab, path, props.location.locate, props.location.version, props.session.readOnly])} {...props} />}
    </TabsContent>}
  </Tabs>
}
