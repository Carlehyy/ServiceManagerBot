import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpen, ChevronRight, FileText, FilePlus2, Folder, FolderPlus, List, ListTree, Network, Pencil, RefreshCw } from 'lucide-react'
import { WikiManager, WikiMenu, type Page, type Operation } from './WikiManager'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { NameSearch } from './KnowledgeControls'
import { Skeleton } from '@/components/ui/skeleton'
import { EmptyState } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { ChatMarkdown } from '../digital-employee/chatMarkdown'
import { knowledgeRequest, type KnowledgeDocument } from './memberApi'
import { isAccessLostError, knowledgeErrorMessage } from './memberFlow'

type Pages = { pages: Page[]; total: number }
const label: Record<string, string> = {
  index: '索引',
  summary: '摘要',
  concept: '概念',
  entity: '实体',
  synthesis: '综合',
  comparison: '对比',
  page: '知识',
}
const category = (p: Page) => label[p.type] ?? '其他'
const title = (p: Pick<Page, 'type' | 'title'>) => (p.type === 'index' ? '索引' : p.title.replace(/ - Summary$/, ''))
export function WikiBody({ text, pages, choose }: {
  text: string
  pages: Pick<Page, 'slug' | 'title' | 'type'>[]
  choose: (slug: string) => void
}) {
  const bySlug = new Map(pages.map(page => [page.slug, page]))
  return <ChatMarkdown text={text} wikiLink={(id, alias) => {
    const target = bySlug.get(id)
    if (!target) return alias || id
    return <Button type="button" variant="link" size="xs" onClick={() => choose(target.slug)}>
      {alias || title(target)}
    </Button>
  }} />
}

