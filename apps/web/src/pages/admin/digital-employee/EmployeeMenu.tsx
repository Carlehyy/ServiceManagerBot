import { lazy, Suspense, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Input } from '@/components/ui/input'
import { Archive, Check, Folder, FolderInput, FolderOutput, Mail, Pencil, Pin, PinOff, Plus, Power, Settings, Trash2 } from 'lucide-react'
import { employeeAgentBlock } from './employeeRoster'
import { RowMenu } from '@/components/row-menu'
import { ContextMenuItem, ContextMenuSeparator,
  ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from '@/components/ui/context-menu'
import { Button } from '@/components/ui/button'
import { botApi } from '@/lib/botApi'
import { api } from '@/lib/api'
import type { AcpWorkspaceView } from '../users/acpWorkspace'
import { Spinner } from '@/components/spinner'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAgent } from './digitalEmployeeApi'

// 只有打开管理弹窗时才加载助手管理模块，名册和聊天不依赖它。
const AcpWorkspaceProvider = lazy(() => import('../users/AcpWorkspacePanels').then(m => ({ default: m.AcpWorkspaceProvider })))
const AssistantShortcut = lazy(() => import('../users/AcpWorkspacePanels').then(m => ({ default: m.AssistantShortcut })))

type Action = 'enable' | 'disable' | 'delete' | 'create'
export function AgentMenu({ agent, children, create, reload, edit, archives, target, groups = [] }: {
  archives?: (id: string) => void
  edit?: (id: string) => void; groups?: string[]; agent?: DigitalEmployeeAgent; children?: ReactNode; create?: (id: string) => void; reload: () => void; target?: string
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
  const owner = agent && agent.shared === false && agent.description !== 'OpenBot'
  return <>
    {!agent ? <Button type="button" size="icon" variant="outline" aria-label="新增助手" title="新增助手" onClick={() => void manage('create')}><Plus /></Button> :
    <RowMenu label={agent.name + ' 的助手操作'} items={<>
      {create && employeeAgentBlock(agent) !== 'disabled' && <ContextMenuItem disabled={agent.online === false} onSelect={() => create(agent.id)}><Plus />新建会话</ContextMenuItem>}
      {target && <ContextMenuItem onSelect={() => void change('/conversations/' + encodeURIComponent(target), { manualUnread: true })}><Mail />标为未读</ContextMenuItem>}
      {!owner && archives && <ContextMenuItem onSelect={() => archives(agent.id)}><Archive />已归档</ContextMenuItem>}
      {owner && edit && <ContextMenuItem onSelect={() => edit(agent.id)}><Pencil />编辑助手</ContextMenuItem>}
      <ContextMenuItem onSelect={() => void change('/agents/' + encodeURIComponent(agent.id), { pinned: !agent.pinned })}>
        {agent.pinned ? <PinOff /> : <Pin />}{agent.pinned ? '取消置顶' : '置顶助手'}
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger><Settings />更多选项</ContextMenuSubTrigger>
        <ContextMenuSubContent>
          <ContextMenuSub>
            <ContextMenuSubTrigger><FolderInput />移动到分组</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              {groups.map(name => <ContextMenuItem key={name} disabled={name === agent.group}
                onSelect={() => void change('/agents/' + encodeURIComponent(agent.id), { group: name })}>
                {name === agent.group ? <Check /> : <Folder />}<span className="max-w-48 truncate" title={name}>{name}</span>
              </ContextMenuItem>)}
              {agent.group && <ContextMenuItem onSelect={() => void change('/agents/' + encodeURIComponent(agent.id), { group: '' })}><FolderOutput />移出分组</ContextMenuItem>}
              {!!groups.length && <ContextMenuSeparator />}
              <ContextMenuItem onSelect={() => setGroup('')}><Plus />新建分组</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          {owner && <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => void manage(agent.enabled === false ? 'enable' : 'disable')}><Power />{agent.enabled === false ? '启用助手' : '停用助手'}</ContextMenuItem>
            <ContextMenuItem variant="destructive" onSelect={() => void manage('delete')}><Trash2 />删除助手</ContextMenuItem>
          </>}
        </ContextMenuSubContent>
      </ContextMenuSub>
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
    {dialog && <Suspense fallback={<Spinner className="fixed left-1/2 top-1/2" aria-label="正在加载助手管理" />}>
      <AcpWorkspaceProvider workspace={dialog.workspace} disabled={false} onChange={async () => {
        const workspace = await read()
        setDialog(current => current && { ...current, workspace })
        reload()
      }}>
        <AssistantShortcut agentId={agent?.id ?? ''} action={dialog.action} close={() => { setDialog(undefined); reload() }} />
      </AcpWorkspaceProvider>
    </Suspense>}
  </>
}
