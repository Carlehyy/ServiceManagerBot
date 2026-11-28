import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'

const LOGS = [
  { id: 'pm-out', label: 'PM2 标准输出' },
  { id: 'pm-err', label: 'PM2 错误' },
  { id: 'data', label: '业务日志 data.log' },
  { id: 'config-audit', label: '配置审计' },
  { id: 'tool-audit', label: '工具审计' },
  { id: 'admin-audit', label: '后台审计' },
]

function fmtUptime(sec?: number | null) {
  if (sec == null) return '—'
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60)
  if (h > 24) return `${Math.floor(h / 24)} 天 ${h % 24} 小时`
  if (h) return `${h} 小时 ${m} 分`
  return `${m} 分`
}

export function BotRuntimePage() {
  const [st, setSt] = useState<any>(null)
  const [logSrc, setLogSrc] = useState('pm-out')
  const [log, setLog] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<null | 'start' | 'stop' | 'restart'>(null)

  const loadStatus = () => botApi('GET', '/status').then(setSt).catch((e: any) => toast.error(e.message))
  const loadLog = (src = logSrc) => botApi('GET', `/logs?source=${src}&lines=200`).then(setLog).catch((e: any) => toast.error(e.message))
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

  if (!st) return <Skeleton className="h-64" />
  const pm = st.pm2
  return <>
    <PageHead title="运行状态" desc="查看服务经理 Bot 进程、端口、日志。PM2 只允许操作服务经理Bot 进程，且必须确认。"
      right={<Button variant="outline" onClick={() => { loadStatus(); loadLog() }}>刷新</Button>} />
    <Alert className="mb-4"><AlertDescription>{st.pm2Note} 不会列出或操作其它 PM2 应用。</AlertDescription></Alert>

    <div className="grid gap-4 md:grid-cols-3 mb-6">
      <Card><CardHeader className="py-3"><CardTitle className="text-base">身份</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-1">
          <div>显示名：{st.bot?.displayName || '—'}</div>
          <div>管理员：{st.bot?.adminAcct || '—'}</div>
          <div>公共账号：{st.bot?.selfSender || '—'}</div>
          <div>热加载：{st.bot?.hotReloadEnabled ? '已开启（约 5 秒）' : '已关闭，改配置需重启'}</div>
          <div className="text-muted-foreground text-xs">{st.time}</div>
        </CardContent></Card>
      <Card><CardHeader className="py-3"><CardTitle className="text-base">端口（本机）</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-1">
          {Object.entries(st.ports || {}).map(([p, ok]: [string, any]) => (
            <div key={p} className="flex items-center gap-2">:{p} {ok ? <Badge>在听</Badge> : <Badge variant="destructive">未听</Badge>}</div>
          ))}
        </CardContent></Card>
      <Card><CardHeader className="py-3"><CardTitle className="text-base">服务经理Bot · PM2 进程 smbot（TypeScript，开发期）</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-2">
          {st.pm2Error && <p className="text-destructive">{st.pm2Error}</p>}
          {pm ? <>
            <div>状态：<Badge variant={pm.status === 'online' ? 'secondary' : 'destructive'}>{pm.status}</Badge></div>
            <div>PID：{pm.pid ?? '—'}</div>
            <div>运行：{fmtUptime(pm.uptimeSec)} · 重启次数 {pm.restarts ?? '—'}</div>
          </> : <p className="text-muted-foreground">未取到进程信息</p>}
          <div className="flex flex-wrap gap-2 pt-2">
            <Button size="sm" disabled={busy} onClick={() => setConfirm('restart')}>重启</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm('start')}>启动</Button>
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => setConfirm('stop')}>停止</Button>
          </div>
        </CardContent></Card>
    </div>

    {!!(st.scheduler?.ids || []).length && <p className="text-sm text-muted-foreground mb-4">调度器任务：{(st.scheduler.ids as string[]).join('、')}</p>}

    <h2 className="text-lg mb-2">日志（最近 200 行）</h2>
    <Tabs value={logSrc} onValueChange={setLogSrc} className="mb-2">
      <TabsList>{LOGS.map(l => <TabsTrigger key={l.id} value={l.id}>{l.label}</TabsTrigger>)}</TabsList>
    </Tabs>
    <pre className="overflow-auto rounded-md border bg-code p-3 text-xs min-h-[40vh] max-h-[60vh] whitespace-pre-wrap">{log?.missing ? '（文件不存在）' : (log?.content || '（空）')}</pre>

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
          <AlertDialogAction disabled={busy} onClick={e => { e.preventDefault(); if (confirm) runPm2(confirm) }}>
            {busy ? '执行中…' : '确认执行'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