export function WikiReader({
  path, initial, graph, writable,
  docs,
  version,
  lost,
  open,
  back,
}: {
  writable: boolean
  path: string
  initial: string
  graph: (slug: string) => void
  docs: KnowledgeDocument[]
  version: number
  lost: () => void
  open: (id: string) => void
  back: () => void
}) {
  const [start, changeStart] = useState(1)
  const [list, setList] = useState<Pages>()
  const [slug, choose] = useState(initial)
  const preferred = useRef(initial)
  const [article, show] = useState<Page>()
  const [query, filter] = useState('')
  const [collapsed, toggle] = useState<string[]>([])
  const [retry, refresh] = useState(0)
  const [error, fail] = useState('')
  const [readingError, report] = useState('')
  const [loading, wait] = useState(false)
  const [operation, startOperation] = useState<Operation>()
  const [folders, setFolders] = useState<string[]>([])
  const [section, switchTo] = useState('knowledge')
  const [stats, setStats] = useState<{ pending: number; active: boolean }>()
  const [flat, listView] = useState(false)
  const lastSlug = useRef('')
  const pending = stats?.pending
  const preparing = stats?.active || !!pending
  const [folderError, folderFailed] = useState(false)
  const generating = docs.filter((d) => ['pending', 'processing', 'finalizing'].includes(d.status)).length
  const total = list?.total ?? 0
  useEffect(() => {
    const c = new AbortController()
    const metadataError = (e: unknown, folder: boolean) => {
      if (c.signal.aborted) return
      if (isAccessLostError(e)) lost()
      else if (folder) folderFailed(true)
      else setStats(undefined)
    }
    const endpoint = path + '/wiki/manage'
    void knowledgeRequest<{ pending: number; active: boolean }>(endpoint, 'POST', { action: 'stats' }, c.signal)
      .then(r => { if (!c.signal.aborted) setStats(r) }).catch(e => metadataError(e, false))
    void knowledgeRequest<{ folders: string[] }>(endpoint, 'POST', { action: 'folders' }, c.signal)
      .then(r => { if (!c.signal.aborted) { setFolders(r.folders); folderFailed(false) } }).catch(e => metadataError(e, true))
    const load = async () => {
      wait(true)
      fail('')
      try {
        const pages: Page[] = []
        // Keep the directory consistent across page boundaries, even during publication.
        let total = 0
        for (let page = start; page < start + 3; page++) {
          const result = await knowledgeRequest<Pages>(path + '/wiki', 'POST', { page }, c.signal)
          if (c.signal.aborted) return
          pages.push(...result.pages)
          total = result.total
          if (!result.pages.length || (page - 1) * 30 + result.pages.length >= total) break
        }
        if (start > 1 && (start - 1) * 30 >= total) {
          changeStart(1)
          return
        }
        const unique = [...new Map(pages.map((p) => [p.slug, p])).values()]
        setList({ pages: unique, total })
        choose((old) =>
          (old && old === preferred.current && start === 1) || unique.some((p) => p.slug === old)
            ? old
            : (unique.find((p) => p.type === 'index')?.slug ?? unique[0]?.slug ?? ''),
        )
      } catch (e) {
        if (c.signal.aborted) return
        if (isAccessLostError(e)) lost()
        else fail(knowledgeErrorMessage(e, '暂时无法加载目录'))
      } finally {
        if (!c.signal.aborted) wait(false)
      }
    }
    void load()
    return () => c.abort()
  }, [path, version, retry, generating, lost, start, initial])
  useEffect(() => {
    if ((!generating && !preparing) || loading || error || operation) return
    const timer = setInterval(() => {
      if (!document.hidden) refresh((n) => n + 1)
    }, 25000)
    return () => clearInterval(timer)
  }, [generating, preparing, loading, operation, error, retry])
  useEffect(() => {
    const c = new AbortController()
    report('')
    if (slug)
      void knowledgeRequest<Pages>(path + '/wiki', 'POST', { page: 1, slug }, c.signal)
        .then((data) => {
          if (!c.signal.aborted) {
            show(data.pages[0])
            if (slug !== lastSlug.current) {
              switchTo(data.pages[0]?.type === 'summary' ? 'summary' : 'knowledge')
              lastSlug.current = slug
            }
          }
        })
        .catch((e) => {
          if (c.signal.aborted) return
          if (isAccessLostError(e)) lost()
          else report(knowledgeErrorMessage(e, '暂时无法读取 Wiki'))
        })
    return () => c.abort()
  }, [path, slug, retry, version, lost, generating])
  const pages = list?.pages ?? []
  const groups = new Map<string, Page[]>()
  for (const p of pages) {

    const group = category(p)
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(p)
  }
  const index = pages.find(p => p.type === 'index')
  const matches = pages.filter(p => p !== index && (section === 'summary') === (p.type === 'summary')
    && title(p).toLowerCase().includes(query.trim().toLowerCase()))
  const paths = new Set(section === 'knowledge' && !query && !folderError ? folders : [])
  for (const item of matches) {
    const parts = item.folder?.split('/') ?? []
    for (let i = 1; i <= parts.length; i++) if (parts[i - 1]) paths.add(parts.slice(0, i).join('/'))
  }
  const children = new Map<string, string[]>()
  const counts = new Map<string, number>()
  for (const path of paths) {
    const parent = path.split('/').slice(0, -1).join('/')
    const siblings = children.get(parent) ?? []
    siblings.push(path)
    children.set(parent, siblings)
  }
  for (const p of matches) {
    const parts = p.folder?.split('/') ?? []
    while (parts.length) {
      const key = parts.join('/')
      counts.set(key, (counts.get(key) ?? 0) + 1)
      parts.pop()
    }
  }
  const directory = (folder: string): ReactNode => <>
    {!flat && children.get(folder)?.map(path => {
      const expanded = !!query || !collapsed.includes(path)
      return <div key={path} className="flex min-w-0 flex-col gap-1"
        onDragOver={e => { if (writable) e.preventDefault() }}
        onDrop={e => {
          e.preventDefault()
          e.stopPropagation()
          const page = pages.find(p => p.slug === e.dataTransfer.getData('text/x-wiki-slug'))
          if (writable && page?.version && page.folder !== path && page.type !== 'index')
            startOperation({ action: 'move', page, destination: path })
        }}>
        <div className="flex items-center">
          <Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start" aria-expanded={expanded} title={path}
            onClick={() => toggle(expanded ? [...collapsed, path] : collapsed.filter(v => v !== path))}>
            <ChevronRight className={expanded ? 'rotate-90' : ''} /><Folder /><span className="truncate">{path.split('/').at(-1)}</span>
            <span aria-hidden className="ms-auto text-muted-foreground">{counts.get(path) ?? 0}</span>
          </Button>
          {writable && <WikiMenu folder={path} start={startOperation} />}
        </div>
        {expanded && <div className="flex min-w-0 flex-col gap-1 border-s ps-2">{directory(path)}</div>}
      </div>
    })}
    {matches.filter(p => flat || (p.folder || '') === folder).map(p => <Button key={p.slug} size="sm"
      variant={slug === p.slug ? 'secondary' : 'ghost'} className="max-w-full justify-start"
      title={title(p)} aria-pressed={slug === p.slug} onClick={() => choose(p.slug)}
      draggable={writable && !!p.version && p.type !== 'index'}
      onDragStart={e => e.dataTransfer.setData('text/x-wiki-slug', p.slug)}>
      {p.type === 'index' ? <BookOpen /> : <FileText />}<span className="truncate">{title(p)}</span>
    </Button>)}
  </>
  const current = article?.slug === slug ? article : undefined
  const related = current
    ? pages.filter(
        (p) =>
          p.slug !== slug &&
          (current.links.includes(p.slug) ||
            current.content.includes('[[' + p.slug + ']]') ||
            current.content.includes('[[' + p.slug + '|')),
      )
    : []
  const sources = docs.filter((d) => d.status !== 'deleting' && current?.sources.includes(d.id))
  return (
    <div className="grid min-w-0 gap-6 md:grid-cols-[16rem_minmax(0,1fr)] xl:grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="flex min-w-0 flex-col gap-3 border-b pb-3 md:min-h-[calc(100dvh-13rem)] md:border-r md:border-b-0 md:pe-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="me-auto text-sm font-medium">Wiki 目录</h2>
          <Button variant="ghost" size="icon-sm" aria-label={flat ? '目录视图' : '列表视图'} title={flat ? '目录视图' : '列表视图'}
            onClick={() => listView(!flat)}>{flat ? <ListTree /> : <List />}</Button>
          {writable && <>
            <Button variant="ghost" size="icon-sm" aria-label="新建页面" title="新建页面" onClick={() => startOperation({ action: 'create' })}><FilePlus2 /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="新建文件夹" title="新建文件夹" onClick={() => startOperation({ action: 'folder' })}><FolderPlus /></Button>
          </>}
          <Button type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="刷新 Wiki"
            disabled={loading}
            onClick={() => refresh((n) => n + 1)}
          >
            <RefreshCw />
          </Button>
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <p role="status" className="text-xs text-muted-foreground">
            已发布 {total} 页{pending ? ' · Wiki 队列中 ' + pending + ' 个任务' : preparing ? ' · 正在整理' : generating ? ' · ' + generating + ' 份资料仍在处理' : ''}
          </p>
          <NameSearch label={total > 90 ? '搜索本组 Wiki 页面' : '搜索 Wiki 页面'} value={query} change={filter} />
          {index && <Button size="sm" className="justify-start" variant={slug === index.slug ? 'secondary' : 'ghost'}
            aria-pressed={slug === index.slug} onClick={() => choose(index.slug)}><BookOpen />索引</Button>}
          <Tabs value={section} onValueChange={v => { switchTo(v); filter('') }}>
            <TabsList className="w-full" aria-label="Wiki 页面分类">
              <TabsTrigger value="knowledge">知识 {pages.filter(p => !['summary', 'index'].includes(p.type)).length}</TabsTrigger>
              <TabsTrigger value="summary">摘要 {pages.filter(p => p.type === 'summary').length}</TabsTrigger>
            </TabsList>
          </Tabs>
          {folderError && <p role="alert" className="text-xs">目录同步失败，已按页面路径显示</p>}
          <div className="flex max-h-64 flex-col gap-1 overflow-auto md:max-h-[58vh]">
            {error ? (
              <p role="alert">{error}</p>
            ) : !list ? (
              <Skeleton className="h-24" />
            ) : !matches.length && (flat || !paths.size) ? (
              <p>{pages.length ? '没有匹配的页面' : '暂无已发布的页面'}</p>
            ) : null}
            {directory('')}
          </div>
          {total > 90 && (
            <div className="flex items-center justify-between gap-1">
              <Button type="button"
                size="sm"
                variant="outline"
                disabled={loading || start === 1}
                onClick={() => changeStart(start - 3)}
              >
                上一组
              </Button>
              <span className="text-xs">
                {(start - 1) / 3 + 1} / {Math.ceil(total / 90)}
              </span>
              <Button type="button"
                size="sm"
                variant="outline"
                disabled={loading || (start + 2) * 30 >= total}
                onClick={() => changeStart(start + 3)}
              >
                下一组
              </Button>
            </div>
          )}
        </div>
      </aside>
      {operation && <WikiManager path={path} folders={[...new Set([...folders, ...paths])]} operation={operation} lost={lost}
        close={() => startOperation(undefined)} done={next => {
          startOperation(undefined)
          if (next !== undefined) {
            preferred.current = next
            if (next !== slug) show(undefined)
            choose(next)
            changeStart(1)
          }
          toggle([])
          filter('')
          if (operation.action === 'folder') switchTo('knowledge')
          refresh(n => n + 1)
        }} />}
      <section aria-label="Wiki 正文" className="flex min-w-0 flex-col gap-4">
        {readingError || error ? (
          <div role="alert">
            {readingError || error}{' '}
            <Button type="button" variant="outline" size="sm" onClick={() => refresh((n) => n + 1)}>
              重试
            </Button>
          </div>
        ) : !list || (slug && !current) ? (
          <Skeleton className="h-48" />
        ) : !current ? (
          <EmptyState title={generating || preparing ? 'Wiki 正在整理中' : '还没有发布的 Wiki 页面'}
            desc={generating ? '索引就绪的文档已可检索。' : '可以先查看原文。'}
            action={<Button type="button" variant="outline" onClick={back}>查看文档</Button>} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold wrap-anywhere">{title(current)}</h2>
              {current.type !== 'index' && <Badge variant="outline">{category(current)}</Badge>}
              <div className="me-auto" />
              {writable && current.type !== 'index' && current.version > 0 && <>
                <Button size="sm" variant="ghost" onClick={() => startOperation({ action: 'edit', page: current })}><Pencil />编辑</Button>
                <WikiMenu page={current} start={startOperation} />
              </>}
              <Button variant="outline" size="sm" onClick={() => graph(current.type === 'index' ? '' : current.slug)}><Network />在图谱中查看</Button>
            </div>
            {!!sources.length && <p className="text-xs text-muted-foreground">Wiki 由模型整理，关键内容请核对原文。</p>}
            {!!sources.length && (
              <div className="flex flex-wrap gap-2">
                {sources.map((d) => (
                  <Button type="button" key={d.id} size="sm" variant="outline" className="max-w-full" onClick={() => open(d.id)}>
                    <span className="truncate">来源 · {d.name}</span>
                  </Button>
                ))}
              </div>
            )}
            <article className="min-w-0 wrap-anywhere">
              <WikiBody text={current.content} pages={pages} choose={choose} />
              {current.type === 'index' && [...groups].map(([key, items]) => key !== '索引' && (
                <section className="mt-4 flex min-w-0 flex-col items-start gap-1" key={key}>
                  <h3 className="font-medium">{key}（{items.length}）</h3>
                  {items.map(item => <Button key={item.slug} variant="link" size="sm" className="max-w-full"
                    onClick={() => choose(item.slug)}><span className="truncate">{title(item)}</span></Button>)}
                </section>
              ))}
            </article>
            {current.type !== 'index' && !!related.length && (
              <div className="flex flex-col gap-2">
                <h3 className="font-medium">关联页面</h3>
                {related.map((p) => (
                  <Button type="button"
                    key={p.slug}
                    variant="link"
                    className="max-w-full self-start"
                    onClick={() => choose(p.slug)}
                  >
                    <span className="truncate">{title(p)}</span>
                  </Button>
                ))}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
