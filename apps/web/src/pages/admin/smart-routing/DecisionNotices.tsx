import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlarmClock, ArrowRight, BellOff } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { NoticeDeck } from './NoticeDeck'
import { freeToInterrupt, useEditing, useShortViewport } from './useNoticeActivity'
import { DecisionDialog } from './DecisionReview'
import { DeliveryDialog, respond, type Delivery } from './DeliveryDialog'
import { noticeOrder, waitLabel, type Head } from './noticeOrder'
import { Timeline } from './Workbench'
import {
  NOTICE_PREFERENCE_EVENT,
  type NoticePreference,
  SMART_ROUTING_CHANGED_EVENT,
  SMART_ROUTING_PATH,
  smartRoutingErrorMessage,
  type SmartRoutingAttention,
} from './smartRoutingApi'

type Notice = { id: string; urgent: boolean; generation: number | null; item: SmartRoutingAttention }
type Batch = {
  memberId: number
  preference: NoticePreference
  popup: string | null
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

export function DecisionNotices({ username, slot, workspaceSlot, footerSlot }: {
  username: string
  slot: HTMLElement | null
  workspaceSlot?: HTMLElement | null
  footerSlot?: HTMLElement | null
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
  const [minimized, minimize] = useState(false)
  const [completed, complete] = useState(false)
  const [seen, acknowledge] = useState<Set<string>>()
  const typing = useEditing()
  const smallViewport = useShortViewport()
  const inAssistant = !!slot?.closest('.assistant-thread')
  const short = smallViewport || inAssistant
  const [showShort, setShowShort] = useState(false)
  useEffect(() => { if (!short) setShowShort(false) }, [short])
  const compact = minimized || (typing && !inAssistant) || (short && !showShort)
  const listing = expanded && rows.length > 1
  const available = active && !busyElsewhere && !timeline && !opened && !reading
  const visible = available && !compact && !listing
  const additions = new Set(rows.filter(row => seen && !seen.has(row.key) && row.key !== key).map(row => row.key))
  // Phone cards and folded reminders reserve their own space above navigation.
  const target = slot ?? workspaceSlot ?? footerSlot
  const surface = slot ? 'chat' : workspaceSlot
    ? workspaceSlot.closest('[aria-label="当前聊天"]') ? 'employee' : 'team'
    : typeof window === 'undefined' || window.matchMedia('(min-width: 768px)').matches ? 'workspace' : 'mobile'

  // Keep the selected identity stable across reordering, paging and foreground changes.
  useLayoutEffect(() => {
    if (!batch || !available) return
    if ((key ?? '') !== focus) select(key ?? '')
    if (!seen || !chosen) acknowledge(new Set(rows.map(row => row.key)))
    if (rows.length < 2) expand(false)
    if (!rows.length) { minimize(false); setShowShort(false) }
  }, [batch, available, key, focus])

  function choose(id: string) {
    acknowledge(previous => new Set(previous).add(id))
    select(id)
    expand(false)
  }

  useEffect(() => {
    if (!batch) return
    window.dispatchEvent(new CustomEvent(NOTICE_PREFERENCE_EVENT, {
      detail: { memberId: batch.memberId, preference: batch.preference },
    }))
  }, [batch?.memberId, batch?.preference.revision])

  function openCard(notice: Notice, discuss: boolean) {
    choose(notice.id)
    complete(false)
    setOpened({ item: notice.item, discuss, at: batch?.asOf ?? 0 })
    void api('POST', path + '/' + notice.id, { action: 'opened', surface, generation: notice.generation }).catch(() => {})
  }

  // The server serializes competing tabs. If the user was busy at either end of
  // this round trip, consume the interruption but keep every card in the queue.
  const canInterrupt = useRef(false)
  const claiming = useRef('')
  useLayoutEffect(() => {
    canInterrupt.current = available && !minimized && !typing && !listing && !saving && !slot && !!batch?.preference.autoOpen
    return () => { canInterrupt.current = false }
  })
  useEffect(() => {
    if (!batch?.popup || !active || claiming.current === batch.version) return
    const notice = batch.ready.find(n => n.id === batch.popup)
    if (!notice) return
    const allowed = canInterrupt.current && freeToInterrupt()
    const { memberId, preference, version } = batch
    claiming.current = version
    void api<{ popup: string | null }>('POST', path, { memberId, revision: preference.revision, version })
      .then(result => {
        if (result.popup === notice.id && allowed && canInterrupt.current && freeToInterrupt()) openCard(notice, false)
      })
      .catch(() => { claiming.current = '' })
  }, [active, batch])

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
  const remaining = rows.filter(row => row.key !== opened?.item.id && row.decision)
  async function continueReading() {
    const next = remaining[0]
    if (!next || saving) return
    setSaving(true)
    try {
      const latest = await api<Batch>('GET', path + '?' + new URLSearchParams({ username, focus: next.key }))
      const notice = latest.ready.find(n => n.id === next.key)
      if (notice && latest.username === username) openCard(notice, false)
      else {
        toast.info('该事项已变化，请查看最新提醒')
        refresh()
      }
    } catch (error) {
      toast.error(smartRoutingErrorMessage(error, '未能读取下一条，请重试'))
    } finally {
      setSaving(false)
    }
  }
  if (opened)
    return (
      <DecisionDialog
        incoming={rows.find((r) => r.key !== opened.item.id && r.unread && r.at > opened.at)?.title}
        key={opened.item.id}
        item={opened.item}
        discuss={opened.discuss}
        reply={drafts[opened.item.id] ?? null}
        setReply={(value) => setDrafts((old) => ({ ...old, [opened.item.id]: value }))}
        close={() => { if (!saving) setOpened(undefined) }}
        continuation={completed ? { remaining: remaining.length, pending: saving, next: continueReading } : undefined}
        returnFocusTo={() => button.current}
        onOpen={(id) => {
          setOpened(undefined)
          setTimeline(id)
        }}
        onChanged={changed}
        onAnswered={() => {
          if (remaining.length) complete(true)
          else setOpened(undefined)
        }}
      />
    )
  if (!available || !batch || !key) return null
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
  const item = current?.item
  const decision = (chosen ?? rows[0]!).decision
  const newUrgent = rows.some(row => additions.has(row.key) && row.kind === '紧急')
  const age = waitLabel(batch.asOf - (chosen ?? rows[0]!).at)
  const card = (
    <NoticeDeck floating={!!footerSlot && target === footerSlot} rows={rows} now={batch.asOf} current={key} compact={compact}
      listing={listing} saving={saving} minimize={value => {
        if (!value && typing && document.activeElement instanceof HTMLElement) document.activeElement.blur()
        if (short) setShowShort(!value)
        minimize(value)
      }} expand={expand} choose={choose} additions={additions}>
      {item || delivery ? <>
        <CardContent className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {delivery ? <Badge variant="success-light">已交稿</Badge> :
              <Badge variant={current?.urgent ? 'destructive-light' : 'warning-light'}>
                {item?.reanalyze ? '分析未完成' : current?.urgent ? decision ? '紧急决策' : '紧急协助' : decision ? '待决策' : '需要协助'}
              </Badge>}
            <span className="min-w-0 flex-1 truncate">
              {delivery ? delivery.agent + ' · V' + delivery.version + (delivery.finished ? ' · 草稿任务已完成' : '')
                : item?.brief ? item.title : '超级助理'}
            </span>
            {additions.size ? <Badge variant={newUrgent ? 'destructive-light' : 'primary-light'} role="status">
              {newUrgent ? '新增紧急项' : '新增 ' + additions.size}
            </Badge> : <span className="shrink-0">{age}</span>}
          </div>
          <CardTitle className="line-clamp-2 wrap-anywhere" role="status">
            {delivery?.title ?? item?.brief?.question ?? item?.title}
          </CardTitle>
          {item?.brief && <p className="line-clamp-2 wrap-anywhere text-sm">{item.brief.whyYou}</p>}
          <p className="line-clamp-2 wrap-anywhere text-muted-foreground">
            {item?.brief && <span className="font-medium text-foreground">建议　</span>}
            {delivery?.snippet ?? item?.brief?.recommendation ?? item?.summary}
          </p>
        </CardContent>
        <CardFooter className="flex-wrap justify-between gap-1">
          {delivery ? <>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void handle(delivery, 'later')}>稍后提醒</Button>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void handle(delivery, 'receive')}>收下</Button>
            {delivery.editable && <Button type="button" size="sm" variant="outline" disabled={saving}
              onClick={() => read({ entry: delivery, edit: true })}>请它修改</Button>}
            <Button type="button" size="sm" disabled={saving} onClick={() => read({ entry: delivery, edit: false })}>查看成果</Button>
          </> : current && <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" disabled={saving} variant="ghost"><AlarmClock data-icon="inline-start" aria-hidden />稍后</Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" collisionPadding={12}>
                {[
                  ['quarter', '15 分钟后'],
                  ['hour', '1 小时后'],
                  ['tomorrow', '明天此时'],
                ].map(([value, label]) => (
                  <DropdownMenuItem key={value} onSelect={() => void postpone(value!)}>{label}</DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void postpone('dismiss')}><BellOff aria-hidden />收起这条提醒</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {batch.canDiscuss && item?.itemId && !item.conflict && !item.reanalyze && (
              <Button type="button" variant="outline" disabled={saving} onClick={() => openCard(current, true)}>与我讨论</Button>
            )}
            <Button type="button" ref={button} disabled={saving} onClick={() => openCard(current, false)}>
              {decision ? '去决策' : '查看待办'}<ArrowRight data-icon="inline-end" className="hidden min-[360px]:block" aria-hidden />
            </Button>
          </>}
        </CardFooter>
      </> : <CardContent role="status">正在读取提醒…</CardContent>}
    </NoticeDeck>
  )
  return target ? createPortal(card, target) : (
    <div className="fixed inset-x-3 bottom-20 z-40 md:inset-x-auto md:end-6 md:bottom-6 md:w-96">{card}</div>
  )
}
