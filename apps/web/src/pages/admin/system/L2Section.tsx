import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'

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
    <div>
      <h2 className="text-lg font-semibold">⑤ L2 文案（prompts / templates）</h2>
      <p className="text-sm text-muted-foreground">仅能编辑已有的 prompts/ 与 templates/ 文件，保存后约 5 秒热加载；不新增文件、不做知识治理。</p>
    </div>
    <Alert><AlertDescription>仅能编辑已有的 prompts/ 与 templates/ 文件，保存后约 5 秒热加载。</AlertDescription></Alert>
    <div className="grid gap-4 md:grid-cols-[240px_1fr]">
      <div className="space-y-1 max-h-[70vh] overflow-auto text-sm">
        {files.map(path => <button key={path} className={`block w-full text-left rounded px-2 py-1 hover:bg-muted ${l2path === path ? 'bg-mint' : ''}`}
          onClick={() => openL2(path)}>{path}</button>)}
      </div>
      <div className="space-y-2">
        {l2path ? <>
          <div className="flex items-center justify-between"><span className="font-mono text-sm">{l2path}</span><Button onClick={saveL2}>保存此文件</Button></div>
          <Textarea className="font-mono text-xs min-h-[60vh]" value={l2content} onChange={e => setL2content(e.target.value)} />
        </> : <p className="text-sm text-muted-foreground">选择左侧文件。</p>}
      </div>
    </div>
  </section>
}
