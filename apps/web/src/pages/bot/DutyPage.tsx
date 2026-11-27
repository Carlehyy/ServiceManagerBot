import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'

type Week = { start: string; duty: string[] }

const DAYS = ['一', '二', '三', '四', '五', '六', '日']

export function BotDutyPage() {
  const [weeks, setWeeks] = useState<Week[]>([])
  const [rawExtra, setRawExtra] = useState<Record<string, any>>({})
  const [loading, setLoading] = useState(true)
  const load = () => botApi<any>('GET', '/duty').then(d => {
    const duty = d.duty || {}
    const w = Array.isArray(duty.weeks) ? duty.weeks.map((x: any) => ({
      start: String(x.start || ''),
      duty: Array.isArray(x.duty) ? x.duty.map((i: any) => String(i)) : [],
    })) : []
    const rest = { ...duty }
    delete rest.weeks
    setWeeks(w)
    setRawExtra(rest)
  }).catch((e: any) => toast.error(e.message)).finally(() => setLoading(false))
  useEffect(() => { load() }, [])
  const save = async () => {
    try {
      await botApi('PUT', '/duty', { duty: { ...rawExtra, weeks } })
      toast.success('值班表已保存')
      await load()
    } catch (e: any) { toast.error(e.message) }
  }
  const addWeek = () => setWeeks(w => [...w, { start: '', duty: ['', '', '', '', '', '', ''] }])
  const removeWeek = (i: number) => setWeeks(w => w.filter((_, j) => j !== i))
  if (loading) return <Skeleton className="h-64" />
  return <>
    <PageHead title="值班表" desc="编辑 duty.json。每周一行，start 为该周起始日，7 列对应周一至周日。"
      right={<div className="flex gap-2"><Button variant="outline" onClick={addWeek}>新增一周</Button><Button onClick={save}>保存</Button></div>} />
    <Alert className="mb-4"><AlertDescription>保存后由值班提醒等逻辑读取；若未开启 duty_reminder_enabled，仅更新文件不会发群提醒。</AlertDescription></Alert>
    <div className="space-y-4">
      {weeks.map((w, i) => <Card key={i}><CardContent className="py-4 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div><Label>周起始日</Label><Input type="date" value={w.start} onChange={e => setWeeks(all => all.map((x, j) => j === i ? { ...x, start: e.target.value } : x))} /></div>
          <Button variant="outline" onClick={() => removeWeek(i)}>删除这周</Button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-7 gap-2">
          {DAYS.map((d, di) => <div key={d}>
            <Label>周{d}</Label>
            <Input value={w.duty[di] || ''} onChange={e => setWeeks(all => all.map((x, j) => {
              if (j !== i) return x
              const duty = [...x.duty]
              while (duty.length < 7) duty.push('')
              duty[di] = e.target.value
              return { ...x, duty }
            }))} />
          </div>)}
        </div>
      </CardContent></Card>)}
    </div>
  </>
}
