import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, Ellipsis, FileSearch, MessagesSquare, Pin, PinOff, Search, UserRound } from 'lucide-react'
import { toast } from 'sonner'
import { AccountAvatar } from '@/components/account-avatar'
import { EmptyState } from '@/components/layout'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { chatRequest, useChatInbox, type Contact, type ChatMessage, type ChatAttachment, type RecentChat } from '@/lib/team-chat'
import { editable, type Editor, type ProjectWorkspace, type Row } from '../model'
import type { ChatDrafts, Draft } from '@/lib/team-chat-drafts'
import { chatAddress, sharedWork } from './conversation'
import { ChatPanel, type Panel } from './ChatPanels'
import { Composer } from './Composer'
import { ChatError, Contacts } from './Contacts'
import { SaveFile } from './SaveFile'
import { Thread } from './Thread'

const shortcuts = [
  { panel: 'search', icon: Search, label: '搜索记录', title: '搜索聊天记录' },
  { panel: 'files', icon: FileSearch, label: '文件', title: '查找文件' },
  { panel: 'profile', icon: UserRound, label: '成员资料', title: '成员资料' },
] as const

type Props = {
  noticeSlot?: (node: HTMLDivElement | null) => void
  viewer: string
  onUnread: (count: number) => void
  peer: string
  drafts: ChatDrafts
  data?: ProjectWorkspace
  failedProjects: boolean
  refreshProjects: () => void
  edit: (editor: Editor) => void
}

export default function TeamChat(props: Props) {
  const { viewer, onUnread, peer, drafts, data } = props
  const input = useRef<HTMLInputElement>(null)
  const fromList = useRef(false)
  const all = useSyncExternalStore(drafts.subscribe, drafts.read, drafts.read)
  const { recent, selected, failed, refresh } = useChatInbox(viewer, onUnread, true, peer || undefined)
  const contact = selected?.contact
  const chat = recent?.find(item => item.username === peer)
  function select(name: string) {
    if (!peer) {
      fromList.current = true
      location.hash = chatAddress(name)
    } else if (peer !== name) location.replace(chatAddress(name))
  }
  function back() {
    if (fromList.current) history.back()
    else location.replace(chatAddress())
  }
  return <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)_fit-content(25%)] gap-x-4 @min-[42rem]/chat:grid-cols-[clamp(18rem,28%,21rem)_minmax(0,1fr)]">
    <Contacts input={input} viewer={viewer} peer={peer} recent={recent} select={select} failed={failed} refresh={refresh}
      projects={data?.projects ?? []} drafts={all} current={contact} retryProjects={props.failedProjects ? props.refreshProjects : undefined} />
    <Frame spacing="sm" dense role="region" aria-label="私聊"
      className={'@container/thread min-w-0 overflow-hidden @min-[42rem]/chat:col-start-2 @min-[42rem]/chat:row-span-2 @min-[42rem]/chat:row-start-1 '
        + (peer ? 'flex' : 'hidden @min-[42rem]/chat:flex')}>
      {!peer ? <>
        <FrameHeader>
          <div className="flex min-h-10 items-center"><FrameTitle>私聊</FrameTitle></div>
        </FrameHeader>
        <FramePanel className="flex flex-1 items-center justify-center">
          <EmptyState icon={<MessagesSquare />} title="选择同事开始沟通"
            desc="在左侧选择会话，或按项目查找负责人"
            action={<Button type="button" variant="outline" onClick={() => input.current?.focus()}>
              <Search data-icon="inline-start" />搜索同事
            </Button>} />
        </FramePanel>
      </> : !selected || !contact ?
        <FramePanel className="flex flex-1 items-center justify-center">
          {failed ? <ChatError title="会话更新失败" retry={refresh} /> : !selected ?
            <Skeleton className="h-20 w-full" /> :
            <EmptyState title="该成员已不可用" action={<Button type="button" variant="outline" onClick={back}>返回会话列表</Button>} />}
        </FramePanel> :
        <Conversation key={peer} {...props} contact={contact} back={back} chat={chat} refresh={refresh} failed={failed} draft={all.get(peer)} />}
    </Frame>
    <div ref={props.noticeSlot} className="no-scrollbar! col-start-1 row-start-2 min-h-0 min-w-0 overflow-y-auto overscroll-contain pt-2 empty:hidden" />
  </div>
}

