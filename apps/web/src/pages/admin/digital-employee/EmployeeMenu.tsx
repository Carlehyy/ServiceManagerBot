import { useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Input } from '@/components/ui/input'
import { Check, FolderInput, Mail, MoreHorizontal, Pencil, Pin, PinOff, Plus, Power, Trash2 } from 'lucide-react'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, ContextMenuSeparator, ContextMenuCheckboxItem,
  ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from '@/components/ui/context-menu'
import { Button } from '@/components/ui/button'
import { botApi } from '@/lib/botApi'
import { api } from '@/lib/api'
import type { AcpWorkspaceView } from '../users/acpWorkspace'
import { AcpWorkspaceProvider, AssistantShortcut } from '../users/AcpWorkspacePanels'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAgent } from './digitalEmployeeApi'

export function RowMenu({ label, children, items }: { label: string; children: ReactNode; items: ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  return <ContextMenu onOpenChange={setOpen}>
    <ContextMenuTrigger asChild>
      <div ref={row} data-highlighted={open || undefined} className="relative flex min-w-0 flex-1 items-center rounded-md data-highlighted:bg-accent data-highlighted:ring-1 data-highlighted:ring-inset data-highlighted:ring-ring"
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          const box = event.currentTarget.getBoundingClientRect()
          event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.bottom }))
        }}>{children}</div>
    </ContextMenuTrigger>
    <ContextMenuContent aria-label={label} onCloseAutoFocus={event => {
      event.preventDefault()
      if (!document.activeElement?.closest('[role=dialog] input, [role=alertdialog]')) row.current?.querySelector('button')?.focus()
    }}>{items}</ContextMenuContent>
  </ContextMenu>
}

type Action = 'enable' | 'disable' | 'edit' | 'delete' | 'create'
export function AgentMenu({ agent, children, create, reload, target, groups = [] }: {
  groups?: string[]; agent?: DigitalEmployeeAgent; children?: ReactNode; create?: (id: string) => void; reload: () => void; target?: string
}) {
  const [group, setGroup] = useState<string>()
  const [dialog, setDialog] = useState<{ workspace: AcpWorkspaceView; action: Action }>()
  const read = () => botApi<AcpWorkspaceView>('GET', '/acp/workspace')
  const manage = async (action: Action) => {
    try {
      const workspace = await read()
      if (agent && (!workspace.agents.some(a => a.id === agent.id) || !workspace.profiles.some(p => p.id === agent.id) || workspace.sharedProfiles?.some(p => p.id === agent.id)))
        throw Error()
      setDialog({ workspace, action })
    } catch { toast.error('无法读取助手配置，请稍后重试') }
  }
  const change = async (route: string, data: object) => {
    try { await api('PATCH', DIGITAL_EMPLOYEE_PATH + route, data); reload() }
    catch (error) { toast.error(error instanceof Error ? error.message : '操作失败，请重试') }
  }
  const owner = agent && !agent.shared && agent.description !== 'OpenBot'
  return <>
    {!agent ? <Button type="button" size="icon" variant="outline" aria-label="新增助手" title="新增助手" onClick={() => void manage('create')}><Plus /></Button> :
    <RowMenu label={agent.name + ' 的助手操作'} items={<>
      <ContextMenuItem disabled={!create || agent.enabled === false || agent.online === false} onSelect={() => create?.(agent.id)}><Plus />新建会话</ContextMenuItem>
      <ContextMenuItem disabled={!target} onSelect={() => void change('/conversations/' + encodeURIComponent(target!), { manualUnread: true })}><Mail />标为未读</ContextMenuItem>
      {owner && <ContextMenuItem onSelect={() => void manage('edit')}><Pencil />编辑助手</ContextMenuItem>}
      <ContextMenuItem onSelect={() => void change('/agents/' + encodeURIComponent(agent.id), { pinned: !agent.pinned })}>
        {agent.pinned ? <PinOff /> : <Pin />}{agent.pinned ? '取消固定' : '固定顶部'}
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger><FolderInput />移动到分组</ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {groups.map(name => <ContextMenuItem key={name} disabled={name === agent.group}
            onSelect={() => void change('/agents/' + encodeURIComponent(agent.id), { group: name })}>
            {name === agent.group && <Check />}{name}
          </ContextMenuItem>)}
          {agent.group && <ContextMenuItem onSelect={() => void change('/agents/' + encodeURIComponent(agent.id), { group: '' })}>移出分组</ContextMenuItem>}
          {!!groups.length && <ContextMenuSeparator />}
          <ContextMenuItem onSelect={() => setGroup('')}><Plus />新建分组</ContextMenuItem>
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuCheckboxItem checked={!!agent.smartTitle}
        onCheckedChange={smartTitle => void change('/agents/' + encodeURIComponent(agent.id), { smartTitle })}>
        用首选对话模型生成标题
      </ContextMenuCheckboxItem>
      {owner && <ContextMenuSub>
        <ContextMenuSubTrigger><MoreHorizontal />更多选项</ContextMenuSubTrigger>
        <ContextMenuSubContent>
          <ContextMenuItem onSelect={() => void manage(agent.enabled === false ? 'enable' : 'disable')}><Power />{agent.enabled === false ? '启用助手' : '禁用助手'}</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onSelect={() => void manage('delete')}><Trash2 />删除助手</ContextMenuItem>
        </ContextMenuSubContent>
      </ContextMenuSub>}
    </>}>{children}</RowMenu>}
    {agent && group !== undefined && <Dialog open onOpenChange={open => { if (!open) setGroup(undefined) }}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>新建分组</DialogTitle></DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={event => {
          event.preventDefault()
          if (!group.trim()) return
          void change('/agents/' + encodeURIComponent(agent.id), { group: group.trim() })
          setGroup(undefined)
        }}>
          <Input value={group} onChange={e => setGroup(e.target.value)} aria-label="分组名称" placeholder="分组名称" maxLength={24} />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setGroup(undefined)}>取消</Button>
            <Button disabled={!group.trim()}>移入分组</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
    {dialog && <AcpWorkspaceProvider workspace={dialog.workspace} disabled={false} onChange={async () => {
      const workspace = await read()
      setDialog(current => current && { ...current, workspace })
      reload()
    }}>
      <AssistantShortcut contact={agent} agentId={agent?.id ?? ''} action={dialog.action} close={() => { setDialog(undefined); reload() }} />
    </AcpWorkspaceProvider>}
  </>
}
