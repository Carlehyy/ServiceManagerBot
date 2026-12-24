import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, ChevronRight, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardContent, CardAction, CardFooter } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import { api } from '@/lib/api'
import { errorText, path, sources, status, type Channel, type Kind, type View } from './channelApi'
import { ChannelLogo } from './ChannelLogo'
import { ChannelSheet } from './ChannelSheet'

const kinds = Object.keys(sources) as Kind[]
const grid = 'mx-auto grid w-full min-w-0 max-w-sm grid-cols-1 gap-4 @min-[40rem]:max-w-3xl @min-[40rem]:grid-cols-2 @min-[58rem]:max-w-[70rem] @min-[58rem]:grid-cols-3'
const outcomes = { processing: '处理中', sent: '已回复', busy: '队列已满', failed: '处理失败' }

export function ChannelsPanel() {
  const [view, setView] = useState<View>()
  const [editing, setEditing] = useState<Kind>()
  const [pending, setPending] = useState<Kind>()
  const [error, setError] = useState('')
  const seq = useRef(0)
  const reload = useCallback(async () => {
    const id = ++seq.current
    try {
      const result = await api<View>('GET', path)
      if (id === seq.current) { setView(result); setError('') }
    } catch (err) { if (id === seq.current) setError(errorText(err)) }
  }, [])
  useEffect(() => {
    if (editing || pending) return
    void reload()
    const timer = setInterval(() => { if (!document.hidden) void reload() }, 10_000)
    return () => { clearInterval(timer); seq.current++ }
  }, [editing, pending, reload])

  async function toggle(channel: Channel) {
    setPending(channel.kind)
    try {
      const next = await api<View>('PATCH', path + '/' + channel.kind, { enabled: !channel.enabled, revision: channel.revision })
      setView(next)
      toast.success(channel.enabled ? '通道已停用' : '通道已启用')
    } catch (err) { toast.error(errorText(err)) }
    finally { setPending(undefined) }
  }

  if (error) return <Alert variant="destructive">
    <AlertTitle>无法加载消息通道</AlertTitle><AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => void reload()}>重试</Button></AlertAction>
  </Alert>
  if (!view) return <div className={grid} role="status" aria-label="加载通道">
    {kinds.map(k => <Skeleton key={k} className="h-40 w-full" />)}
  </div>
  return <>
    <div className={grid}>
      {kinds.map(kind => {
        const { name, description } = sources[kind]
        const row = view.channels.find(c => c.kind === kind)
        const agent = view.agents.find(a => a.id === row?.agentId)
        const label = status(row, agent)
        const problem = row?.enabled && (!agent?.online || row.state === 'error' || row.state === 'expired')
        return <Card key={kind} className="relative min-w-0 gap-3">
          <CardHeader>
            <CardTitle className="flex min-w-0 flex-wrap items-center gap-2">
              <ChannelLogo kind={kind} />{name}
              <Badge variant={problem ? 'destructive-light' : 'outline'}>{label}</Badge>
            </CardTitle>
            <CardAction className="relative z-10 flex items-center gap-2">
              {pending === kind && <Spinner aria-label="切换中" />}
              <Switch aria-label={'启用' + name} checked={!!row?.enabled} disabled={!row || !!pending}
                onCheckedChange={() => row && void toggle(row)} />
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-3">
            <p className="text-sm text-muted-foreground">{description}</p>
            {row?.last && row.outcome && <p className="text-xs text-muted-foreground">
              最近接收 {new Date(row.last).toLocaleString()} · {outcomes[row.outcome]}
              {row.duplicates > 0 && ' · 已去重 ' + row.duplicates}
            </p>}
          </CardContent>
          <CardFooter className="justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Bot aria-hidden className="size-4 shrink-0" />
              <span className="truncate">{row ? agent?.name ?? '请重新选择助手' : '未绑定助手'}</span>
            </span>
            <Button type="button" size="sm" variant={row ? 'ghost' : 'outline'} aria-label={(row ? '配置' : '接入') + name}
              className="after:absolute after:inset-0" disabled={!!pending} onClick={() => setEditing(kind)}>
              {row ? <>配置<ChevronRight data-icon="inline-end" aria-hidden /></> : <><Plus data-icon="inline-start" aria-hidden />接入</>}
            </Button>
          </CardFooter>
        </Card>
      })}
    </div>
    {editing && <ChannelSheet kind={editing} view={view} onChange={setView} close={() => setEditing(undefined)} />}
  </>
}
