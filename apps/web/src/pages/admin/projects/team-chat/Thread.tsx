import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { format, isToday, isYesterday, isSameDay, isSameMinute } from 'date-fns'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { ArrowDown, ClipboardList, Ellipsis, FolderPlus, Reply } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Message, MessageContent, MessageFooter } from '@/components/ui/message'
import { Skeleton } from '@/components/ui/skeleton'
import { chatRequest, type ChatMessage, type MessagePage, type RecentChat, type ChatAttachment } from '@/lib/team-chat'
import { isPageDeparting, watchPageDeparture } from '@/lib/page-departure'
import { Attachment } from './Attachment'
import { messageParts, type SharedWork } from './conversation'
import { status, taskDate, type Row } from '../model'
import { ChatError } from './Contacts'

type Pair = { viewer: string; peer: string }

function Day({ time }: { time: number }) {
  return <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
    <Separator className="flex-1" />
    <time dateTime={format(time, 'yyyy-MM-dd')}>{isToday(time) ? '今天' : isYesterday(time) ? '昨天' : format(time, 'yyyy 年 M 月 d 日')}</time>
    <Separator className="flex-1" />
  </div>
}

type Actions = {
  jump: (id?: number) => void
  reply: (message: ChatMessage) => void
  create: (text: string) => void
  save: (file: ChatAttachment) => void
  open: (task: Row) => void
}

const ChatLine = memo(function ChatLine({ message, peer, showDay, showTime, onLoad, task, actions, highlight }: {
  message: ChatMessage
  peer: string
  showDay: boolean
  showTime: boolean
  onLoad: () => void
  task?: Row
  actions: Actions
  highlight: boolean
}) {
  const align = message.mine ? 'end' : 'start'
  const quote = message.reply
  return <>
    {showDay && <Day time={message.time} />}
    <Message align={align} data-message={message.id} data-unread={message.unread}
      className={highlight ? '@container rounded-lg bg-accent' : '@container'}>
      <MessageContent className="w-fit max-w-[85%] gap-1">
        {quote && <Button type="button" size="sm" variant="ghost" className="max-w-full self-start"
          title="查看原消息" onClick={() => actions.jump(quote.id)}>
          <Reply /><span className="truncate text-muted-foreground">{quote.mine ? '我' : peer} · {quote.text}</span>
        </Button>}
        {message.files?.map(file => <Attachment key={file.id} file={file} align={align} onLoad={onLoad} />)}
        {message.task !== undefined && (task ?
          <Button type="button" variant="outline" className="max-w-full self-start" onClick={() => actions.open(task)}
            title={task.project.name + ' · ' + taskDate(task)}>
            <ClipboardList /><span className="truncate">{task.title}</span>
            <span className="text-xs text-muted-foreground">{status(task)}</span>
          </Button> : <Bubble className="max-w-full" variant="outline"><BubbleContent>关联任务已不可用</BubbleContent></Bubble>)}
        {message.text && <Bubble className="max-w-full" variant={message.mine ? 'default' : 'muted'} align={align}>
          <BubbleContent className="whitespace-pre-wrap wrap-anywhere">
            <span className="sr-only">{message.mine ? '我' : peer}：</span>
            {messageParts(message.text).map(({ label, href }, i) => href ?
              <a key={i} href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{label}</a> : label)}
          </BubbleContent>
        </Bubble>}
        {showTime && <MessageFooter>
          <time dateTime={new Date(message.time).toISOString()}>{format(message.time, 'HH:mm')}</time>
        </MessageFooter>}
      </MessageContent>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="消息操作"
            className="self-start text-muted-foreground md:pointer-fine:opacity-0 md:pointer-fine:group-hover/message:opacity-100 md:pointer-fine:focus-visible:opacity-100 md:pointer-fine:data-[state=open]:opacity-100">
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => actions.reply(message)}><Reply />引用回复</DropdownMenuItem>
          {message.text && <DropdownMenuItem onSelect={() => actions.create(message.text)}><ClipboardList />转为任务</DropdownMenuItem>}
          {message.files?.map(file => <DropdownMenuItem key={file.id} onSelect={() => actions.save(file)}>
            <FolderPlus /><span className="max-w-56 truncate">保存到项目资料 · {file.name}</span>
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    </Message>
  </>
})

// Only acknowledge messages that stayed visible in this foreground conversation.
// A jump can skip arbitrary pages, so a single "read through" cursor is unsafe.
function useReadReceipts(list: React.RefObject<HTMLDivElement | null>, viewer: string, peer: string,
  messages: ChatMessage[] | undefined, refresh: () => void) {
  const acknowledged = useRef(new Set<number>())
  useEffect(() => {
    const root = list.current
    if (!root || !messages?.some(m => m.unread && !acknowledged.current.has(m.id))) return
    const candidates = [...root.querySelectorAll<HTMLElement>('[data-unread=true]')]
    let stopped = false
    let pending = false
    let timer: number
    function schedule(delay = 300) {
      window.clearTimeout(timer)
      if (!pending && !stopped && !document.hidden && !isPageDeparting()) timer = window.setTimeout(send, delay)
    }
    async function send() {
      if (document.hidden || stopped || isPageDeparting() || !root?.clientHeight) return
      if (document.querySelector('[role="dialog"],[role="alertdialog"]')) return schedule(600)
      const viewport = root.getBoundingClientRect()
      const ids: number[] = []
      for (const node of candidates) {
        const id = Number(node.dataset.message)
        if (acknowledged.current.has(id)) continue
        const rect = node.getBoundingClientRect()
        const visible = Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top)
        if (rect.height && visible >= Math.min(rect.height, viewport.height) * 0.6) ids.push(id)
        if (ids.length === 100) break
      }
      if (!ids.length) return
      pending = true
      try {
        await chatRequest('seen', viewer, { peer, ids })
        for (const id of ids) acknowledged.current.add(id)
        refresh()
      } catch { /* Retry visible messages after the next heartbeat. */ }
      finally { pending = false; schedule(2000) }
    }
    const toggle = () => schedule()
    const unwatch = watchPageDeparture(toggle, toggle)
    const observer = new ResizeObserver(toggle)
    observer.observe(root)
    root.addEventListener('scroll', toggle)
    document.addEventListener('visibilitychange', toggle)
    schedule()
    return () => {
      root.removeEventListener('scroll', toggle)
      unwatch()
      stopped = true
      window.clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', toggle)
    }
  }, [messages, peer, viewer, refresh, list])
}

