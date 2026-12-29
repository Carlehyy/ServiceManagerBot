import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlarmClock, X } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { Card, CardHeader, CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { DecisionDialog } from './DecisionReview'
import { DeliveryDialog, respond, type Delivery } from './DeliveryDialog'
import { noticeOrder, waitLabel, type Head } from './noticeOrder'
import { Timeline } from './Workbench'
import {
  SMART_ROUTING_CHANGED_EVENT,
  SMART_ROUTING_PATH,
  smartRoutingErrorMessage,
  type SmartRoutingAttention,
} from './smartRoutingApi'

type Notice = { id: string; urgent: boolean; generation: number | null; item: SmartRoutingAttention }
type Batch = {
  asOf: number
  queue: Head[]
  deliveries: Delivery[]
  username: string
  version: string
  total: number
  ready: Notice[]
  canDiscuss: boolean
}
const path = SMART_ROUTING_PATH + '/notices'

// Some browsers report multiple visible windows as focused. The most recent
// interaction wins. Only a timestamp and a random tie breaker cross the tab.
function useForeground(username: string) {
  const [active, setActive] = useState(false)
  useEffect(() => {
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('smbot-notices-' + username) : undefined
    let claim = ''
    function release() {
      if (claim) channel?.postMessage({ release: claim })
      claim = ''
      setActive(false)
    }
    function take() {
      if (document.hidden || !document.hasFocus()) return release()
      if (!claim) {
        claim = String(Date.now()) + '-' + crypto.getRandomValues(new Uint32Array(1))[0]
        channel?.postMessage({ claim })
        setActive(true)
      }
    }
    let other = ''
    if (channel)
      channel.onmessage = ({ data }) => {
        if (data?.claim && data.claim > claim) {
          other = data.claim
          claim = ''
          setActive(false)
        } else if (data?.release && data.release === other) take()
      }
    const events = ['visibilitychange', 'focus', 'pageshow', 'pointerdown', 'keydown']
    for (const name of events) window.addEventListener(name, take)
    window.addEventListener('blur', release)
    window.addEventListener('pagehide', release)
    take()
    return () => {
      for (const name of events) window.removeEventListener(name, take)
      window.removeEventListener('blur', release)
      window.removeEventListener('pagehide', release)
      release()
      channel?.close()
    }
  }, [username])
  return active
}

function useFeed(username: string, focus: string) {
  const [batch, setBatch] = useState<Batch>()
  const [revision, refresh] = useState(0)
  const active = useForeground(username)
  useEffect(() => {
    let request: AbortController | undefined
    let retry: number | undefined
    async function watch(signal: AbortSignal) {
      const endpoint = path + '?' + new URLSearchParams({ username, focus })
      while (!signal.aborted) {
        try {
          const snapshot = await api<Batch>('GET', endpoint, undefined, { signal })
          if (signal.aborted || username !== snapshot.username) return
          setBatch(snapshot)
          await api('GET', endpoint + '&since=' + snapshot.version, undefined, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(24000)]),
          })
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof ApiError && [401, 403, 409].includes(error.status)) {
            setBatch(undefined)
            return
          }
          retry = window.setTimeout(start, 4000)
          return
        }
      }
    }
    // Only the active window presents a card. Other tabs retain their manual inbox.
    function start() {
      clearTimeout(retry)
      request?.abort()
      if (!active || document.hidden || !document.hasFocus()) {
        setBatch(undefined)
        return
      }
      request = new AbortController()
      void watch(request.signal)
    }
    start()
    const events = ['focus', 'blur', 'pageshow', SMART_ROUTING_CHANGED_EVENT]
    for (const event of events) window.addEventListener(event, start)
    document.addEventListener('visibilitychange', start)
    return () => {
      clearTimeout(retry)
      request?.abort()
      for (const event of events) window.removeEventListener(event, start)
      document.removeEventListener('visibilitychange', start)
    }
  }, [username, revision, focus, active])
  return { batch, active, refresh: () => refresh((v) => v + 1) }
}

