import { useRef, useState } from 'react'
import { MessageSquare, Pin, Search, Trash2 } from 'lucide-react'
import { EmployeeMarkdown } from '@/pages/admin/digital-employee/EmployeeMarkdown'
import { contactPreviewText } from '@/pages/admin/digital-employee/employeeInbox'
import { SidebarMenuButton } from '@/components/ui/sidebar'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { RowMenu } from '@/components/row-menu'
import { ContextMenuItem } from '@/components/ui/context-menu'
import { AlertDialogContent } from '@/components/dialog-content'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { BubbleContent } from '@/components/ui/bubble'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import type { AssistantMessage } from './assistant-context'

export type Conversation = { id: string; title: string; pending?: boolean; pages?: number; summary?: string; summarized?: number; messages: AssistantMessage[] }

export function AssistantMessageBody({ message }: { message: AssistantMessage }) {
  return message.role === 'assistant'
    ? <BubbleContent><EmployeeMarkdown text={message.text} /></BubbleContent>
    : <BubbleContent className="whitespace-pre-wrap wrap-anywhere">{message.text}</BubbleContent>
}

export function ConversationList({ rooms, main, room, busy, select, forget }: {
  rooms: Conversation[]; main?: string; room?: string; busy: boolean
  select: (id?: string) => void; forget: (id: string) => void
}) {
  const search = useRef<HTMLInputElement>(null)
  const [target, setTarget] = useState<string>()
  const removing = rooms.find(r => r.id === target)
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const rows = rooms.map(r => ({
    ...r, preview: contactPreviewText(r.messages.at(-1)?.text?.slice(0, 256)).replace(/\s+/g, ' '),
  })).filter(r => !term || [r.title, r.preview].some(value => value.toLowerCase().includes(term)))
  const pinned = rows.find(r => r.id === main)
  function row(r: typeof rows[number]) {
    const selected = room === r.id
    return <div key={r.id} className="flex min-w-0 shrink-0">
      <RowMenu label={'操作会话 ' + r.title} items={
        <ContextMenuItem variant="destructive" disabled={busy} onSelect={() => setTarget(r.id)}>
          <Trash2 aria-hidden="true" />删除对话
        </ContextMenuItem>
      }>
        <SidebarMenuButton type="button" size="lg" isActive={selected} aria-current={selected || undefined}
          className="min-w-0 flex-1" disabled={busy} title={r.title} aria-label={r.title} aria-haspopup="menu"
          aria-keyshortcuts="Shift+F10" onClick={() => { setQuery(''); select(r.id) }}>
          {r.id === main ? <Pin aria-hidden="true" /> : <MessageSquare aria-hidden="true" />}
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate">{r.title}</span>
            <span className="truncate text-xs font-normal text-muted-foreground">{r.pending ? '等待确认' : r.preview}</span>
          </span>
        </SidebarMenuButton>
      </RowMenu>
    </div>
  }
  return <>
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-medium">历史对话</h3>
      <span className="text-xs tabular-nums text-muted-foreground">{rows.length} 个会话</span>
    </div>
    {!!rooms.length && <InputGroup className="shrink-0 bg-background!">
      <InputGroupInput ref={search} type="search" aria-label="搜索会话" placeholder="搜索标题或摘要" value={query}
        onChange={event => setQuery(event.target.value)} />
      <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
    </InputGroup>}
    <div className="-mx-1 flex min-h-0 flex-col gap-1 overflow-auto overscroll-contain p-1">
      {!rows.length && <Empty><EmptyHeader><EmptyTitle>{term ? '没有匹配的会话' : '还没有对话'}</EmptyTitle></EmptyHeader>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => term ? setQuery('') : select()}>
          {term ? '清空搜索' : '开始对话'}
        </Button>
      </Empty>}
      {pinned && <><span className="text-xs text-muted-foreground">主会话</span>{row(pinned)}</>}
      {rows.length > (pinned ? 1 : 0) && <>
        <span className="text-xs text-muted-foreground">最近对话</span>
        {rows.filter(r => r.id !== main).map(row)}
      </>}
    </div>
    <AlertDialog open={!!removing} onOpenChange={open => { if (!open) setTarget(undefined) }}>
      <AlertDialogContent size="sm" returnFocusTo={() => search.current}>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden="true" /></AlertDialogMedia>
          <AlertDialogTitle>删除对话？</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">「{removing?.title}」和相关跟进事项将永久删除。引用这段对话的已学技能会暂停，失去全部来源的技能会删除。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel type="button" variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction type="button" variant="destructive" disabled={busy || !removing}
            onClick={() => { if (removing && !busy) forget(removing.id) }}>删除</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
