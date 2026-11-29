import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

/** 检视队列条目：一期只读，字段由 Bot 维护，前端不假设其内部结构。 */
type ReviewItem = Record<string, unknown>

/** GET /api/admin/faq 契约（与 apps/smbot/src/admin/faq.ts 对齐）。 */
interface FaqAdminData {
  ok: boolean
  mode: 'isolated' | 'shared'
  paths: { faq: string; pending: string; review: string }
  faq: string
  pending: string
  review: ReviewItem[]
}

/** PUT /api/admin/faq 成功响应：written 为本次实际写回的文件（名）。 */
interface FaqSaveResult {
  ok: boolean
  written: string[]
}

const EMPTY_PATHS = { faq: '', pending: '', review: '' }
const FONT_MIN = 12
const FONT_MAX = 20

/** 隔离/现网模式对用户可见的标注。 */
function modeLine(mode: 'isolated' | 'shared', path: string): string {
  const modeLabel = mode === 'shared' ? '现网共享模式' : '隔离模式（读写开发副本）'
  return path ? `${modeLabel} · 当前文件 ${path}` : modeLabel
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

  return <>
    <PageHead
      title="知识治理"
      desc="当前数据源：FAQ——已发布 FAQ 与待合并条目可编辑保存，检视队列只读。"
    />
    <Alert>
      <AlertDescription>
        当前知识源为本地 FAQ 文件（后台编辑 + 既有午夜合并 / 检视流程）。后续计划切换为第三方知识库平台：届时本页将改为「选择数据源 / 连接与发布状态」管理，不再内置 FAQ 编辑器；本轮不接入任何第三方平台，也不预留相关配置。
      </AlertDescription>
    </Alert>
    <Tabs defaultValue="faq" className="mt-4">
      <TabsList>
        <TabsTrigger value="faq">FAQ.md</TabsTrigger>
        <TabsTrigger value="pending">FAQ_pending.md</TabsTrigger>
        <TabsTrigger value="review">检视队列（{review.length}）</TabsTrigger>
      </TabsList>
      <TabsContent value="faq" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{modeLine(mode, paths.faq)}</p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline" size="sm" disabled={fontSize <= FONT_MIN}
              onClick={() => setFontSize(s => Math.max(FONT_MIN, s - 1))}
              aria-label="缩小字号"
            >A-</Button>
            <Button
              variant="outline" size="sm" disabled={fontSize >= FONT_MAX}
              onClick={() => setFontSize(s => Math.min(FONT_MAX, s + 1))}
              aria-label="放大字号"
            >A+</Button>
            <Button onClick={() => save('faq')} disabled={faq === orig.faq || saving !== null}>
              {saving === 'faq' ? '保存中…' : '保存 FAQ.md'}
            </Button>
          </div>
        </div>
        <Textarea
          className="min-h-[65vh] font-mono"
          style={{ fontSize }}
          value={faq}
          onChange={e => setFaq(e.target.value)}
        />
      </TabsContent>
      <TabsContent value="pending" className="space-y-3">
        <Alert><AlertDescription>待合并条目，通常由调度任务 faq_merge 处理，不在本页触发调度。</AlertDescription></Alert>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{modeLine(mode, paths.pending)}</p>
          <Button onClick={() => save('pending')} disabled={pending === orig.pending || saving !== null}>
            {saving === 'pending' ? '保存中…' : '保存 FAQ_pending.md'}
          </Button>
        </div>
        <Textarea
          className="min-h-[55vh] font-mono"
          style={{ fontSize }}
          value={pending}
          onChange={e => setPending(e.target.value)}
        />
      </TabsContent>
      <TabsContent value="review" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{modeLine(mode, paths.review)}</p>
          <Badge variant="secondary">只读</Badge>
        </div>
        <Alert><AlertDescription>FAQ_review.json 由 Bot 维护，一期只读。</AlertDescription></Alert>
        <pre className="overflow-auto rounded-md border bg-code p-3 text-xs max-h-[65vh]">{JSON.stringify(review, null, 2)}</pre>
      </TabsContent>
    </Tabs>
  </>
}
