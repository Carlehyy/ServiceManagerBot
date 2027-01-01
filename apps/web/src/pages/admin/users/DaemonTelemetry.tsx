import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { api, ApiError } from '@/lib/api'
import type { CommandSummary, DeviceOverview } from '../../../../../smbot/src/agent/acp/daemon-telemetry'

const methods: Record<CommandSummary['method'], string> = {
  inspect: '环境检测', install: '安装程序', refreshTelemetry: '即时采样', listDirs: '列出目录',
  agentConfig: '读取助手配置', desktopSettings: '桌面设置', codexSettings: 'Codex 设置', codexSteer: '补充 Codex 任务',
  computer: '电脑协同', workspace: '工作区操作', openbot: 'OpenBot 操作',
}
const states = {
  sent: '已下发', accepted: '已接收', succeeded: '已完成', rejected: '已拒绝',
  expired: '已过期', unknown: '结果未知', failed: '失败',
}
const pressure = {
  ok: '正常', cpu: 'CPU 忙碌', memory: '内存紧张', disk: '磁盘紧张', storage: '任务存储异常', unknown: '采样受限',
}
const freshness = {
  offline: '电脑离线', unsupported: '升级 Daemon 后可查看运行数据', waiting: '等待首次上报',
  fresh: '已上报', stale: '数据已过期',
}

function time(ms: number) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}

function uptime(seconds: number) {
  if (seconds < 60) return seconds + ' 秒'
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? minutes + ' 分钟' : Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟'
}

function RecentCommands({ commands }: Pick<DeviceOverview, 'commands'>) {
  return <Frame spacing="sm">
    <FrameHeader><FrameTitle>最近指令</FrameTitle></FrameHeader>
    <FramePanel>
      {commands.length ? <ul className="flex flex-col divide-y">
        {commands.map(({ method, backgroundRead, sentAt, state, elapsedMs, acceptedMs, checking, reconciledAt }, index) =>
          <li key={sentAt + '-' + index} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
            <div className="flex flex-col gap-0.5">
              <span className="text-sm">{backgroundRead ? 'OpenBot 查询' : methods[method]}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {[time(sentAt), acceptedMs != null && '接收 ' + acceptedMs + ' ms',
                  !checking && elapsedMs != null && '耗时 ' + elapsedMs + ' ms',
                  reconciledAt != null && '核对于 ' + time(reconciledAt)].filter(Boolean).join(' · ')}
              </span>
            </div>
            <Badge variant={state === 'succeeded' ? 'success-light' : state === 'failed' ? 'destructive-light'
              : state === 'sent' || state === 'accepted' || checking ? 'info-light' : 'warning-light'}>
              {checking ? '待核对' : states[state]}
            </Badge>
          </li>)}
      </ul> : <p className="text-sm text-muted-foreground">暂无近期指令记录</p>}
    </FramePanel>
  </Frame>
}

// Only the visible sheet reads the cache. User-triggered samples supersede
// older reads. Never retry a POST automatically, including on tab activation.
export function useDaemonTelemetry(hostId: string, enabled: boolean) {
  const [data, setData] = useState<DeviceOverview>()
  const [error, setError] = useState('')
  const [sampling, setSampling] = useState(false)
  const active = useRef<{ controller: AbortController; send: boolean } | null>(null)
  const read = useCallback(async (send = false) => {
    if (active.current && (!send || active.current.send)) return
    active.current?.controller.abort()
    const controller = new AbortController()
    active.current = { controller, send }
    const timer = setTimeout(() => controller.abort(), 12_000)
    if (send) { setSampling(true); setError('') }
    try {
      const path = '/api/admin/acp/hosts/' + encodeURIComponent(hostId) + '/telemetry'
      const result = await api<{ ok: true; overview: DeviceOverview }>(send ? 'POST' : 'GET', path,
        send ? {} : undefined, { signal: controller.signal })
      if (active.current?.controller !== controller) return
      if (!result?.ok || !Array.isArray(result.overview?.commands)) throw new Error()
      setData(result.overview)
      setError('')
    } catch (err) {
      if (active.current?.controller !== controller) return
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) setData(undefined)
      setError(err instanceof ApiError ? err.message : send ? '采样失败，请重试' : '无法更新运行数据，请重试')
    } finally {
      clearTimeout(timer)
      if (active.current?.controller === controller) {
        active.current = null
        setSampling(false)
      }
    }
  }, [hostId])
  useEffect(() => {
    if (!enabled) return
    const poll = () => { if (!document.hidden) void read() }
    poll()
    const timer = setInterval(poll, 5000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
      active.current?.controller.abort()
      active.current = null
    }
  }, [read, enabled])
  useEffect(() => {
    setData(undefined)
    setError('')
    setSampling(false)
  }, [enabled, hostId])
  return { data: enabled ? data : undefined, error, sampling, read }
}

