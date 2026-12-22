import { useEffect, useState } from 'react'
import { BookOpen, ChevronRight, FileText, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { ChatMarkdown } from '../digital-employee/chatMarkdown'
import { knowledgeRequest, type KnowledgeDocument } from './memberApi'
import { isAccessLostError, knowledgeErrorMessage } from './memberFlow'

type Page = { title: string; slug: string; content: string; type: string; sources: string[]; links: string[] }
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
const title = (p: Page) => (p.type === 'index' ? '索引' : p.title.replace(/ - Summary$/, ''))
export function WikiReader({
  path,
  docs,
  version,
  lost,
  open,
  back,
}: {
  path: string
  docs: KnowledgeDocument[]
  version: number
  lost: () => void
  open: (id: string) => void
  back: () => void
}) {
  const [start, changeStart] = useState(1)
  const [list, setList] = useState<Pages>()
  const [slug, choose] = useState('')
  const [article, show] = useState<Page>()
  const [query, filter] = useState('')
  const [collapsed, toggle] = useState<string[]>([])
  const [retry, refresh] = useState(0)
  const [error, fail] = useState('')
  const [readingError, report] = useState('')
  const [loading, wait] = useState(false)
  const generating = docs.filter((d) => ['pending', 'processing', 'finalizing'].includes(d.status)).length
  const total = list?.total ?? 0
  useEffect(() => {
    const c = new AbortController()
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
          unique.some((p) => p.slug === old)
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
  }, [path, version, retry, generating, lost, start])
  useEffect(() => {
    if (!generating || loading || error) return
    const timer = setInterval(() => {
      if (!document.hidden) refresh((n) => n + 1)
    }, 25000)
    return () => clearInterval(timer)
  }, [generating, loading, error, retry])
  useEffect(() => {
    const c = new AbortController()
    report('')
    if (slug)
      void knowledgeRequest<Pages>(path + '/wiki', 'POST', { page: 1, slug }, c.signal)
        .then((data) => {
          if (!c.signal.aborted) show(data.pages[0])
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
    if (!title(p).toLowerCase().includes(query.trim().toLowerCase())) continue
    const group = category(p)
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(p)
  }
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
    <div className="grid min-w-0 items-start gap-3 md:grid-cols-[16rem_minmax(0,1fr)]">
      <Frame className="min-w-0">
        <FrameHeader>
          <FrameTitle>Wiki 目录</FrameTitle>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="刷新 Wiki"
            disabled={loading}
            onClick={() => refresh((n) => n + 1)}
          >
            <RefreshCw />
          </Button>
        </FrameHeader>
        <FramePanel className="flex flex-col gap-3">
          <p role="status" className="text-xs text-muted-foreground">
            {generating ? generating + ' 份资料仍在处理 · ' : ''}已发布 {total} 页
          </p>
          <Input
            aria-label="搜索 Wiki 页面"
            placeholder={total > 90 ? '搜索本组 Wiki 页面' : '搜索 Wiki 页面'}
            value={query}
            onChange={(e) => filter(e.target.value)}
          />
          <div className="flex max-h-64 flex-col gap-1 overflow-auto md:max-h-[58vh]">
            {error ? (
              <p role="alert">{error}</p>
            ) : !list ? (
              <Skeleton className="h-24" />
            ) : !groups.size ? (
              <p>{pages.length ? '没有匹配的页面' : '暂无已发布的页面'}</p>
            ) : null}
            {[...groups.entries()]
              .sort(([a], [b]) => Number(b === '索引') - Number(a === '索引'))
              .map(([key, items]) => (
                <div key={key} className="flex min-w-0 flex-col gap-1">
                  {key !== '索引' && (
                    <Button
                      size="sm"
                      className="justify-start"
                      variant="ghost"
                      aria-expanded={!collapsed.includes(key)}
                      onClick={() =>
                        toggle(collapsed.includes(key) ? collapsed.filter((v) => v !== key) : [...collapsed, key])
                      }
                    >
                      <ChevronRight className={collapsed.includes(key) ? '' : 'rotate-90'} />
                      {key} · {items.length}
                    </Button>
                  )}
                  {(!collapsed.includes(key) || query) &&
                    items.map((p) => (
                      <Button
                        key={p.slug}
                        size="sm"
                        variant={slug === p.slug ? 'secondary' : 'ghost'}
                        className="max-w-full justify-start"
                        title={title(p)}
                        aria-pressed={slug === p.slug}
                        onClick={() => choose(p.slug)}
                      >
                        {key === '索引' ? <BookOpen /> : <FileText />}
                        <span className="truncate">{title(p)}</span>
                      </Button>
                    ))}
                </div>
              ))}
          </div>
          {total > 90 && (
            <div className="flex items-center justify-between gap-1">
              <Button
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
              <Button
                size="sm"
                variant="outline"
                disabled={loading || (start + 2) * 30 >= total}
                onClick={() => changeStart(start + 3)}
              >
                下一组
              </Button>
            </div>
          )}
        </FramePanel>
      </Frame>
      <Frame className="min-w-0">
        <FramePanel className="flex min-w-0 flex-col gap-4">
          {readingError || error ? (
            <div role="alert">
              {readingError || error}{' '}
              <Button variant="outline" size="sm" onClick={() => refresh((n) => n + 1)}>
                重试
              </Button>
            </div>
          ) : !list || (slug && !current) ? (
            <Skeleton className="h-48" />
          ) : !current ? (
            <>
              <p>
                {generating ? 'Wiki 正在整理中，索引就绪的文档已可检索。' : '还没有发布的 Wiki 页面。可以先查看原文。'}
              </p>
              <Button variant="outline" className="self-start" onClick={back}>
                查看文档
              </Button>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold wrap-anywhere">{title(current)}</h2>
                <Badge variant="outline">{category(current)}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">Wiki 由模型整理，关键内容请核对原文。</p>
              {!!sources.length && (
                <div className="flex flex-wrap gap-2">
                  {sources.map((d) => (
                    <Button key={d.id} size="sm" variant="outline" className="max-w-full" onClick={() => open(d.id)}>
                      <span className="truncate">来源 · {d.name}</span>
                    </Button>
                  ))}
                </div>
              )}
              <article className="min-w-0 wrap-anywhere">
                <ChatMarkdown
                  text={current.content.replace(
                    /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,
                    (_, id, alias) => alias || pages.find((p) => p.slug === id)?.title || id,
                  )}
                />
              </article>
              {!!related.length && (
                <div className="flex flex-col gap-2">
                  <h3 className="font-medium">关联页面</h3>
                  {related.map((p) => (
                    <Button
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
        </FramePanel>
      </Frame>
    </div>
  )
}