export function DecisionNotices({ username, slot, workspaceSlot, scheduleSlot }: {
  username: string
  slot: HTMLElement | null
  workspaceSlot?: HTMLElement | null
  scheduleSlot?: HTMLElement | null
}) {
  const [focus, select] = useState('')
  const [expanded, expand] = useState(false)
  const [reading, read] = useState<{ entry: Delivery; edit: boolean }>()
  const { batch, active, refresh } = useFeed(username, focus)
  const rows = noticeOrder(batch?.queue ?? [], batch?.deliveries ?? [], batch?.asOf ?? 0)
  const [opened, setOpened] = useState<{ item: SmartRoutingAttention; discuss: boolean; at: number }>()
  const [timeline, setTimeline] = useState('')
  const [saving, setSaving] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string | null>>({})
  const lastShown = useRef('')
  const [busyElsewhere, setBusyElsewhere] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const chosen = rows.find((r) => r.key === focus)
  const key = chosen?.key ?? rows[0]?.key
  const current = batch?.ready.find((n) => n.id === key)
  const delivery = batch?.deliveries.find((d) => d.op === key)
  const others = rows.filter((r) => r.key !== key)
  useEffect(() => {
    if (!current) {
      setBusyElsewhere(false)
      return
    }
    const update = () => setBusyElsewhere(!!document.querySelector('[data-review-id="' + CSS.escape(current.id) + '"]'))
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [current])
  const visible = active && !busyElsewhere && !timeline && !opened && !reading
  // Pin even the automatically presented card before the next snapshot can reorder it.
  // Request its detail by id too, since only the newest three are sent by default.
  useLayoutEffect(() => {
    if (!batch || !visible) return
    const next = key ?? ''
    if (next !== focus) select(next)
  }, [batch, visible, key, focus])
  useEffect(() => {
    if (!visible || !delivery || lastShown.current === delivery.op) return
    const timer = setTimeout(() => {
      lastShown.current = delivery.op
      void respond(delivery.op, 'shown').catch(() => {
        lastShown.current = ''
      })
    }, 250)
    return () => clearTimeout(timer)
  }, [visible, delivery])
  // Chat takes precedence over the schedule footer, including while switching tabs.
  const target = slot ?? workspaceSlot ?? scheduleSlot
  const docked = !!scheduleSlot && target === scheduleSlot
  // The next notice starts at its title even if the previous queue was scrolled to the end.
  useEffect(() => {
    if (docked && key) scheduleSlot.scrollTop = 0
  }, [scheduleSlot, docked, key])
  const surface = slot ? 'chat' : 'workspace'
  useEffect(() => {
    if (!visible || !current) return
    const key = current.id + ':' + current.generation
    if (lastShown.current === key) return
    const timer = setTimeout(() => {
      lastShown.current = key
      void api('POST', path + '/' + current.id, { action: 'shown', surface, generation: current.generation }).catch(() => {
        lastShown.current = ''
      })
    }, 250)
    return () => clearTimeout(timer)
  }, [current, visible, surface])

  async function postpone(action: string) {
    if (!current || saving) return
    setSaving(true)
    try {
      await api('POST', path + '/' + current.id, { action, surface, generation: current.generation })
      toast.success(action === 'dismiss' ? '已收起，可在工作事项和事件总览继续办理' : '已安排稍后提醒')
    } catch (error) {
      toast.error(smartRoutingErrorMessage(error, '提醒未更新，请重试'))
    } finally {
      setSaving(false)
      refresh()
    }
  }
  const changed = () => window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))
  if (reading)
    return (
      <DeliveryDialog
        entry={reading.entry}
        edit={reading.edit}
        close={() => {
          read(undefined)
          refresh()
        }}
      />
    )
  if (timeline) return <Timeline id={timeline} close={() => setTimeline('')} refresh={changed} />
  if (opened)
    return (
      <DecisionDialog
        incoming={rows.find((r) => r.key !== opened.item.id && r.unread && r.at > opened.at)?.title}
        key={opened.item.id}
        item={opened.item}
        discuss={opened.discuss}
        reply={drafts[opened.item.id] ?? null}
        setReply={(value) => setDrafts((old) => ({ ...old, [opened.item.id]: value }))}
        close={() => setOpened(undefined)}
        returnFocusTo={() => button.current}
        onOpen={(id) => {
          setOpened(undefined)
          setTimeline(id)
        }}
        onChanged={changed}
        onAnswered={() => setOpened(undefined)}
      />
    )
  if (!visible || !batch || !key) return null
  function openCard(discuss: boolean) {
    if (!current) return
    setOpened({ item: current.item, discuss, at: batch?.asOf ?? 0 })
    void api('POST', path + '/' + current.id, { action: 'opened', surface, generation: current.generation }).catch(() => {})
  }
  async function handle(entry: Delivery, action: 'later' | 'receive') {
    setSaving(true)
    try {
      await respond(entry.op, action)
      toast.success(action === 'later' ? '15 分钟后提醒' : '已收下，项目进度未改变')
      changed()
    } catch (e) {
      toast.error(smartRoutingErrorMessage(e, '成果已变化，请刷新'))
    } finally {
      setSaving(false)
      refresh()
    }
  }
  const layout = docked
    ? 'min-w-0 @min-[44rem]/schedule-notice:grid @min-[44rem]/schedule-notice:grid-cols-[minmax(0,1fr)_auto] @min-[44rem]/schedule-notice:items-center'
    : 'min-w-0'
  const list = others.length > 0 && (
    <CardContent className="col-span-full flex min-w-0 flex-col gap-1 @min-[44rem]/schedule-notice:grid @min-[44rem]/schedule-notice:grid-cols-2 @min-[60rem]/schedule-notice:grid-cols-3" aria-live="polite">
      {(expanded ? others : others.slice(0, 2)).map((r) => (
        <Button
          key={r.key}
          type="button"
          variant="ghost"
          size="sm"
          className="min-w-0 justify-start"
          onClick={() => {
            select(r.key)
            expand(false)
          }}
        >
          <span className="shrink-0">
            {r.unread ? '新' : ''}
            {r.kind}
          </span>
          <span className="truncate">{r.title}</span>
          {batch.asOf - r.at >= 60000 && (
            <span className="shrink-0 text-xs text-muted-foreground">{waitLabel(batch.asOf - r.at)}</span>
          )}
        </Button>
      ))}
      {others.length > 2 && (
        <Button type="button" size="sm" variant="outline" onClick={() => expand(!expanded)}>
          {expanded ? '收起列表' : '查看全部 ' + rows.length + ' 条'}
        </Button>
      )}
    </CardContent>
  )
  const card = delivery ? (
    <Card key={delivery.op} size="sm" aria-label="成果提醒" className={layout}>
      <CardHeader className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="success-light">已交稿</Badge>
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {delivery.agent} · V{delivery.version}
            {delivery.finished ? ' · 草稿任务已完成' : ''}
          </span>
        </div>
        <CardTitle className="line-clamp-2 wrap-anywhere" role="status">
          {delivery.title}
        </CardTitle>
        <p className="line-clamp-2 text-sm wrap-anywhere">{delivery.snippet}</p>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        <Button type="button" size="sm" onClick={() => read({ entry: delivery, edit: false })}>
          查看成果
        </Button>
        {delivery.editable && (
          <Button type="button" size="sm" variant="outline" onClick={() => read({ entry: delivery, edit: true })}>
            请它修改
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void handle(delivery, 'receive')}>
          收下
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void handle(delivery, 'later')}>
          稍后提醒
        </Button>
      </CardContent>
      {list}
    </Card>
  ) : current ? (
    decisionCard(current)
  ) : (
    <p role="status">正在读取提醒…</p>
  )
  function decisionCard({ item, urgent, generation }: Notice) {
    const Actions = docked ? CardContent : CardFooter
    const summary = (
      <>
        <p className="line-clamp-2 wrap-anywhere text-sm">{item.summary}</p>
        {item.brief && (
          <p className="line-clamp-2 wrap-anywhere text-xs text-muted-foreground">建议 · {item.brief.recommendation}</p>
        )}
      </>
    )
    return (
      <Card key={item.id + ':' + generation} size="sm" className={layout} aria-label="决策提醒">
        <CardHeader className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={urgent ? 'destructive-light' : 'warning-light'}>
              {urgent ? '立即处理' : item.brief || item.options.length ? '待决策' : '需要协助'}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.brief ? item.title : '超级助理'}</span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="收起这条提醒"
              disabled={saving}
              onClick={() => void postpone('dismiss')}
            >
              <X />
            </Button>
          </div>
          <CardTitle className="line-clamp-2 wrap-anywhere" role="status">
            {item.brief?.question ?? item.title}
          </CardTitle>
          {docked && summary}
        </CardHeader>
        {!docked && <CardContent className="flex flex-col gap-1">{summary}</CardContent>}
        <Actions className="flex flex-wrap gap-2">
          <Button type="button" size="sm" ref={button} onClick={() => openCard(false)}>
            {item.brief || item.options.length ? '查看并决定' : '查看待办'}
          </Button>
          {batch?.canDiscuss && item.itemId && !item.conflict && (
            <Button type="button" size="sm" variant="outline" onClick={() => openCard(true)}>
              与我讨论
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" disabled={saving} variant="ghost">
                <AlarmClock data-icon="inline-start" />
                稍后
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {[
                ['quarter', '15 分钟后'],
                ['hour', '1 小时后'],
                ['tomorrow', '明天此时'],
              ].map(([value, label]) => (
                <DropdownMenuItem key={value} onSelect={() => void postpone(value!)}>
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </Actions>
        {list}
      </Card>
    )
  }
  return target ? (
    createPortal(card, target)
  ) : (
    <aside className="fixed inset-x-3 bottom-20 z-40 max-h-[65dvh] overflow-y-auto sm:inset-x-auto sm:right-5 sm:bottom-5 sm:w-96">
      {card}
    </aside>
  )
}
