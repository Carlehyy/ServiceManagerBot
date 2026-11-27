import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

export function BotFaqPage() {
  const [faq, setFaq] = useState('')
  const [pending, setPending] = useState('')
  const [orig, setOrig] = useState({ faq: '', pending: '' })
  const [review, setReview] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const load = () => botApi<any>('GET', '/faq').then(d => {
    setFaq(d.faq || ''); setPending(d.pending || '')
    setOrig({ faq: d.faq || '', pending: d.pending || '' })
    setReview(Array.isArray(d.review) ? d.review : [])
  }).catch((e: any) => toast.error(e.message)).finally(() => setLoading(false))
  useEffect(() => { load() }, [])
  const save = async (part: 'faq' | 'pending') => {
    try {
      const body = part === 'faq' ? { faq } : { pending }
      const r = await botApi<any>('PUT', '/faq', body)
      toast.success('已保存 ' + (r.written || []).join(', '))
      await load()
    } catch (e: any) { toast.error(e.message) }
  }
  if (loading) return <Skeleton className="h-64" />
  return <>
    <PageHead title="FAQ" desc="编辑 FAQ 知识库与待合并条目。检视队列只读。" />
    <Tabs defaultValue="faq">
      <TabsList>
        <TabsTrigger value="faq">FAQ.md</TabsTrigger>
        <TabsTrigger value="pending">FAQ_pending.md</TabsTrigger>
        <TabsTrigger value="review">检视队列（{review.length}）</TabsTrigger>
      </TabsList>
      <TabsContent value="faq" className="space-y-3">
        <div className="flex justify-end"><Button onClick={() => save('faq')} disabled={faq === orig.faq}>保存 FAQ.md</Button></div>
        <Textarea className="min-h-[65vh] font-mono text-sm" value={faq} onChange={e => setFaq(e.target.value)} />
      </TabsContent>
      <TabsContent value="pending" className="space-y-3">
        <Alert><AlertDescription>待合并条目，通常由调度任务 faq_merge 处理。</AlertDescription></Alert>
        <div className="flex justify-end"><Button onClick={() => save('pending')} disabled={pending === orig.pending}>保存 FAQ_pending.md</Button></div>
        <Textarea className="min-h-[55vh] font-mono text-sm" value={pending} onChange={e => setPending(e.target.value)} />
      </TabsContent>
      <TabsContent value="review" className="space-y-3">
        <Alert><AlertDescription>FAQ_review.json 由 Bot 维护，一期只读。</AlertDescription></Alert>
        <pre className="overflow-auto rounded-md border bg-code p-3 text-xs max-h-[65vh]">{JSON.stringify(review, null, 2)}</pre>
      </TabsContent>
    </Tabs>
  </>
}
