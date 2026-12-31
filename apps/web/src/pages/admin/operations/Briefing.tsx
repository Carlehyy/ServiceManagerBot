import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Ellipsis } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ProblemAnalysis } from './ProblemAnalysis'
import { Spinner } from '@/components/ui/spinner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Choice, root, time, type Overview } from './shared'
import type { Insight } from '../../../../../smbot/src/operations/contract'

export function highlights(items: Insight[], all: boolean) {
  const active = items.filter((i) => i.state === '待决定' || i.urgent)
  const regular = active.filter((i) => !i.urgent)
  return {
    active: active.filter((i) => i.urgent || all || regular.indexOf(i) < 3),
    more: Math.max(0, regular.length - 3),
    watching: items.filter((i) => !i.urgent && (i.state === '已采纳' || i.since)),
    hidden: items.filter((i) => i.state === '不适用' || i.state === '已暂缓'),
  }
}

type Events = {
  decide: (i: Insight, action: string, reason?: string) => void
  busy: string
  inspect: (id: string) => void
  issue: (id: string) => void
}
function Recommendation({
  item: i,
  decide,
  inspect,
  issue,
  busy,
  days,
  reload,
  expanded,
  expand,
}: Events & {
  item: Insight
  days: number
  reload: () => void
  expanded: boolean
  expand: (v: boolean) => void
}) {
  const anchor = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (expanded) anchor.current?.scrollIntoView({ block: 'nearest' })
  }, [expanded, i.state])
  const waiting = busy === i.id
  const rejected = ['已暂缓', '不适用'].includes(i.state)
  const reason = i.state === '待决定' ? i.priority : i.state
  return (
    <FramePanel className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
      <div ref={anchor} className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={
              i.urgent
                ? 'destructive-light'
                : i.state === '待决定' && i.dimension === '质量'
                  ? 'warning-light'
                  : 'outline'
            }
          >
            {reason}
          </Badge>
          {i.model && <Badge variant="success-light">AI 综合分析</Badge>}
          {!!i.scopes && i.scopes > 1 && (
            <span className="text-xs text-muted-foreground">合并 {i.scopes} 组同类问题</span>
          )}
          <span className="text-xs text-muted-foreground">
            {i.source} · {i.dimension} · {i.recurring ? '共性问题' : '观察线索'} · {time(i.latest)}
          </span>
        </div>
        <h3 className="font-semibold tracking-tight">{i.title}</h3>
        <p className="text-muted-foreground">
          {i.since || i.state === '已采纳' ? '近 28 天 · ' : ''}
          {i.comparison}
          {rejected && i.reason && '已标记为' + i.reason + '。'}
        </p>
      </div>
      {i.effect && <p className="font-medium">{i.effect}</p>}
      {!rejected && (!i.since || i.urgent || expanded) && (
        <>
          <p>{i.analysis}</p>
          <p>
            <span className="font-semibold">建议改法　</span>
            {i.action}
          </p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-1 sm:gap-2">
        <Button
          type="button"
          size="sm"
          variant={expanded || rejected ? 'outline' : 'default'}
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          {expanded
            ? '收起'
            : i.accepted
              ? '任务书与验证'
              : rejected
                ? '根因与证据'
                : '根因与证据 · Codex 方案'}
          {expanded ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
        </Button>
        {rejected ? (
          <Button type="button" size="sm" variant="ghost" disabled={!!busy} onClick={() => decide(i, '恢复')}>
            恢复
          </Button>
        ) : (
          !i.since && (
            <>
              {i.state === '待决定' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!!busy}
                  onClick={() => decide(i, '采纳')}
                >
                  {waiting && <Spinner aria-hidden />}采纳
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={'更多操作，' + i.title}
                    disabled={!!busy}
                  >
                    <Ellipsis aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => decide(i, '确认生效')}>手动登记生效时间</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => decide(i, '暂缓')}>暂缓 7 天</DropdownMenuItem>
                  {i.state === '已采纳' && (
                    <DropdownMenuItem onSelect={() => decide(i, '恢复')}>撤销采纳</DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>不适用</DropdownMenuLabel>
                  {['符合预期', '主动调整', '已有方案', '暂不需要'].map((r) => (
                    <DropdownMenuItem key={r} onSelect={() => decide(i, '不适用', r)}>
                      {r}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )
        )}
      </div>
      {expanded && (
        <div className="flex flex-col gap-3">
          <p>
            <span className="font-medium">验收方法　</span>
            {i.test}
          </p>
          <span className="text-muted-foreground">
            {i.id} · {i.model ? 'AI 综合分析' : '本地综合分析'}
            {i.since ? ' · ' + i.version + ' · ' + time(i.since) + ' 起观察' : ' · 关联版本生效后自动观察'}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {i.issue && (
              <Button type="button" size="sm" variant="outline" onClick={() => issue(i.issue!)}>
                关联事项
              </Button>
            )}
          </div>
          <ProblemAnalysis
            key={i.revision + '-' + days}
            item={i}
            days={days}
            inspect={inspect}
            reload={reload}
            busy={!!busy}
          />
        </div>
      )}
    </FramePanel>
  )
}

export function Briefing({
  data,
  inspect,
  issue,
  reload,
  settings,
  visible,
}: {
  data: Overview
  inspect: Events['inspect']
  issue: Events['issue']
  reload: () => void
  settings: () => void
  visible: boolean
}) {
  const { brief, analysis: a } = data
  const auto = a.automation
  const [all, setAll] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [busy, setBusy] = useState('')
  const [open, setOpen] = useState('')
  const [filter, setFilter] = useState('全部建议')
  const [source, setSource] = useState('全部来源')
  const selected = brief.items.filter(
    (i) =>
      (source === '全部来源' || i.source === source) &&
      (filter === '全部建议' ||
        (filter === 'AI 综合分析'
          ? i.model
          : filter === '共性问题'
            ? i.recurring
            : filter === '改进跟踪'
              ? i.accepted
              : i.urgent)),
  )
  const sections = highlights(selected, all)
  const seen = useRef(new Set<string>())
  const notices = brief.items.flatMap((i) => (i.alert ? [i.alert] : []))
  if (auto.alert) notices.push(auto.alert)
  useEffect(() => {
    if (!visible || data.days !== 7) return
    const read = () => {
      if (document.visibilityState !== 'visible') return
      const alerts = notices.filter((v) => !seen.current.has(v))
      if (!alerts.length) return
      alerts.forEach((v) => seen.current.add(v))
      void api('POST', root + '/advice', { action: '已读', alerts })
        .then(() => {
          window.dispatchEvent(new Event('operations-changed'))
        })
        .catch(() => alerts.forEach((v) => seen.current.delete(v)))
    }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [data, visible, all])
  const decide: Events['decide'] = async (i, action, reason) => {
    setBusy(i.id)
    try {
      await api('POST', root + '/advice', { id: i.id, revision: i.revision, days: data.days, action, reason })
      if (action === '采纳' || action === '确认生效') {
        setOpen(i.id)
        setFilter('全部建议')
      }
      window.dispatchEvent(new Event('operations-changed'))
      toast.success(
        action === '确认生效'
          ? '已开始观察后续同类任务'
          : action === '采纳'
            ? '已采纳，等待关联版本生效'
            : '已更新建议',
      )
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy('')
      reload()
    }
  }
  const render = (item: Insight) => (
    <Recommendation
      key={item.id}
      days={data.days}
      expanded={open === item.id}
      expand={(v) => setOpen(v ? item.id : '')}
      {...{ item, decide, busy, inspect, issue, reload }}
    />
  )
  const limit = brief.partial
    ? '部分记录不可用'
    : a.unavailable
      ? '所选模型不可用'
      : a.paused
        ? 'AI 分析已暂停'
        : a.error || a.failed || a.failure
          ? '部分分析未完成'
          : a.model && a.used >= a.limit
            ? '今日 AI 额度已用完'
            : ''
  const limited = !!limit
  const empty =
    limited && !data.samples.length
      ? '暂时没有可分析的任务记录'
      : !data.samples.length
        ? '等待第一条任务记录'
        : !brief.readyAt
          ? '首次分析中'
          : limited
            ? '当前可分析范围内暂无新建议'
            : a.pending && a.model
              ? '其余案例正在排队分析'
              : '暂未发现值得新增的改进'
  return (
    <div className="grid min-w-0 gap-4">
      {auto.warning && (
        <Alert variant="warning">
          <AlertTitle>自动分析需要关注</AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center gap-2">
              {auto.warning}
              <Button type="button" size="sm" variant="outline" onClick={settings}>
                查看分析设置
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      {!!brief.items.length && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Choice
            label="建议范围"
            options={['全部建议', 'AI 综合分析', '共性问题', '优先处理', '改进跟踪']}
            value={filter}
            change={setFilter}
          />
          <Choice
            label="建议来源"
            options={['全部来源', '超级助理', '数字员工', '事件中枢']}
            value={source}
            change={setSource}
          />
          <span className="text-xs text-muted-foreground tabular-nums">
            当前 {selected.length} 项 · AI 综合 {selected.filter((i) => i.model).length} 项
          </span>
        </div>
      )}
      <Frame spacing="sm" className="min-w-0">
        <FrameHeader>
          <FrameTitle role="heading" aria-level={2}>
            {sections.active.length ? '优先建议' : '近期分析'}
          </FrameTitle>
          <FrameDescription>
            {a.model && (
              <span className="block">
                {a.paused ? 'AI 分析已暂停' : auto.groupLimit ? '跨案例 AI · ' + auto.status : auto.status}
                {auto.groupLimit > 0 &&
                  ' · 今日完成 ' + auto.completed + ' 组，模型建议合并 ' + auto.confirmed + ' 组'}
                {auto.lastGroup ? ' · 最近综合成功 ' + time(auto.lastGroup) : ''}
              </span>
            )}
            {brief.readyAt ? '最近扫描 ' + time(brief.readyAt) + ' · ' : ''}
            业务候选 {brief.total} 条 · 纳入 {brief.covered} 条（已做单案分析 {brief.analyzed} 条） · 共性问题 {brief.items.filter(i=>i.recurring).length} 项
            <span className="block">
              已分开统计 · 明确测试与验收 {brief.separated} 条 · 来源待核 {brief.uncertain} 条
              {brief.concealed > 0 && ' · 遮盖 ' + brief.concealed + ' 条'}
              {brief.inactive > 0 && ' · 等待、取消、已停止或替代 ' + brief.inactive + ' 条'}
            </span>
            {a.groups && <span className="block">当前证据下 AI 已综合 {brief.evaluated} 组，其中 {brief.rejected} 组不支持合并</span>}
            {brief.firstAt && brief.lastAt && <span className="block">纳入记录时间 {time(brief.firstAt)} 至 {time(brief.lastAt)}</span>}
            {notices.length > 0 ? ' · ' + notices.length + ' 项重要变化' : ''}
            {a.model && a.pending > 0 && ' · 单案排队 ' + a.pending + ' 条'}
            {!auto.warning && limited ? ' · ' + limit : !a.model && !a.unavailable ? ' · 本地分析' : ''}
          </FrameDescription>
        </FrameHeader>
        {!sections.active.length && (
          <FramePanel className="flex flex-col items-start gap-2">
            <p role="status">
              {!selected.length && brief.items.length
                ? '没有符合筛选条件的建议'
                : sections.watching.length
                  ? '已采纳的建议见下方改进跟踪'
                  : empty}
            </p>
            {!auto.warning && (!a.model || a.paused || a.failed > 0) && (
              <Button type="button" variant="outline" size="sm" onClick={settings}>
                {!a.model ? '启用 AI 分析' : '查看分析设置'}
              </Button>
            )}
          </FramePanel>
        )}
        {sections.active.map(render)}
        {sections.more > 0 && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setAll(!all)}>
            {all ? '只看优先建议' : '另有 ' + sections.more + ' 项建议'}
          </Button>
        )}
      </Frame>
      {!!sections.watching.length && (
        <Frame spacing="sm" className="min-w-0">
          <FrameHeader>
            <FrameTitle role="heading" aria-level={2}>
              改进跟踪
            </FrameTitle>
          </FrameHeader>
          {sections.watching.map(render)}
        </Frame>
      )}
      {!!sections.hidden.length && (
        <Frame spacing="sm" className="min-w-0">
          <FrameHeader>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="self-start"
              aria-expanded={hidden}
              onClick={() => setHidden(!hidden)}
            >
              暂缓与不适用 · {sections.hidden.length}
              <ChevronDown aria-hidden />
            </Button>
          </FrameHeader>
          {hidden && sections.hidden.map(render)}
        </Frame>
      )}
    </div>
  )
}
