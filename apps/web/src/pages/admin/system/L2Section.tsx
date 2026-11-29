import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { SectionHead } from '@/components/layout'
import { FileText, Save } from 'lucide-react'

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

  return <section className="space-y-4">
    <SectionHead title="提示词与模板文案" desc="编辑已有的 prompts/ 与 templates/ 文件，保存后约 5 秒热加载。这里不新增文件，也不承担知识治理。" action={<Badge variant="secondary">{files.length} 个文件</Badge>} />
    <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
      <Card className="max-h-[70vh] overflow-y-auto"><CardContent className="space-y-1">
        <p className="mb-2 px-2 text-[11px] font-medium text-muted-foreground">文件列表</p>
        {files.map(path => <button key={path} className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left font-mono text-xs transition-colors ${l2path === path ? 'bg-mint text-green-strong' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`} onClick={() => openL2(path)}><FileText className="size-3.5 shrink-0" /><span className="break-all">{path}</span></button>)}
      </CardContent></Card>
      <div>
        {l2path ? <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3"><span className="font-mono text-xs">{l2path}</span><Button size="sm" onClick={saveL2}><Save />保存此文件</Button></div>
          <Textarea className="min-h-[60vh] font-mono text-xs leading-6" value={l2content} onChange={e => setL2content(e.target.value)} />
        </div> : <div className="flex min-h-[50vh] flex-col items-center justify-center rounded-lg border border-dashed bg-card/50 text-center"><FileText className="mb-3 size-6 text-muted-foreground" /><p className="text-sm font-medium">选择一个文案文件</p><p className="mt-1 text-xs text-muted-foreground">从左侧列表选择后查看和编辑内容。</p></div>}
      </div>
    </div>
  </section>
}
