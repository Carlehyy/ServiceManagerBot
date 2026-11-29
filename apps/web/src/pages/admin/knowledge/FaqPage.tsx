import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { EmptyState, PageHead } from '@/components/layout'
import { Minus, Plus, RefreshCw, Save } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

/** 检视队列条目：一期只读，字段由 Bot 维护，前端不假设其内部结构。 */
type ReviewItem = Record<string, unknown>
interface FaqAdminData {
  ok: boolean
  mode: 'isolated' | 'shared'
  paths: { faq: string; pending: string; review: string }
  faq: string
  pending: string
  review: ReviewItem[]
}
interface FaqSaveResult { ok: boolean; written: string[] }

const EMPTY_PATHS = { faq: '', pending: '', review: '' }
const FONT_MIN = 12
const FONT_MAX = 20

function modeLine(mode: 'isolated' | 'shared', path: string): string {
  const modeLabel = mode === 'shared' ? '现网共享数据源' : '隔离开发副本'
  return path ? `${modeLabel} · ${path.split(/[\\/]/).pop()}` : modeLabel
}

export function BotFaqPage() {
  const [faq, setFaq] = useState('')
  const [pending, setPending] = useState('')
  const [orig, setOrig] = useState({ faq: '', pending: '' })
  const [review, setReview] = useState<ReviewItem[]>([])
  const [mode, setMode] = useState<'isolated' | 'shared'>('isolated')
  const [paths, setPaths] = useState(EMPTY_PATHS)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState<'faq' | 'pending' | null>(null)
  const [fontSize, setFontSize] = useState(14)

  const load = useCallback(() =>
    botApi<FaqAdminData>('GET', '/faq').then(d => {
      const faqText = typeof d.faq === 'string' ? d.faq : ''
      const pendingText = typeof d.pending === 'string' ? d.pending : ''
      setFaq(faqText)
      setPending(pendingText)
      setOrig({ faq: faqText, pending: pendingText })
      setReview(Array.isArray(d.review) ? d.review : [])
      setMode(d.mode === 'shared' ? 'shared' : 'isolated')
      setPaths({
        faq: typeof d.paths?.faq === 'string' ? d.paths.faq : '',
        pending: typeof d.paths?.pending === 'string' ? d.paths.pending : '',
        review: typeof d.paths?.review === 'string' ? d.paths.review : '',
      })
    }).catch((e: { message?: string }) => toast.error(e.message || '加载失败'))
    .finally(() => setLoading(false)), [])

  useEffect(() => { load() }, [load])

  const save = async (part: 'faq' | 'pending') => {
    setSaving(part)
    try {
      const body = part === 'faq' ? { faq } : { pending }
      const r = await botApi<FaqSaveResult>('PUT', '/faq', body)
      const written = Array.isArray(r.written) ? r.written : []
      const label = (k: string) => (k === 'faq' ? 'FAQ.md' : k === 'pending' ? 'FAQ_pending.md' : k)
      toast.success(written.length ? `已保存：${written.map(label).join('、')}` : '已保存')
      await load()
    } catch (e) { toast.error((e as { message?: string }).message || '保存失败') }
    finally { setSaving(null) }
  }

  if (loading) return <Skeleton className="h-64" />

  const fontControls = <div className="flex items-center gap-2">
    <Button variant="outline" size="icon-sm" disabled={fontSize <= FONT_MIN} onClick={() => setFontSize(s => Math.max(FONT_MIN, s - 1))} aria-label="缩小字号"><Minus /></Button>
    <span className="w-8 text-center font-numeric text-xs text-muted-foreground">{fontSize}px</span>
    <Button variant="outline" size="icon-sm" disabled={fontSize >= FONT_MAX} onClick={() => setFontSize(s => Math.min(FONT_MAX, s + 1))} aria-label="放大字号"><Plus /></Button>
  </div>

  return <>
    <PageHead title="知识治理" right={<Button variant="outline" onClick={() => load()}><RefreshCw />刷新内容</Button>} />
    <Tabs defaultValue="faq">
      <TabsList className="w-full sm:w-fit">
        <TabsTrigger value="faq">已发布 FAQ</TabsTrigger>
        <TabsTrigger value="pending">待合并条目</TabsTrigger>
        <TabsTrigger value="review">检视队列<Badge variant={review.length ? 'warning' : 'secondary'}>{review.length}</Badge></TabsTrigger>
      </TabsList>
      <TabsContent value="faq" className="space-y-3">
        <div className="flex flex-col gap-3 rounded-lg bg-muted/45 p-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-2"><Badge variant="secondary">可编辑</Badge><p className="truncate text-xs text-muted-foreground" title={paths.faq}>{modeLine(mode, paths.faq)}</p></div>
          <div className="flex flex-wrap items-center gap-2">{fontControls}<Button size="sm" onClick={() => save('faq')} disabled={faq === orig.faq || saving !== null}><Save />{saving === 'faq' ? '保存中…' : '保存 FAQ'}</Button></div>
        </div>
        <Textarea className="min-h-[62vh] resize-y font-mono leading-6" style={{ fontSize }} value={faq} onChange={e => setFaq(e.target.value)} />
      </TabsContent>
      <TabsContent value="pending" className="space-y-3">
        <div className="flex flex-col gap-3 rounded-lg bg-muted/45 p-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-2"><Badge variant="secondary">可编辑</Badge><p className="truncate text-xs text-muted-foreground" title={paths.pending}>{modeLine(mode, paths.pending)}</p></div>
          <div className="flex flex-wrap items-center gap-2">{fontControls}<Button size="sm" onClick={() => save('pending')} disabled={pending === orig.pending || saving !== null}><Save />{saving === 'pending' ? '保存中…' : '保存待合并条目'}</Button></div>
        </div>
        <Textarea className="min-h-[62vh] resize-y font-mono leading-6" style={{ fontSize }} value={pending} onChange={e => setPending(e.target.value)} />
      </TabsContent>
      <TabsContent value="review" className="space-y-3">
        <div className="flex items-center justify-between gap-2"><p className="truncate text-xs text-muted-foreground" title={paths.review}>{modeLine(mode, paths.review)}</p><Badge variant="secondary">只读</Badge></div>
        {review.length === 0 ? <EmptyState title="检视队列为空" desc="Bot 生成待检视条目后会显示在这里。" /> : <pre className="max-h-[65vh] overflow-auto rounded-xl bg-code p-4 font-mono text-xs leading-6">{JSON.stringify(review, null, 2)}</pre>}
      </TabsContent>
    </Tabs>
  </>
}
