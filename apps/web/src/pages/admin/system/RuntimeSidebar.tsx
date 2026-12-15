import { useEffect, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { DARK_TAB_CLASS, LOG_PANEL_CLASS, Pm2Buttons, Pm2ConfirmDialog, StatusBadge, fetchRuntimeLog, fetchRuntimeStatus, usePm2Control, type Pm2Control } from './RuntimePage'
import { LOG_SUMMARY_SOURCES, fmtUptimeClock, parseLogLine, serviceProcessText, serviceStatus, summarizePorts, tailLines, type LogView, type LogLevel, type RuntimeStatus } from './runtimeSummary'

/**
 * 配置页侧栏：运行状态 + 日志摘要（设计稿右侧两栏）。
 * 内容全部取自现有接口 GET /status 与 GET /logs，不新增接口、不造数据；缺失时显示空态。
 * PM2 操作沿用原有确认对话框与三个既有动作（见 RuntimePage）。
 */

/** 侧栏日志摘要展示的行数（取最后几行，最新在底部）。 */
const SUMMARY_LINES = 6

const LEVEL_CLASS: Record<LogLevel, string> = { info: 'text-cold', warn: 'text-warm', error: 'text-primary', other: '' }

/** 运行状态卡：服务进程 / 运行时长 / 端口 + PM2 操作。st 与 error 都为空表示读取中。 */
export function RuntimeStatusCard({ st, error, control, onRetry }: {
  st: RuntimeStatus | null; error?: string | null; control: Pm2Control; onRetry?: () => void
}) {
  const pm = st?.pm2 ?? null
  const status = serviceStatus(pm)
  const processText = serviceProcessText(pm)
  const ports = summarizePorts(st?.ports)
  return <Card>
    <CardContent>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-bold leading-6">运行状态</h2>
        <StatusBadge tone={status.tone} label={status.label} />
      </div>
      {st ? <dl className="mt-5 flex flex-col gap-4">
        <div>
          <dt className="text-xs text-muted-foreground">服务进程</dt>
          <dd className={cn('mt-1 break-all text-sm font-medium', !processText && 'font-normal text-muted-foreground')}>
            {processText ?? st.pm2Error ?? '未取到进程信息'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">运行时长</dt>
          <dd className="mt-1 text-sm font-medium font-numeric">{fmtUptimeClock(pm?.uptimeSec) ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{ports ? `端口 ${ports.label}` : '端口'}</dt>
          <dd className="mt-1.5">{ports
            ? <StatusBadge tone={ports.badge.tone} label={ports.badge.label} />
            : <span className="text-sm text-muted-foreground">暂无端口探测结果</span>}</dd>
        </div>
      </dl> : error ? <div className="mt-5 rounded-lg bg-destructive/5 px-3 py-2.5 text-xs leading-5 text-destructive">
        <p>状态读取失败：{error}</p>
        {onRetry && <Button variant="outline" size="sm" className="mt-2" onClick={onRetry}>重试</Button>}
      </div> : <Skeleton className="mt-5 h-28 w-full" />}
      {/* 已有状态但刷新失败（例如刚重启服务）：保留上次结果并如实提示。 */}
      {st && error && <p className="mt-3 text-xs leading-5 text-destructive">刷新失败：{error}</p>}
      {/* 状态读取完成前不可操作，与原「运行与日志」页一致。 */}
      <Pm2Buttons control={{ ...control, busy: control.busy || !st }} className="mt-5" />
    </CardContent>
  </Card>
}

/** 日志摘要卡（深色）：三个既有日志源切换 + 最后几行 + 查看完整日志。log 为空且无 error 表示读取中。 */
export function LogSummaryCard({ log, error, source, onSource, onOpenLogs }: {
  log: LogView | null; error?: string | null; source: string; onSource: (source: string) => void; onOpenLogs: (source: string) => void
}) {
  const views = log?.ok ? tailLines(log.lines, SUMMARY_LINES).map(parseLogLine) : []
  const failText = error
    || (log && log.ok === false ? `${log.error || '未知错误'}${log.sources?.length ? '；可用源：' + log.sources.join('、') : ''}` : null)
  const badge = failText ? '无法读取' : log?.ok ? `最近 ${log.lines.length} 行` : '读取中'
  return <section className={LOG_PANEL_CLASS}>
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-base font-bold leading-6 text-surface-dark-foreground">运行与日志</h2>
      <Badge variant="secondary" className="border-transparent bg-surface-dark-chip text-surface-dark-muted">{badge}</Badge>
    </div>
    <Tabs value={source} onValueChange={onSource} className="mt-3 gap-3">
      <TabsList variant="line" className="max-w-full">
        {LOG_SUMMARY_SOURCES.map(s => <TabsTrigger key={s.id} value={s.id} className={DARK_TAB_CLASS}>{s.label}</TabsTrigger>)}
      </TabsList>
      <TabsContent value={source} className="min-h-[9.5rem] text-xs">
        {failText ? <p className="py-4 leading-5 text-surface-dark-foreground/70">无法读取：{failText}</p>
          : !log ? <Skeleton className="h-28 w-full bg-surface-dark-chip" />
            : views.length === 0 ? <p className="py-6 text-center text-surface-dark-muted">暂无日志</p>
              : <ul className="flex flex-col gap-1">
                {views.map((v, i) => <li key={`${i}-${v.time ?? ''}`} className="flex min-w-0 items-baseline gap-2 leading-5">
                  {v.time && <span className="shrink-0 font-numeric text-surface-dark-foreground/50">[{v.time}]</span>}
                  {v.level !== 'other' && <span className={cn('w-11 shrink-0 font-semibold', LEVEL_CLASS[v.level])}>{v.level.toUpperCase()}</span>}
                  <span className="min-w-0 truncate text-surface-dark-foreground/85" title={v.text}>{v.text}</span>
                </li>)}
              </ul>}
      </TabsContent>
    </Tabs>
    <Button variant="link" size="sm" className="mt-1 px-0 text-primary" onClick={() => onOpenLogs(source)}>查看完整日志<ArrowRight data-icon="inline-end" /></Button>
  </section>
}

export function RuntimeSidebar({ onOpenLogs }: { onOpenLogs: (source: string) => void }) {
  const [st, setSt] = useState<RuntimeStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [src, setSrc] = useState<string>(LOG_SUMMARY_SOURCES[0].id)
  const [log, setLog] = useState<LogView | null>(null)
  const [logError, setLogError] = useState<string | null>(null)

  const applyStatus = (d: RuntimeStatus) => { setSt(d); setStatusError(null) }
  const applyLog = (d: LogView) => { setLog(d); setLogError(null) }
  const errText = (e: unknown, fallback: string) => (e as { message?: string } | null)?.message || fallback

  const loadStatus = () => fetchRuntimeStatus().then(applyStatus).catch((e: unknown) => setStatusError(errText(e, '状态读取失败')))
  const loadLog = (source = src) => fetchRuntimeLog(source).then(applyLog).catch((e: unknown) => setLogError(errText(e, '日志读取失败')))

  useEffect(() => {
    let alive = true
    fetchRuntimeStatus()
      .then(d => { if (alive) applyStatus(d) })
      .catch((e: unknown) => { if (alive) setStatusError(errText(e, '状态读取失败')) })
    return () => { alive = false }
  }, [])

  // 切换日志源时先清空上一源的内容；已离开的源即使较晚返回也不写入，避免标签与行内容错位。
  useEffect(() => {
    let alive = true
    setLog(null); setLogError(null)
    fetchRuntimeLog(src)
      .then(d => { if (alive) applyLog(d) })
      .catch((e: unknown) => { if (alive) setLogError(errText(e, '日志读取失败')) })
    return () => { alive = false }
  }, [src])

  // PM2 动作完成后刷新状态与当前日志源（与「运行与日志」页一致）。
  const pm2 = usePm2Control({ onDone: async () => { await Promise.all([loadStatus(), loadLog()]) } })

  return <aside aria-label="运行状态与日志摘要" className="grid min-w-0 items-start gap-4 sm:gap-5 md:grid-cols-2 xl:grid-cols-1">
    <RuntimeStatusCard st={st} error={statusError} control={pm2} onRetry={loadStatus} />
    <LogSummaryCard log={log} error={logError} source={src} onSource={setSrc} onOpenLogs={onOpenLogs} />
    <Pm2ConfirmDialog control={pm2} />
  </aside>
}