function Conversation({ viewer, peer, drafts, data, failedProjects, edit, refreshProjects, contact, chat, back, refresh, failed, draft }: Props & {
  failed: boolean
  contact: Contact
  chat?: RecentChat
  back: () => void
  refresh: () => void
  draft?: Draft
}) {
  const [panel, show] = useState<Panel>()
  const [file, save] = useState<ChatAttachment>()
  const [cursor, navigate] = useState<{ id?: number; sent?: number; key: number }>({ key: 0 })
  const work = useMemo(() => sharedWork(data?.projects ?? [], peer), [data, peer])
  const actions = useMemo(() => ({
    jump(id?: number) {
      show(undefined)
      navigate(old => ({ id, key: old.key + 1 }))
    },
    open(task: Row) {
      show(undefined)
      edit({ type: 'detail', task })
    },
    reply({ id, text, mine, files }: ChatMessage) {
      const reply = { id, mine, text: text.slice(0, 120) || files?.[0]?.name || '[任务]' }
      drafts.write(peer, { text: '', ...drafts.read().get(peer), name: contact.name, reply, clientId: undefined })
    },
    create(text: string) {
      if (!data) return toast.error('请先加载项目信息', { action: { label: '重新加载', onClick: refreshProjects } })
      if (!data.projects.some(p => p.owned && editable(p)))
        return toast.info('请先创建一个可添加任务的项目', { action: { label: '新建项目', onClick: () => edit({ type: 'project' }) } })
      edit({ type: 'task', fromMessage: text })
    },
    save(file: ChatAttachment) {
      if (!data) return toast.error('请先加载项目信息', { action: { label: '重新加载', onClick: refreshProjects } })
      save(file)
    },
  }), [data, drafts, peer, edit, refreshProjects, contact.name])
  async function pin() {
    try {
      await chatRequest('pin', viewer, { peer, pinned: !chat?.pinned })
      refresh()
    } catch { toast.error('置顶设置未保存，请重试') }
  }
  return <>
    <FrameHeader className="min-w-0 shrink-0 flex-row items-center gap-2">
      <Button type="button" variant="ghost" size="icon-sm" aria-label="返回会话列表" className="@min-[42rem]/chat:hidden" onClick={back}>
        <ArrowLeft />
      </Button>
      <Button type="button" variant="ghost" size="icon" aria-label="查看成员资料" title="查看成员资料" onClick={() => show('profile')}>
        <AccountAvatar name={contact.name} avatarRef={contact.avatarRef} size="lg" />
      </Button>
      <div className="flex min-h-10 min-w-0 flex-1 flex-col justify-center gap-0.5">
        <div className="flex items-center gap-2">
          <FrameTitle className="truncate" title={contact.name}>{contact.name}</FrameTitle>
          <Badge variant={contact.online ? 'success-light' : 'outline'}>{contact.online ? '在线' : '离线'}</Badge>
        </div>
        {contact.name !== contact.username && <span className="truncate text-xs text-muted-foreground">{contact.username}</span>}
      </div>
      <div className="hidden items-center gap-1 md:@min-[22rem]/thread:flex" role="group" aria-label="会话工具">
        {shortcuts.map(({ panel, icon: Icon, label, title }) => (
          <Button key={panel} type="button" size="sm" variant="ghost" title={title} aria-label={title} onClick={() => show(panel)}>
            <Icon /><span className="hidden @min-[34rem]/thread:inline">{label}</span>
          </Button>
        ))}
      </div>
      <Button type="button" size="icon-sm" variant="ghost" aria-label="搜索聊天记录" title="搜索聊天记录"
        className="md:@min-[22rem]/thread:hidden" onClick={() => show('search')}><Search /></Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="会话操作" title="会话操作"><Ellipsis /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => show('profile')}><UserRound />查看成员资料</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => show('files')}><FileSearch />查找文件</DropdownMenuItem>
          <DropdownMenuItem disabled={!chat} onSelect={pin}>{chat?.pinned ? <><PinOff />取消置顶</> : <><Pin />置顶会话</>}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </FrameHeader>
    <FramePanel className="flex min-w-0 flex-1 flex-col">
      {failed && <ChatError title="会话更新失败" retry={refresh} />}
      <Composer name={contact.name} viewer={viewer} peer={peer} drafts={drafts} draft={draft} work={work}
        choose={() => show('tasks')} sent={id => {
          // Only explicit history jumps start a new window. A send advances the existing one.
          navigate(old => ({ key: old.key, sent: id }))
          refresh()
        }}>
        <Thread key={cursor.key} anchor={cursor.id} sent={cursor.sent} viewer={viewer} peer={peer}
          chat={chat} refresh={refresh} actions={actions} work={work} />
      </Composer>
    </FramePanel>
    {panel && <ChatPanel panel={panel} close={() => show(undefined)} viewer={viewer} contact={contact} work={work}
      loading={!data} retry={failedProjects ? refreshProjects : undefined} jump={actions.jump} pick={task => {
        if (panel === 'profile') return actions.open(task)
        show(undefined)
        drafts.write(peer, { text: '', ...drafts.read().get(peer), name: contact.name, task: task.id, clientId: undefined })
      }} />}
    {file && data && <SaveFile viewer={viewer} peer={peer} projects={data.projects} file={file} close={() => save(undefined)}
      create={() => { save(undefined); edit({ type: 'project' }) }} />}
  </>
}