export function DaemonTelemetry({ data, error, sampling, read }: ReturnType<typeof useDaemonTelemetry>) {
  const sample = data?.sample
  const health = sample?.health
  const supported = data && data.state !== 'offline' && data.state !== 'unsupported'
  return <>
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <FrameTitle>运行数据</FrameTitle>
        {supported ? <Button type="button" variant="outline" size="sm" disabled={sampling} onClick={() => void read(true)}>
          {sampling ? '采样中…' : '立即采样'}
        </Button> : error && <Button type="button" variant="outline" size="sm" onClick={() => void read()}>重试</Button>}
      </FrameHeader>
      <FramePanel className="flex flex-col gap-3">
        {error && <p role="status" className="text-sm">{error}</p>}
        {!data && !error && <Skeleton className="min-h-20" role="status" aria-label="正在读取运行数据" />}
        {data && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
          <span>{error && sample ? '上次采样' : freshness[data.state]}</span>
          {sample && <span className="tabular-nums">{time(sample.sampledAt)} · 第 {sample.seq} 次</span>}
        </div>}
        {sample && <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums">
          {[
            ['任务', '执行 ' + sample.running + ' · 排队 ' + sample.queued],
            ['并发上限', sample.maxStreams],
            ['Daemon 内存', sample.rssMiB + ' MiB'],
            ['运行时间', uptime(sample.uptimeSec)],
            ['重连次数', sample.reconnects],
            ['指令通道', sample.rpcBusy ? '忙碌' : '空闲'],
            ...(health ? [
              ['当前并发上限', health.effectiveSlots + ' · ' + pressure[health.pressure]],
              ['执行健康', '疑似无响应 ' + health.suspect + ' · 隔离 ' + health.isolated],
              ['助手保护', '冷却或待试运行 ' + health.open],
              ['任务恢复', '核对中 ' + health.recovering],
              ['近一小时执行故障', health.faults],
              ['近一小时重新接管', health.rejoined],
              ['电脑 CPU', health.cpuPct == null ? '暂无数据' : health.cpuPct + '%'],
              ['可用内存', health.availableMiB == null ? '暂无数据' : health.availableMiB + ' MiB'],
              ['数据盘可用空间', health.diskMiB == null ? '暂无数据' : health.diskMiB + ' MiB'],
              ...(health.peakTaskMiB == null ? [] : [['任务内存峰值（采样）', health.peakTaskMiB + ' MiB']]),
            ] : []),
          ].map(([name, value]) => <div key={name} className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
            <dt className="text-xs text-muted-foreground">{name}</dt>
            <dd>{value}</dd>
          </div>)}
        </dl>}
        {sample && <p className="text-xs text-muted-foreground tabular-nums">
          本次运行 · 完成 {sample.completed} · 失败 {sample.failed} · 拒绝 {sample.rejected}
          {!!(sample.suppressed || data?.gaps) && <span> · 跳过 {sample.suppressed} · 缺报 {data?.gaps}</span>}
        </p>}
      </FramePanel>
    </Frame>
    {data && <RecentCommands commands={data.commands} />}
  </>
}
