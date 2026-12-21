import { useCallback, useEffect, useMemo, useState } from 'react'
import { hotkeysCoreFeature, syncDataLoaderFeature } from '@headless-tree/core'
import { useTree } from '@headless-tree/react'
import { ArrowRight, ArrowUp, Download, Folder, FolderOpen, FolderRoot, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/reui/badge'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Tree, TreeItem, TreeItemLabel } from '@/components/reui/tree'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { workspaceRead } from './workspaceRead'
import { loadRenderer, usesPdf } from './pdfRenderer'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAgent } from './digitalEmployeeApi'
import { FilePreview } from './FilePreview'

const states = {
  M: ['已修改', 'warning-light'], A: ['新增', 'success-light'], D: ['已删除', 'destructive-light'],
  R: ['重命名', 'info-light'], U: ['冲突', 'destructive-light'], '?': ['未跟踪', 'secondary'],
} as const
type Entry = { name: string; directory: boolean; git?: keyof typeof states; deleted?: boolean }
type Page = { editable?: boolean; current: string; parent: string | null; entries: Entry[]; more: boolean; missing?: boolean; error?: string }
type Row = Entry & { action?: () => void }
const root = '/'
const child = (path: string, name: string) => path === root ? name : path + '/' + name

export function EmployeeFiles({ agent, revision, status, visible }: { visible: boolean; agent: DigitalEmployeeAgent; revision: number; status?: string | null }) {
  const [directory, setDirectory] = useState('')
  const [address, setAddress] = useState<string>()
  const [tick, setTick] = useState(0)
  const [location, setLocation] = useState<Pick<Page, 'current' | 'parent'>>()
  const refresh = useCallback(() => setTick(value => value + 1), [])
  const navigate = useCallback((next: string) => {
    setAddress(undefined)
    setDirectory(next)
    setLocation(undefined)
    refresh()
  }, [refresh])
  useEffect(() => {
    if (!visible) return
    const onFocus = () => { if (!document.hidden) refresh() }
    const timer = window.setInterval(onFocus, 15000)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [refresh, visible])
  const onPage = useCallback((page: Page) => {
    if (page.missing && page.parent) {
      setAddress(undefined)
      setDirectory(page.parent)
      setLocation(undefined)
      toast.info('目录已不存在，已返回上级目录', { id: 'workspace-parent' })
    } else setLocation({ current: page.current, parent: page.parent })
  }, [])
  if (agent.shared || agent.enabled === false) return <p className="p-3 text-sm text-muted-foreground">仅助手所有者可在启用后浏览文件。</p>
  const value = address ?? location?.current ?? directory
  const base = DIGITAL_EMPLOYEE_PATH + '/agents/' + encodeURIComponent(agent.id) + '/files?' +
    (directory ? new URLSearchParams({ directory }) + '&' : '')
  return <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
    <div className="flex items-center gap-1">
      <Button variant="ghost" size="icon-sm" disabled={!location?.parent} aria-label="上一级" title="上一级"
        onClick={() => navigate(location!.parent!)}><ArrowUp /></Button>
      <Button variant="ghost" size="sm" onClick={() => navigate('')}><FolderRoot />回到工作目录</Button>
      <Button variant="ghost" className="ml-auto" size="icon-sm" aria-label="刷新文件" title="刷新文件" onClick={refresh}><RefreshCw /></Button>
    </div>
    <form className="flex items-center gap-1" onSubmit={event => { event.preventDefault(); navigate(value) }}>
      <Input className="min-w-0 flex-1" aria-label="目标电脑目录" placeholder="输入绝对路径" title={value}
        value={value} onChange={event => setAddress(event.target.value)} onFocus={event => event.target.select()} />
      <Button variant="outline" type="submit" size="icon-sm" aria-label="前往目录" title="前往目录"><ArrowRight /></Button>
    </form>
    <FileTree visible={visible} key={base} base={base} revision={[tick, revision, status].join(':')} onPage={onPage} />
  </div>
}

function FileTree({ base, revision, onPage, visible }: { visible: boolean; base: string; revision: string; onPage: (page: Page) => void }) {
  const [pages, setPages] = useState(new Map<string, Page>())
  const [limits, setLimits] = useState(new Map<string, { limit: number; retry: number }>())
  const [preview, setPreview] = useState<{ path: string; edit: boolean }>()
  const [packing, setPacking] = useState<string>()
  const update = useCallback((path: string, page: Page) => {
    if (path === root && !page.error) onPage(page)
    setPages(prev => {
      const next = new Map(prev)
      const old = prev.get(path)
      next.set(path, page.error && old && !page.missing ? { ...old, error: page.error } : page)
      return next
    })
  }, [onPage])
  const { rows, children } = useMemo(() => {
    const rows = new Map<string, Row>()
    const children = new Map<string, string[]>()
    for (const [path, page] of pages) {
      const ids = page.entries.map(entry => {
        const id = child(path, entry.name)
        rows.set(id, entry)
        return id
      })
      if (page.error || page.more || !ids.length) {
        const id = path + '//action'
        ids.push(id)
        rows.set(id, { name: page.error ? page.error + ' · 重试' : page.more ? '加载更多' : '目录为空 · 刷新',
          directory: false, action: () => setLimits(prev => new Map(prev).set(path, {
            limit: page.more && !page.error ? page.entries.length + 100 : prev.get(path)?.limit ?? 100,
            retry: (prev.get(path)?.retry ?? 0) + 1,
          })) })
      }
      children.set(path, ids)
    }
    return { rows, children }
  }, [pages])
  const editable = (path: string) => !!pages.get(root)?.editable && /\.(docx|xlsx|pptx)$/i.test(path)
  const tree = useTree<Row>({
    rootItemId: root,
    getItemName: item => item.getItemData().name,
    isItemFolder: item => item.getId() === root || item.getItemData().directory,
    dataLoader: { getItem: id => rows.get(id) ?? { name: '', directory: false }, getChildren: id => children.get(id) ?? [] },
    onPrimaryAction: item => {
      const entry = item.getItemData()
      if (entry.action) entry.action()
      else if (!entry.directory && !entry.deleted) setPreview({ path: item.getId(), edit: editable(item.getId()) })
    },
    features: [syncDataLoaderFeature, hotkeysCoreFeature],
  })
  useEffect(() => { tree.rebuildTree() }, [tree, children])
  const items = tree.getItems()
  const needsRenderer = visible && items.some(item => {
    const row = rows.get(item.getId())
    return row && !row.directory && !row.deleted && !editable(row.name) && usesPdf(row.name)
  })
  useEffect(() => {
    if (needsRenderer && !document.hidden) void loadRenderer().catch(() => { /* 打开文件时再试 */ })
  }, [needsRenderer])
  const locations = [root, ...items.filter(item => item.isFolder() && item.isExpanded()).map(item => item.getId())]
  const url = (path: string) => base + new URLSearchParams({ path })
  const archive = async (path: string, name: string) => {
    setPacking(path)
    try {
      const response = await workspaceRead(url(path) + '&download=zip')
      const link = document.createElement('a')
      link.href = URL.createObjectURL(await response.blob())
      link.download = name + '.zip'
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    } catch (error) { toast.error(error instanceof Error ? error.message : '打包失败') }
    finally { setPacking(undefined) }
  }
  return <div className="min-h-0 flex-1 overflow-auto">
    {visible && locations.map(path => <DirectoryLoader key={path} path={path} base={base} limit={limits.get(path)?.limit ?? 100}
      revision={revision + ':' + (limits.get(path)?.retry ?? 0)} update={update} />)}
    {!pages.has(root) && <Skeleton className="h-16" />}
    <Tree tree={tree} indent={14} aria-label="工作空间文件">
      {items.map(item => {
        const path = item.getId()
        const entry = rows.get(path)
        if (!entry) return null
        const { name, directory, git, action, deleted } = entry
        const row = (
          <TreeItem item={item} aria-disabled={deleted} className="min-w-0 w-full text-left" title={action ? name : path}>
            <TreeItemLabel className="gap-2 bg-transparent">
              {directory ? item.isExpanded() ? <FolderOpen className="size-4" /> : <Folder className="size-4" />
                : !action && <FileType type={getFileType(name)} size="xs" aria-hidden="true" />}
              <span className={deleted ? 'min-w-0 flex-1 truncate line-through' : 'min-w-0 flex-1 truncate'}>{name}</span>
              {git && <Badge variant={states[git][1]} title={states[git][0]} aria-label={states[git][0]}>{git}</Badge>}
            </TreeItemLabel>
          </TreeItem>
        )
        return <div key={path}>
          {directory ? <ContextMenu>
            <ContextMenuTrigger asChild><div>{row}</div></ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem disabled={!!packing} onSelect={() => void archive(path, name)}>
                <Download />{packing === path ? '正在打包…' : '下载 ZIP'}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu> : row}
          {directory && item.isExpanded() && !pages.has(path) && <Skeleton className="h-8" />}
        </div>
      })}
    </Tree>
    {preview && <FilePreview path={preview.path} edit={preview.edit} url={url(preview.path)} close={() => setPreview(undefined)} />}
  </div>
}

function DirectoryLoader({ base, path, limit, revision, update }: {
  base: string; path: string; limit: number; revision: string; update: (path: string, page: Page) => void
}) {
  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      const entries: Entry[] = []
      while (true) {
        const query = new URLSearchParams({ path: path === root ? '' : path, offset: String(entries.length) })
        const page: Page = await (await workspaceRead(base + query, controller.signal)).json()
        if (controller.signal.aborted) return
        if (page.missing) {
          update(path, { ...page, entries: [], more: false, error: page.parent && path === root ? undefined : '目录已不存在' })
          return
        }
        entries.push(...page.entries)
        if (!page.more || !page.entries.length || entries.length >= limit) {
          update(path, { ...page, entries: [...new Map(entries.map(entry => [entry.name, entry])).values()] })
          return
        }
      }
    }
    void load().catch(error => {
      if (!controller.signal.aborted) update(path, { current: '', parent: null, entries: [], more: false, error: error.message || '加载失败' })
    })
    return () => controller.abort()
  }, [base, path, limit, revision, update])
  return null
}
