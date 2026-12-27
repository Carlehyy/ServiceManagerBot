import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { format, isToday, isYesterday, isSameDay, isSameMinute } from 'date-fns'
import { ArrowDown, Send } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Message, MessageContent, MessageFooter } from '@/components/ui/message'
import { Skeleton } from '@/components/ui/skeleton'
import { chatRequest, type ChatMessage, type MessagePage, type RecentChat } from '@/lib/team-chat'
import { Attachment } from './Attachment'
import { Composer } from './Composer'
import { ChatError } from './Contacts'

type Pair = { viewer: string; peer: string }

function Day({ time }: { time: number }) {
  return <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
    <Separator className="flex-1" />
    <time dateTime={format(time, 'yyyy-MM-dd')}>{isToday(time) ? '今天' : isYesterday(time) ? '昨天' : format(time, 'yyyy 年 M 月 d 日')}</time>
    <Separator className="flex-1" />
  </div>
}

const ChatLine = memo(function ChatLine({ message, peer, showDay, showTime, onLoad }: {
  message: ChatMessage
  peer: string
  showDay: boolean
  showTime: boolean
  onLoad: () => void
}) {
  const align = message.mine ? 'end' : 'start'
  return <>
    {showDay && <Day time={message.time} />}
    <Message align={align}>
      <MessageContent className="@container gap-1">
        {message.files?.map(file => <Attachment key={file.id} file={file} align={align} onLoad={onLoad} />)}
        {message.text && <Bubble variant={message.mine ? 'default' : 'muted'} align={align}>
          <BubbleContent className="whitespace-pre-wrap wrap-anywhere">
            <span className="sr-only">{message.mine ? '我' : peer}：</span>{message.text}
          </BubbleContent>
        </Bubble>}
        {showTime && <MessageFooter>
          <time dateTime={new Date(message.time).toISOString()}>{format(message.time, 'HH:mm')}</time>
        </MessageFooter>}
      </MessageContent>
    </Message>
  </>
})

export function Thread({ viewer, peer, chat, refresh }: Pair & { chat?: RecentChat; refresh: () => void }) {
  const [messages, setMessages] = useState<ChatMessage[]>()
  const [earlier, setEarlier] = useState(false)
  const [paging, setPaging] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pageError, setPageError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [atBottom, setAtBottom] = useState(true)
  const [visible, setVisible] = useState(!document.hidden)
  const list = useRef<HTMLDivElement>(null)
  const previousHeight = useRef(0)
  const stick = useRef(true)
  const follow = useCallback(() => {
    if (stick.current && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [])
  // 附件预览、输入框换行和软键盘都会改变可用高度。只在原本位于底部时跟随。
  useEffect(() => {
    if (!list.current) return
    const observer = new ResizeObserver(follow)
    observer.observe(list.current)
    return () => observer.disconnect()
  }, [follow])
  const latest = chat?.latest ?? 0
  const last = messages?.at(-1)?.id ?? 0
  const loaded = messages !== undefined

  useEffect(() => {
    if (loaded && last >= latest) return
    const controller = new AbortController()
    async function update() {
      try {
        const result = await chatRequest<MessagePage>('messages', viewer, { peer, after: last || undefined }, controller.signal)
        if (controller.signal.aborted) return
        if (!last) setEarlier(result.more)
        setMessages(old => last ? [...(old ?? []), ...result.messages] : result.messages)
        setFailed(false)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    void update()
    return () => controller.abort()
  }, [viewer, peer, last, loaded, latest, retry])

  async function loadEarlier() {
    if (paging || !messages?.length) return
    setPaging(true)
    setPageError(false)
    try {
      const result = await chatRequest<MessagePage>('messages', viewer, { peer, before: messages[0].id })
      previousHeight.current = list.current?.scrollHeight ?? 0
      setMessages(old => [...result.messages, ...(old ?? [])])
      setEarlier(result.more)
    } catch {
      setPageError(true)
    } finally {
      setPaging(false)
    }
  }

  useLayoutEffect(() => {
    const node = list.current
    if (!node) return
    if (previousHeight.current) {
      node.scrollTop += node.scrollHeight - previousHeight.current
      previousHeight.current = 0
    } else if (stick.current) {
      node.scrollTop = node.scrollHeight
      setAtBottom(true)
    }
  }, [messages])

  useEffect(() => {
    const changed = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])

  // 隐藏页面、翻看旧记录或尚在追赶未收取的消息时，都不清未读数。
  useEffect(() => {
    if (!chat?.unread || !visible || !atBottom || last < chat.latest || document.hidden) return
    const controller = new AbortController()
    chatRequest('read', viewer, { peer, through: last }, controller.signal)
      .then(() => { if (!controller.signal.aborted) refresh() })
      .catch(() => { /* 下次收到未读计数时重试 */ })
    return () => controller.abort()
  }, [viewer, peer, chat, last, refresh, visible, atBottom])

  return <Composer viewer={viewer} peer={peer} sent={() => { stick.current = true; refresh() }}>
    <div ref={list} role="log" aria-label="消息记录" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain py-4 [overflow-anchor:none]"
      onScroll={event => {
        const node = event.currentTarget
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
      {messages?.length === 0 && <EmptyState title="还没有消息" desc="可以发一条消息、图片或文件" />}
      {messages?.map((message, index) => {
        const next = messages[index + 1]
        return <ChatLine key={message.id} message={message} peer={peer} onLoad={follow}
          showDay={!index || !isSameDay(messages[index - 1].time, message.time)}
          showTime={!next || next.mine !== message.mine || !isSameMinute(next.time, message.time)} />
      })}
    </div>
    {failed && <ChatError title="消息加载失败" retry={() => setRetry(n => n + 1)} />}
    {!atBottom && <Button type="button" variant="outline" size="sm" className="self-center"
      onClick={() => list.current?.scrollTo({ top: list.current.scrollHeight })}>
      <ArrowDown data-icon="inline-start" />{chat?.unread ? `${chat.unread} 条新消息` : '回到最新'}
    </Button>}
  </Composer>
}
