import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { SectionHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'

/** ⑥ 运行与日志（仅归位，自原「运行」页搬来）：进程 / 端口 / 日志 / PM2 控制。
 *  日志按后端 { ok, source, path, lines: string[] } 契约消费（不再读 content/missing）；PM2 边界维持：仅 smbot、必须确认。 */

const LOGS = [
  { id: 'pm-out', label: 'PM2 标准输出' },
  { id: 'pm-err', label: 'PM2 错误' },
  { id: 'data', label: '业务日志 data.log' },
  { id: 'config-audit', label: '配置审计' },
  { id: 'tool-audit', label: '工具审计' },
  { id: 'admin-audit', label: '后台审计' },
]

type LogView = { ok: true; source: string; path: string; lines: string[] } | { ok: false; error: string; sources?: string[] }

function fmtUptime(sec?: number | null) {
  if (sec == null) return '—'
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60)
  if (h > 24) return `${Math.floor(h / 24)} 天 ${h % 24} 小时`
  if (h) return `${h} 小时 ${m} 分`
  return `${m} 分`
}

export function RuntimeSection() {
  const [st, setSt] = useState<any>(null)
  const [logSrc, setLogSrc] = useState('pm-out')
  const [log, setLog] = useState<LogView | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<null | 'start' | 'stop' | 'restart'>(null)

  const loadStatus = () => botApi('GET', '/status').then(setSt).catch((e: any) => toast.error(e.message))
  const loadLog = (src = logSrc) => botApi<LogView>('GET', `/logs?source=${src}&lines=200`).then(setLog).catch((e: any) => toast.error(e.message))
  useEffect(() => { loadStatus(); loadLog('pm-out') }, [])
  useEffect(() => { loadLog(logSrc) }, [logSrc])

  const runPm2 = async (action: 'start' | 'stop' | 'restart') => {
    setBusy(true)
    try {
      const r = await botApi<any>('POST', '/pm2', { action, confirm: true })
      if (r.ok) toast.success(`服务经理Bot 已${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}`)
      else toast.error(r.error || 'PM2 操作失败')
      await loadStatus(); await loadLog()
    } catch (e: any) { toast.error(e.message) }
    finally { setBusy(false); setConfirm(null) }
  }

  if (!st) return null
  const pm = st.pm2
  return <section className="space-y-5">
    <SectionHead title="运行状态与日志" action={<Badge variant="secondary">端口只读探测</Badge>} />
    <details className="rounded-lg border bg-card px-4 py-3 text-xs text-muted-foreground shadow-none"><summary className="cursor-pointer font-medium text-foreground">进程操作边界</summary><p className="mt-3 border-t pt-3 leading-5">{st.pm2Note} 不会列出或操作其它 PM2 应用。</p></details>

    <div className="grid gap-4 md:grid-cols-3">
      <Card><CardHeader className="py-3"><CardTitle className="text-base">身份</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-1">
          <div>显示名：{st.bot?.displayName || '—'}</div>
          <div>管理员：{st.bot?.adminAcct || '—'}</div>
          <div>公共账号：{st.bot?.selfSender || '—'}</div>
          <div>热加载：{st.bot?.hotReloadEnabled ? '已开启（约 5 秒）' : '已关闭，改配置需重启'}</div>
          <div className="text-muted-foreground text-xs">{st.time}</div>
        </CardContent></Card>
      <Card><CardHeader className="py-3"><CardTitle className="text-base">端口（本机，只读探测）</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-1">
          {Object.entries(st.ports || {}).map(([p, ok]: [string, any]) => (
            <div key={p} className="flex items-center gap-2">:{p} {ok ? <Badge>在听</Badge> : <Badge variant="destructive">未听</Badge>}</div>
          ))}
        </CardContent></Card>
      <Card className="border-0"><CardHeader className="py-3"><CardTitle className="text-base">服务进程 · smbot</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-2">
          {st.pm2Error && <p className="text-destructive">{st.pm2Error}</p>}
          {pm ? <>
            <div>状态：<Badge variant={pm.status === 'online' ? 'default' : 'destructive'}>{pm.status}</Badge></div>
            <div>PID：{pm.pid ?? '—'}</div>
            <div>运行：{fmtUptime(pm.uptimeSec)} · 重启次数 {pm.restarts ?? '—'}</div>
          </> : <p className="text-muted-foreground">未取到进程信息</p>}
          <p className="text-xs leading-5 text-foreground">现网可能不在 PM2 中运行（例如直接以 node dist/smbot/index.js 启动）；上方探测失败原因如实展示，不假设进程一定在 PM2 里。</p>
          <div className="mt-3 flex flex-wrap gap-2 border-t border-destructive/15 pt-3">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm('start')}>启动</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm('restart')}>重启服务</Button>
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => setConfirm('stop')}>停止服务</Button>
          </div>
        </CardContent></Card>
    </div>

    {!!(st.scheduler?.ids || []).length && <p className="text-sm text-muted-foreground">调度器任务：{(st.scheduler.ids as string[]).join('、')}</p>}

    <div>
      <h3 className="text-base font-medium mb-2">日志（最近 200 行）</h3>
      <Tabs value={logSrc} onValueChange={setLogSrc} className="mb-2">
        <TabsList className="w-full sm:w-fit">{LOGS.map(l => <TabsTrigger key={l.id} value={l.id}>{l.label}</TabsTrigger>)}</TabsList>
      </Tabs>
      {log?.ok && <p className="mb-1 font-mono text-xs leading-5 text-foreground">{log.path}（{log.lines.length} 行）</p>}
      <pre className="overflow-auto rounded-md border bg-code p-3 text-xs min-h-[40vh] max-h-[60vh] whitespace-pre-wrap">{
        log == null
          ? '（加载中…）'
          : log.ok === false
            ? `（无法读取：${log.error || '未知错误'}${log.sources?.length ? '；可用源：' + log.sources.join('、') : ''}）`
            : log.lines.length
              ? log.lines.join('\n')
              : '（空）'
      }</pre>
    </div>

    <AlertDialog open={!!confirm} onOpenChange={o => { if (!o) setConfirm(null) }}>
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
          <AlertDialogAction className={confirm === 'stop' ? 'bg-destructive text-white hover:bg-destructive/90' : ''} disabled={busy} onClick={e => { e.preventDefault(); if (confirm) runPm2(confirm) }}>
            {busy ? '执行中…' : '确认执行'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>
}
