import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { FileText, Save } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { EmptyState } from '@/components/layout'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

/** ⑤ L2 文案：prompts/ 与 templates/ 已有文件的查看与编辑（GET /api/admin/l2、GET/PUT /api/admin/l2-file）。
 *  仅归位（自原配置页搬来），不是知识治理；后端 /l2 返回 { files: string[] }，此处按字符串数组消费。 */

export function L2Section() {
  const [files, setFiles] = useState<string[]>([])
  const [l2path, setL2path] = useState('')
  const [l2content, setL2content] = useState('')

  useEffect(() => {
    botApi<{ files: string[] }>('GET', '/l2').then(d => setFiles(d.files || [])).catch(() => {})
  }, [])

  const openL2 = async (path: string) => {
    try {
      const r = await botApi<{ content: string }>('GET', `/l2-file?path=${encodeURIComponent(path)}`)
      setL2path(path); setL2content(r.content)
    } catch (e: any) { toast.error(e.message) }
  }
  const saveL2 = async () => {
    try {
      const r = await botApi<any>('PUT', '/l2-file', { path: l2path, content: l2content })
      toast.success(r.message || '已保存')
    } catch (e: any) { toast.error(e.message) }
  }

  return <section className="grid items-start gap-4 sm:gap-5 lg:grid-cols-[280px_minmax(0,1fr)]">
    <Card className="max-h-80 overflow-y-auto lg:max-h-[70vh]">
      <CardHeader className="py-3">
        <CardTitle className="text-base">文案文件</CardTitle>
        <CardAction><Badge variant="secondary">{files.length} 个文件 · 热加载</Badge></CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-1">
        {files.length === 0
          ? <p className="px-2 py-6 text-center text-xs text-muted-foreground">暂无文案文件</p>
          : files.map(path => <Button key={path} type="button" variant="ghost" aria-pressed={l2path === path} className={cn('h-auto w-full items-start justify-start gap-2 rounded-lg px-2.5 py-2 text-left font-mono text-xs font-normal whitespace-normal', l2path === path ? 'bg-mint text-green-strong hover:bg-mint hover:text-green-strong' : 'text-muted-foreground hover:bg-muted hover:text-foreground')} onClick={() => openL2(path)}><FileText className="mt-0.5 size-3.5 shrink-0" /><span className="break-all">{path}</span></Button>)}
      </CardContent>
    </Card>
    <div className="min-w-0">
      {l2path ? <Card>
        <CardContent>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/45 px-4 py-3">
            <span className="min-w-0 break-all font-mono text-xs">{l2path}</span>
            <Button onClick={saveL2}><Save data-icon="inline-start" />保存此文件</Button>
          </div>
          <Textarea className="mt-3 min-h-[60vh] border-transparent bg-secondary font-mono text-xs leading-6 shadow-none focus-visible:border-ring focus-visible:bg-card md:text-xs" value={l2content} onChange={e => setL2content(e.target.value)} aria-label={`文案文件 ${l2path} 的内容`} />
        </CardContent>
      </Card>
        : <div className="lg:min-h-[50vh]"><EmptyState title="选择一个文案文件" desc="从左侧列表选择后查看和编辑内容。" icon={<FileText className="size-4" />} /></div>}
    </div>
  </section>
}
