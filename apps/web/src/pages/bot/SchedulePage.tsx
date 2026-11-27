import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

export function BotSchedulePage() {
  const [text, setText] = useState('')
  const [orig, setOrig] = useState('')
  const [state, setState] = useState<any>(null)
  const [note, setNote] = useState('')
  const [userTasks, setUserTasks] = useState(false)
  const [loading, setLoading] = useState(true)
  const load = () => botApi<any>('GET', '/schedule').then(d => {
    const pretty = JSON.stringify(d.tasks || {}, null, 2)
    setText(pretty); setOrig(pretty)
    setState(d.state); setNote(d.note || ''); setUserTasks(!!d.userTasksPresent)
  }).catch((e: any) => toast.error(e.message)).finally(() => setLoading(false))
  useEffect(() => { load() }, [])
  const save = async () => {
    let tasks: any
    try { tasks = JSON.parse(text) } catch { toast.error('tasks.json 不是合法 JSON'); return }
    try {
      const r = await botApi<any>('PUT', '/schedule', { tasks })
      toast.success(r.message || '已保存')
      await load()
    } catch (e: any) { toast.error(e.message) }
  }
  const stateTasks = (state && state.tasks && typeof state.tasks === 'object') ? state.tasks : {}
  if (loading) return <Skeleton className="h-64" />
  return <>
    <PageHead title="调度任务" desc="编辑系统任务 tasks.json。运行状态只读。"
      right={<Button onClick={save} disabled={text === orig}>保存 tasks.json</Button>} />
    {note && <Alert className="mb-4"><AlertDescription>{note}{userTasks ? ' 检测到 tasks_user.json（本期不编辑）。' : ''}</AlertDescription></Alert>}
    <div className="grid gap-6 lg:grid-cols-2">
      <div>
        <h2 className="text-lg mb-2">tasks.json</h2>
        <Textarea className="min-h-[55vh] font-mono text-xs" value={text} onChange={e => setText(e.target.value)} />
      </div>
      <div className="space-y-3">
        <h2 className="text-lg">运行状态</h2>
        {Object.keys(stateTasks).length === 0 && <p className="text-sm text-muted-foreground">暂无 scheduler_state 记录。</p>}
        {Object.entries(stateTasks).map(([id, st]: [string, any]) => (
          <Card key={id}><CardHeader className="py-3"><CardTitle className="text-base flex items-center gap-2">{id}<Badge variant="secondary">{st?.status || st?.last_status || '状态见详情'}</Badge></CardTitle></CardHeader>
            <CardContent><pre className="overflow-auto text-xs bg-code p-2 rounded">{JSON.stringify(st, null, 2)}</pre></CardContent>
          </Card>
        ))}
      </div>
    </div>
  </>
}
