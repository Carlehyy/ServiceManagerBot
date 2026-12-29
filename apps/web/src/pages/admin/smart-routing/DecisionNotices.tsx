import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlarmClock, ChevronRight, X } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { Card, CardHeader, CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { DecisionDialog } from './DecisionReview'
import { Timeline } from './Workbench'
import {
  SMART_ROUTING_CHANGED_EVENT,
  SMART_ROUTING_PATH,
  smartRoutingErrorMessage,
  type SmartRoutingAttention,
} from './smartRoutingApi'

type Notice = { id: string; urgent: boolean; generation: number | null; item: SmartRoutingAttention }
type Batch = { username: string; version: string; total: number; ready: Notice[]; canDiscuss: boolean }
const path = SMART_ROUTING_PATH + '/notices'

function useFeed(username: string) {
  const [batch, setBatch] = useState<Batch>()
  const [revision, refresh] = useState(0)
  const [active, setActive] = useState(false)
  useEffect(() => {
    let request: AbortController | undefined
    let retry: number | undefined
    async function watch(signal: AbortSignal) {
      const endpoint = path + '?' + new URLSearchParams({ username })
      while (!signal.aborted) {
        try {
          const snapshot = await api<Batch>('GET', endpoint, undefined, { signal })
          if (signal.aborted || username !== snapshot.username) return
          setBatch(old => (old?.version === snapshot.version && old.canDiscuss === snapshot.canDiscuss ? old : snapshot))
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
      const visible = !document.hidden && document.hasFocus()
      setActive(visible)
      if (!visible) {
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
  }, [username, revision])
  return { batch, active, refresh: () => refresh(v => v + 1) }
}

export function DecisionNotices({ username, slot }: { username: string; slot: HTMLElement | null }) {
  const { batch, active, refresh } = useFeed(username)
  const [index, setIndex] = useState(0)
  const [opened, setOpened] = useState<{ item: SmartRoutingAttention; discuss: boolean }>()
  const [timeline, setTimeline] = useState('')
  const [saving, setSaving] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string | null>>({})
  const lastShown = useRef('')
  const [busyElsewhere, setBusyElsewhere] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const position = index < (batch?.ready.length ?? 0) ? index : 0
  const current = batch?.ready[position]
  useEffect(() => setIndex(0), [batch?.version])
  useEffect(() => {
    if (!current) return
    const update = () => setBusyElsewhere(!!document.querySelector('[data-review-id="' + CSS.escape(current.id) + '"]'))
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [current])
  const visible = active && !busyElsewhere && !timeline && !opened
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
  if (timeline) return <Timeline id={timeline} close={() => setTimeline('')} refresh={changed} />
  if (opened)
    return (
      <DecisionDialog
        key={opened.item.id}
        item={opened.item}
        discuss={opened.discuss}
        reply={drafts[opened.item.id] ?? null}
        setReply={value => setDrafts(old => ({ ...old, [opened.item.id]: value }))}
        close={() => setOpened(undefined)}
        returnFocusTo={() => button.current}
        onOpen={id => {
          setOpened(undefined)
          setTimeline(id)
        }}
        onChanged={changed}
        onAnswered={() => setOpened(undefined)}
      />
    )
  if (!visible || !current || !batch) return null
  const { item, urgent } = current
  const card = (
    <Card size="sm" className="min-w-0" aria-label="决策提醒">
      <CardHeader className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={urgent ? 'destructive-light' : 'warning-light'}>
            {urgent ? '立即处理' : item.brief || item.options.length ? '待决策' : '待处理'}
          </Badge>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {item.brief ? item.title : '超级助理'}
          </span>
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
      </CardHeader>
      <CardContent className="flex flex-col gap-1">
        <p className="line-clamp-2 wrap-anywhere text-sm">{item.summary}</p>
        {item.brief && (
          <p className="line-clamp-2 wrap-anywhere text-xs text-muted-foreground">建议 · {item.brief.recommendation}</p>
        )}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        <Button type="button" size="sm" ref={button} onClick={() => setOpened({ item, discuss: false })}>
          {item.brief || item.options.length ? '查看并决定' : '查看待办'}
        </Button>
        {batch.canDiscuss && item.itemId && !item.conflict && (
          <Button type="button" size="sm" variant="outline" onClick={() => setOpened({ item, discuss: true })}>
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
        {batch.total > 1 && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setIndex((position + 1) % batch.ready.length)}>
            {position + 1} / {batch.ready.length}
            {batch.total > batch.ready.length ? '（共 ' + batch.total + '）' : ''}
            <ChevronRight data-icon="inline-end" />
          </Button>
        )}
      </CardFooter>
    </Card>
  )
  return slot ? (
    createPortal(card, slot)
  ) : (
    <aside className="fixed inset-x-3 bottom-20 z-40 max-h-[65dvh] overflow-y-auto sm:inset-x-auto sm:right-5 sm:bottom-5 sm:w-96">
      {card}
    </aside>
  )
}
