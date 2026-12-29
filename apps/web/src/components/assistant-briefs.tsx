import { useEffect, useState } from 'react'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { QueryState } from '@/pages/admin/smart-routing/LiveList'
import type { BriefView } from '../../../smbot/src/personal-assistant/briefs'

type Period = 'morning' | 'evening'
const labels = { morning: '晨报', evening: '晚报' }
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function AssistantBriefs({ username, back, open, navigate, ask, initial }: {
  initial?: { day: string; period: Period }
  username: string; back?: () => void; open: (id: string) => void; navigate: () => void; ask?: (text: string) => void
}) {
  const [view, setView] = useState<BriefView>()
  const [period, setPeriod] = useState<Period>('morning')
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load(day?: string, change?: object, show?: Period, signal?: AbortSignal) {
    setBusy(true)
    setError('')
    try {
      const next = await api<BriefView>('POST', '/api/personal-assistant', { username, action: 'briefs', day, change }, { signal })
      if (signal?.aborted) return
      setView(next)
      setPeriod(show ?? (next.evening || (!next.morning && !next.canPlan) ? 'evening' : 'morning'))
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : '请稍后重试')
    } finally { if (!signal?.aborted) setBusy(false) }
  }
  useEffect(() => {
    const controller = new AbortController()
    void load(initial?.day, undefined, initial?.period, controller.signal)
    return () => controller.abort()
  }, [username, initial?.day, initial?.period])
  const refresh = () => void load(view?.day, undefined, view && period)
  const report = view?.[period]
  const evening = period === 'evening'
  const settings = (field: 'automatic' | 'mine', value: boolean) => {
    if (!view) return
    void load(view.day, { action: 'settings', revision: view.revision, automatic: view.automatic, mine: view.mine, [field]: value }, period)
  }
  return <section aria-label="工作简报" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1">
    <div className={'flex flex-wrap items-center gap-2 ' + (back ? 'justify-between' : 'justify-end')}>
      {back && <Button type="button" size="sm" variant="ghost" onClick={back}><ArrowLeft data-icon="inline-start" />返回工作事项</Button>}
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={refresh}>
        <RefreshCw data-icon="inline-start" />刷新简报
      </Button>
    </div>
    {!view || error ? <QueryState error={error} label="工作简报" retry={refresh} /> : <>
      <Frame dense>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          {back && <FrameTitle>工作简报</FrameTitle>}
          {!!view.dates.length && <Button type="button" size="sm" variant="ghost" aria-expanded={expanded}
            onClick={() => setExpanded(v => !v)}>{expanded ? '收起设置' : '简报设置'}</Button>}
          <Select disabled={busy} value={view.day} onValueChange={day => void load(day)}>
            <SelectTrigger size="sm" aria-label="简报日期"><SelectValue /></SelectTrigger>
            <SelectContent>
              {[...new Set([view.today, ...view.dates])].map(day => <SelectItem key={day} value={day}>{view.today === day ? '今天 · ' : ''}{day}</SelectItem>)}
            </SelectContent>
          </Select>
        </FrameHeader>
        {(expanded || !view.dates.length) && <FramePanel className="flex flex-col gap-3">
          <Label className="flex items-center justify-between gap-2">工作日自动生成
            <Switch size="sm" checked={view.automatic} disabled={busy} onCheckedChange={v => settings('automatic', v)} />
          </Label>
          <Label className="flex items-center justify-between gap-2">纳入我的项目任务
            <Switch size="sm" checked={view.mine} disabled={busy} onCheckedChange={v => settings('mine', v)} />
          </Label>
          <p className="text-xs text-muted-foreground">周一至周五 09:00 晨报、18:00 晚报（北京时间）。默认只看工作事项和已关联任务。新增来源从下期起生效。</p>
        </FramePanel>}
      </Frame>
      <Frame dense>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            {(['morning', 'evening'] as const).map(k => <Button type="button" key={k} size="sm" variant={k === period ? 'secondary' : 'ghost'}
              aria-pressed={k === period} disabled={busy} onClick={() => setPeriod(k)}>{labels[k]}</Button>)}
          </div>
          {report && <span className="text-xs text-muted-foreground">{clock.format(report.at)} 保存</span>}
        </FrameHeader>
        {!report ? <FramePanel className="flex flex-col items-start gap-2">
          <p>{!evening && !view.canPlan ? '当天没有晨报，晚报只列实际结果。' : '尚未保存' + labels[period]}</p>
          {view.day === view.today && (evening || view.canPlan) && <>
            <p className="text-muted-foreground">{evening ? '按此刻的进度结算，保存后今天的晚报不再更新。' : '用此刻的事项作为晚报对照，保存后不再改写。'}</p>
            <Button type="button" size="sm" disabled={busy} onClick={() => void load(view.day,
              { action: 'save', day: view.day, kind: period, revision: view.revision }, period)}>保存{labels[period]}</Button>
          </>}
        </FramePanel> : <>
          <FramePanel className="flex flex-col items-start gap-2">
            <FrameTitle>{evening ? view.morning ? '计划与实际' : '实际结果 · 当天无晨报' : '当日计划'} · {report.rows.length} 项</FrameTitle>
            {!report.rows.length && !view.hidden && <p>保存时没有可列出的工作。</p>}
            {report.truncated && <p>仅保留优先级靠前的 200 项。</p>}
            {view.hidden && <p>部分记录已过期或不可查看。</p>}
            {!!report.rows.length && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => {
              if (!ask) return toast.info('请先选择模型，处理完当前对话和草稿后再试')
              ask('请解读 ' + view.day + ' 的' + labels[period] + (evening
                ? view.morning ? '，核对实际结果和明日建议，哪些仍待确认？' : '，当天没有晨报，只说明保存时的事实，不做建议。'
                : '，按当时记录优先处理什么？'))
            }}>请助理解读</Button>}
          </FramePanel>
          {report.rows.map(({ task, items, group, next, before, changed }) => <FramePanel key={task?.taskId ?? items[0].id} className="flex min-w-0 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{group}</Badge>
              {changed && <Badge variant="secondary">保存后有更新</Badge>}
              {task && <Badge variant={task.blocked ? 'warning-light' : 'secondary'}>
                {task.cancelled ? '已取消' : (task.blocked ? '受阻 · ' : '') + (before ? before.progress + '% → ' : '') + task.progress + '%'}
              </Badge>}
            </div>
            {task && <>
              <span className="break-all font-medium">{task.project} · {task.title}</span>
              <span className="text-muted-foreground">{task.assignee} · {before && before.due !== task.due ? (before.due || '待排期') + ' → ' : ''}{task.due || '待排期'}</span>
              {task.reason && <p className="break-all">{task.reason}</p>}
              {task.latest && task.latest !== task.reason && <p className="break-all">{before ? task.latest.replace(/^\d+% → \d+% · /, '') : task.latest}</p>}
              <Button type="button" size="sm" variant="outline" asChild className="self-start">
                <a href={`/todo#projects/${task.projectId}/${task.taskId}`} onClick={navigate}>查看项目任务</a>
              </Button>
            </>}
            {items.map(i => <div key={i.id} className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all font-medium">{i.title}</span>
                <Badge variant={i.state === '等我决定' ? 'warning-light' : 'outline'}>{i.state === '等我决定' ? '当时待决' : i.state}</Badge>
                <Button type="button" size="sm" variant="ghost" onClick={() => open(i.id)}>{i.state === '等我决定' ? '查看最新进展' : '进展'}</Button>
              </div>
              {i.answer && <p className="break-all">我的决定 · {i.answer}</p>}
              {i.result && <p className="line-clamp-3 break-all text-muted-foreground">{i.result}</p>}
            </div>)}
            {!changed && next && (!evening || view.morning) && <p className="font-medium">{evening ? '明日建议' : '下一步'} · {next}</p>}
          </FramePanel>)}
        </>}
      </Frame>
    </>}
  </section>
}
