import { useRef, useState } from 'react'
import { ArrowLeft, MessagesSquare, Search } from 'lucide-react'
import { AccountAvatar } from '@/components/account-avatar'
import { EmptyState } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useChatInbox } from '@/lib/team-chat'
import { ChatError, Contacts } from './Contacts'
import { Thread } from './Thread'

export default function TeamChat({ viewer, onUnread }: { viewer: string; onUnread: (count: number) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [peer, select] = useState<string>()
  const { recent, selected, failed, refresh } = useChatInbox(viewer, onUnread, true, peer)
  const contact = selected?.contact
  const chat = recent?.find(item => item.username === peer)
  return <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 grid-rows-1 md:grid-cols-[minmax(14rem,29%)_minmax(0,1fr)] xl:grid-cols-[19rem_minmax(0,1fr)]">
    <Contacts input={input} viewer={viewer} peer={peer} recent={recent} select={select} failed={failed} refresh={refresh} />
    {!peer ? <div className="hidden items-center justify-center md:flex">
      <EmptyState icon={<MessagesSquare />} title="与同事私聊"
        desc="按姓名或工号查找同事，发送消息、图片或文件"
        action={<Button type="button" variant="outline" onClick={() => input.current?.focus()}>
          <Search data-icon="inline-start" />查找同事
        </Button>} />
    </div> : <section aria-label="私聊" className="flex min-h-0 min-w-0 flex-col md:pl-5">
      <header className="flex items-center gap-3 border-b pb-3">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="返回会话列表" className="md:hidden" onClick={() => select(undefined)}>
          <ArrowLeft />
        </Button>
        {contact ? <>
          <AccountAvatar name={contact.name} avatarRef={contact.avatarRef} size="lg" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <h2 className="truncate font-semibold">{contact.name}</h2>
              <Badge variant={contact.online ? 'success-light' : 'outline'}>{contact.online ? '在线' : '离线'}</Badge>
            </div>
            <span className="truncate text-xs text-muted-foreground">{contact.username}</span>
          </div>
        </> : <span>{peer}</span>}
      </header>
      {failed && <ChatError title="会话更新失败" retry={refresh} />}
      {!selected ? !failed && <Skeleton className="h-20 w-full" /> : !contact ?
        <EmptyState title="该成员已不可用" /> :
        <Thread key={peer} viewer={viewer} peer={peer} chat={chat} refresh={refresh} />}
    </section>}
  </div>
}
