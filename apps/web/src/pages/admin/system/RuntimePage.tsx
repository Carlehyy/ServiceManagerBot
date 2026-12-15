import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Play, Power, RotateCw, ChevronDown } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { SectionHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import { LOG_SOURCES, fmtUptime, isLogSource, type LogView, type RuntimeStatus, type StatusTone } from './runtimeSummary'

/** ⑥ 运行与日志（仅归位，自原「运行」页搬来）：进程 / 端口 / 日志 / PM2 控制。
 *  日志按后端 { ok, source, path, lines: string[] } 契约消费（不再读 content/missing）；PM2 边界维持：仅 smbot、必须确认。
 *  状态与日志的读取、PM2 确认对话框在这里统一实现，配置页侧栏（RuntimeSidebar）复用同一套，不新增接口与动作。 */

/** 深色日志面板：对齐设计稿的「运行与日志」卡片；两种主题下都保持深色。 */
export const LOG_PANEL_CLASS = 'rounded-2xl bg-surface-dark p-4 text-surface-dark-foreground shadow-lift sm:p-5'
/** 深色面板里的标签页：未选中为次级浅色，选中为亮色并保留红色下划线；键盘焦点环改为浅色以保证深底可见。 */
export const DARK_TAB_CLASS = 'text-surface-dark-muted hover:text-surface-dark-foreground/85 data-[state=active]:text-surface-dark-foreground focus-visible:border-surface-dark-foreground/60 focus-visible:ring-surface-dark-foreground/40'

/** 现有接口读取：GET /status、GET /logs?source=…&lines=200（与原「运行」页一致，不新增接口）。 */
export const fetchRuntimeStatus = () => botApi<RuntimeStatus>('GET', '/status')
export const fetchRuntimeLog = (source: string) => botApi<LogView>('GET', `/logs?source=${source}&lines=200`)

/** PM2 动作请求：仍为 POST /pm2 且必须带 confirm=true（后端缺省会拒绝）。 */
export const requestPm2Action = (action: Pm2Action) => botApi<any>('POST', '/pm2', { action, confirm: true })

const TONE_VARIANT: Record<StatusTone, 'default' | 'warning' | 'destructive' | 'secondary'> = {
  success: 'default', warning: 'warning', destructive: 'destructive', neutral: 'secondary',
}

/** 状态徽标：色调来自 runtimeSummary 的纯函数，配色沿用共享 Badge 的语义变体。 */
export function StatusBadge({ tone, label, className }: { tone: StatusTone; label: string; className?: string }) {
  return <Badge variant={TONE_VARIANT[tone]} className={className}>{label}</Badge>
}

/** PM2 动作类型：仅三个既有动作。 */
export type Pm2Action = 'start' | 'stop' | 'restart'

/** PM2 控制：仅 start / stop / restart 三个既有动作，必须经确认对话框；接口仍为 POST /pm2（confirm=true）。 */
export function usePm2Control({ onDone }: { onDone: () => Promise<unknown> | unknown }) {
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<Pm2Action | null>(null)
  const run = async (action: Pm2Action) => {
    setBusy(true)
    try {
      const r = await requestPm2Action(action)
      if (r.ok) toast.success(`服务经理Bot 已${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}`)
      else toast.error(r.error || 'PM2 操作失败')
      await onDone()
    } catch (e: any) { toast.error(e.message) }
    finally { setBusy(false); setConfirm(null) }
  }
  return { busy, confirm, ask: setConfirm, cancel: () => setConfirm(null), run }
}
export type Pm2Control = ReturnType<typeof usePm2Control>

/** 原有的 PM2 确认对话框（文案与边界说明不变）。 */
export function Pm2ConfirmDialog({ control }: { control: Pm2Control }) {
  const { busy, confirm, cancel, run } = control
  return <AlertDialog open={!!confirm} onOpenChange={o => { if (!o) cancel() }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>确认{confirm === 'restart' ? '重启' : confirm === 'stop' ? '停止' : '启动'}服务经理Bot？</AlertDialogTitle>
        <AlertDialogDescription>
          此操作只作用于服务经理Bot 的 PM2 进程（smbot），不会操作现网 Python 进程 weitsmbot，也不会操作 paging-collector、dns-watchdog 等其它进程。
          停止或重启可能导致 WeLink 网关（端口 4080）短暂中断；重启后 Bot 通常会自动拉起网关并重新认证。请确认当前可以中断。
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant={confirm === 'stop' ? 'destructive-solid' : 'default'} disabled={busy} onClick={e => { e.preventDefault(); if (confirm) run(confirm) }}>
          {busy && <Spinner data-icon="inline-start" />}{busy ? '执行中…' : '确认执行'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}

/** 侧栏用的 PM2 操作按钮组：三个既有动作，沿用原确认对话框。 */
export function Pm2Buttons({ control, className }: { control: Pm2Control; className?: string }) {
  return <div className={cn('grid grid-cols-2 gap-2', className)}>
    <Button className="w-full" variant="outline" disabled={control.busy} onClick={() => control.ask('restart')}><RotateCw data-icon="inline-start" />重启服务</Button>
    <Button className="w-full" variant="destructive" disabled={control.busy} onClick={() => control.ask('stop')}><Power data-icon="inline-start" />停止服务</Button>
    <Button className="col-span-2 w-full" variant="secondary" disabled={control.busy} onClick={() => control.ask('start')}><Play data-icon="inline-start" />启动</Button>
  </div>
}

/** 运行状态三卡（身份 / 端口 / 服务进程）与调度器任务行；内容与文案沿用原「运行」页。 */
export function RuntimeOverview({ st, control }: { st: RuntimeStatus; control: Pm2Control }) {
  const pm = st.pm2
  return <>
    <div className="grid gap-4 md:grid-cols-3">
      <Card>
        <CardHeader className="py-3"><CardTitle className="text-base">身份</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-1 text-sm">
          <div>显示名：{st.bot?.displayName || '—'}</div>
          <div>管理员：{st.bot?.adminAcct || '—'}</div>
          <div>公共账号：{st.bot?.selfSender || '—'}</div>
          <div>热加载：{st.bot?.hotReloadEnabled ? '已开启（约 5 秒）' : '已关闭，改配置需重启'}</div>
          <div className="text-xs text-muted-foreground">{st.time}</div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="py-3"><CardTitle className="text-base">端口（本机，只读探测）</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-1 text-sm">
          {Object.entries(st.ports || {}).map(([p, ok]) => (
            <div key={p} className="flex items-center gap-2">:{p} {ok ? <Badge>在听</Badge> : <Badge variant="destructive">未听</Badge>}</div>
          ))}
        </CardContent>
      </Card>
      <Card className="border-0">
        <CardHeader className="py-3"><CardTitle className="text-base">服务进程 · smbot</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          {st.pm2Error && <p className="text-destructive">{st.pm2Error}</p>}
          {pm ? <>
            <div>状态：<Badge variant={pm.status === 'online' ? 'default' : 'destructive'}>{pm.status}</Badge></div>
            <div>PID：{pm.pid ?? '—'}</div>
            <div>运行：{fmtUptime(pm.uptimeSec)} · 重启次数 {pm.restarts ?? '—'}</div>
          </> : <p className="text-muted-foreground">未取到进程信息</p>}
          <p className="text-xs leading-5 text-foreground">现网可能不在 PM2 中运行（例如直接以 node dist/smbot/index.js 启动）；上方探测失败原因如实展示，不假设进程一定在 PM2 里。</p>
          <div className="mt-3 flex flex-wrap gap-2 border-t border-destructive/15 pt-3">
            <Button size="sm" variant="secondary" disabled={control.busy} onClick={() => control.ask('start')}>启动</Button>
            <Button size="sm" variant="secondary" disabled={control.busy} onClick={() => control.ask('restart')}>重启服务</Button>
            <Button size="sm" variant="destructive" disabled={control.busy} onClick={() => control.ask('stop')}>停止服务</Button>
          </div>
        </CardContent>
      </Card>
    </div>

  </>
}

/** 完整日志面板：6 个既有日志源切换 + 原始日志行（最近 200 行）。 */
export function RuntimeLogPanel({ log, source, onSource }: { log: LogView | null; source: string; onSource: (source: string) => void }) {
  return <section className={LOG_PANEL_CLASS}>
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <h3 className="text-base font-bold text-surface-dark-foreground">日志（最近 200 行）</h3>
      {log?.ok && <p className="min-w-0 break-all font-mono text-xs leading-5 text-surface-dark-muted">{log.path}（{log.lines.length} 行）</p>}
    </div>
    <Tabs value={source} onValueChange={onSource} className="mt-3">
      <TabsList variant="line" className="max-w-full">{LOG_SOURCES.map(l => <TabsTrigger key={l.id} value={l.id} className={DARK_TAB_CLASS}>{l.label}</TabsTrigger>)}</TabsList>
    </Tabs>
    <pre className="mt-2 max-h-[60vh] min-h-[40vh] overflow-auto overscroll-contain whitespace-pre-wrap text-xs leading-6 text-surface-dark-foreground/85">{
      log == null
        ? '（加载中…）'
        : log.ok === false
          ? `（无法读取：${log.error || '未知错误'}${log.sources?.length ? '；可用源：' + log.sources.join('、') : ''}）`
          : log.lines.length
            ? log.lines.join('\n')
            : '（空）'
    }</pre>
  </section>
}

export function RuntimeSection({ initialSource = 'pm-out' }: { initialSource?: string }) {
  const [st, setSt] = useState<RuntimeStatus | null>(null)
  const [logSrc, setLogSrc] = useState(isLogSource(initialSource) ? initialSource : 'pm-out')
  const [log, setLog] = useState<LogView | null>(null)

  const loadStatus = () => fetchRuntimeStatus().then(setSt).catch((e: any) => toast.error(e.message))
  const loadLog = (src: string = logSrc) => fetchRuntimeLog(src).then(setLog).catch((e: any) => toast.error(e.message))
  useEffect(() => { loadStatus(); loadLog(initialSource) }, [])
  useEffect(() => { loadLog(logSrc) }, [logSrc])

  const pm2 = usePm2Control({ onDone: async () => { await loadStatus(); await loadLog() } })

  if (!st) return <Skeleton className="h-64 rounded-2xl" />
  return <section className="flex flex-col gap-5">
    <SectionHead title="运行状态与日志" action={<Badge variant="secondary">端口只读探测</Badge>} />
    <Collapsible className="group rounded-xl border border-border/80 bg-card px-4 py-3 text-xs text-muted-foreground">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" className="h-auto w-full justify-between gap-2 p-0 text-xs font-medium text-foreground hover:bg-transparent">
          进程操作边界
          <ChevronDown aria-hidden data-icon="inline-end" className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-3 border-t pt-3 leading-5"><p>{st.pm2Note} 不会列出或操作其它 PM2 应用。</p></CollapsibleContent>
    </Collapsible>
    <RuntimeOverview st={st} control={pm2} />
    <RuntimeLogPanel log={log} source={logSrc} onSource={v => setLogSrc(isLogSource(v) ? v : 'pm-out')} />
    <Pm2ConfirmDialog control={pm2} />
  </section>
}