export function Thread({ viewer, peer, chat, refresh, anchor, sent = 0, actions, work }: Pair & {
  chat?: RecentChat
  refresh: () => void
  anchor?: number
  sent?: number
  actions: Actions
  work: SharedWork
}) {
  const [boundary] = useState(chat?.firstUnread)
  const [target] = useState(anchor ?? boundary)
  const positioned = useRef(false)
  const [messages, setMessages] = useState<ChatMessage[]>()
  const [earlier, setEarlier] = useState(false)
  const [paging, setPaging] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pageError, setPageError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [compactEmpty, setCompactEmpty] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const list = useRef<HTMLDivElement>(null)
  const previousHeight = useRef(0)
  const historyRequest = useRef<AbortController | null>(null)
  useEffect(() => () => historyRequest.current?.abort(), [])
  const stick = useRef(!target)
  const viewport = useRef({ width: 0, height: 0 })
  const follow = useCallback(() => {
    if (stick.current && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [])
  // 附件预览、输入框换行和软键盘都会改变可用高度。只在原本位于底部时跟随。
  useEffect(() => {
    if (!list.current) return
    const node = list.current
    const observer = new ResizeObserver(() => {
      viewport.current = { width: node.clientWidth, height: node.clientHeight }
      setCompactEmpty(node.clientHeight < 160)
      follow()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [follow])
  const followed = useRef(0)
  const latest = Math.max(sent, chat?.latest ?? 0)
  const last = messages?.at(-1)?.id ?? 0
  const loaded = messages !== undefined

  useEffect(() => {
    if (loaded && (last >= latest || (!atBottom && sent <= last))) return
    const controller = new AbortController()
    async function update() {
      try {
        const request = (query: { after?: number; around?: number }) =>
          chatRequest<MessagePage>('messages', viewer, { peer, ...query }, controller.signal)
        let result = await request(last ? { after: last } : { around: !sent && target ? target : undefined })
        // A reply from a distant search result can be many pages behind. Keep the old
        // window visible while resolving the latest page, without skipping a gap in-place.
        const distant = last > 0 && result.more && sent > (result.messages.at(-1)?.id ?? last)
        if (distant) result = await request({})
        if (controller.signal.aborted) return
        if (distant) {
          // A slower "load earlier" belongs to the old window and must not prepend a disjoint page.
          historyRequest.current?.abort()
          previousHeight.current = 0
          setPageError(false)
          setPaging(false)
        }
        if (!last || distant) setEarlier(result.more)
        setMessages(old => last && !distant ? [...(old ?? []), ...result.messages] : result.messages)
        setFailed(false)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    void update()
    return () => controller.abort()
  }, [viewer, peer, last, loaded, latest, retry, target, atBottom, sent])

  async function loadEarlier() {
    if (paging || !messages?.length) return
    const controller = new AbortController()
    historyRequest.current = controller
    setPaging(true)
    setPageError(false)
    try {
      const result = await chatRequest<MessagePage>('messages', viewer, { peer, before: messages[0].id }, controller.signal)
      if (controller.signal.aborted) return
      previousHeight.current = list.current?.scrollHeight ?? 0
      setMessages(old => [...result.messages, ...(old ?? [])])
      setEarlier(result.more)
    } catch {
      if (!controller.signal.aborted) setPageError(true)
    } finally {
      if (!controller.signal.aborted) setPaging(false)
    }
  }

  useLayoutEffect(() => {
    const node = list.current
    if (!node) return
    if (sent > followed.current && last >= sent) {
      followed.current = sent
      positioned.current = true
      previousHeight.current = 0
      stick.current = true
      node.scrollTop = node.scrollHeight
      setAtBottom(true)
    } else if (target && messages && !positioned.current) {
      positioned.current = true
      const item = node.querySelector('[data-message="' + target + '"]')
      if (item) node.scrollTop += item.getBoundingClientRect().top - node.getBoundingClientRect().top - 68
      stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
      setAtBottom(stick.current)
    } else if (previousHeight.current) {
      node.scrollTop += node.scrollHeight - previousHeight.current
      previousHeight.current = 0
    } else if (stick.current) {
      node.scrollTop = node.scrollHeight
      setAtBottom(true)
    }
  }, [messages, target, sent, last])
  useReadReceipts(list, viewer, peer, messages, refresh)
  return <>
    <div ref={list} role="log" tabIndex={0} aria-label="消息记录" className="no-scrollbar! flex min-h-12 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain pb-3 [overflow-anchor:none]"
      onScroll={event => {
        const node = event.currentTarget
        // Resizing may emit a scroll before ResizeObserver restores the last line.
        if (node.clientWidth !== viewport.current.width || node.clientHeight !== viewport.current.height) return
        stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
        setAtBottom(stick.current)
      }}>
      {pageError ? <ChatError title="历史消息加载失败" retry={loadEarlier} /> : earlier && (
        <Button type="button" variant="ghost" size="sm" className="self-center" onClick={loadEarlier} disabled={paging}>
          {paging && <Spinner data-icon="inline-start" />}查看更早消息
        </Button>
      )}
      {!messages && !failed && <div role="status" aria-label="正在加载消息" className="flex flex-col gap-4">
        <Skeleton className="h-10 w-1/3" /><Skeleton className="h-10 w-1/2 self-end" />
      </div>}
      {messages?.length === 0 && (compactEmpty
        ? <p className="m-auto text-xs text-muted-foreground">还没有消息</p>
        : <EmptyState title="还没有消息" desc="发条消息，或关联一项共同任务" />)}
      {messages?.map((message, index) => {
        const next = messages[index + 1]
        return <Fragment key={message.id}>
          {!sent && message.id === boundary && <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <Separator className="flex-1" />以下为新消息<Separator className="flex-1" />
          </div>}
          <ChatLine message={message} peer={peer} onLoad={follow} actions={actions} highlight={anchor === message.id}
            task={message.task ? work.tasks.get(message.task) : undefined}
            showDay={!index || !isSameDay(messages[index - 1].time, message.time)}
            showTime={!next || next.mine !== message.mine || !isSameMinute(next.time, message.time)} />
        </Fragment>
      })}
    </div>
    {failed && <ChatError title="消息加载失败" retry={() => setRetry(n => n + 1)} />}
    {(!atBottom || !!chat?.unread) && <div className="flex shrink-0 flex-wrap justify-center gap-2 pb-2">
      {!!chat?.unread && <Button type="button" variant="secondary" size="sm" onClick={() => actions.jump(chat.firstUnread)}>
        {chat.unread} 条未读
      </Button>}
      {!atBottom && <Button type="button" variant="outline" size="sm" onClick={() => actions.jump(0)}>
        <ArrowDown data-icon="inline-start" />回到最新
      </Button>}
    </div>}
  </>
}
