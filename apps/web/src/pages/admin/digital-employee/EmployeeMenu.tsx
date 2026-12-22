import { useRef, useState, type ReactNode, type MouseEvent } from 'react'
import { toast } from 'sonner'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { botApi } from '@/lib/botApi'
import type { AcpWorkspaceView } from '../users/acpWorkspace'
import { AcpWorkspaceProvider, AssistantShortcut } from '../users/AcpWorkspacePanels'
import type { DigitalEmployeeAgent } from './digitalEmployeeApi'

export function RowMenu({ label, children, items }: { label: string; children: ReactNode; items: ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const show = (event: MouseEvent) => { event.preventDefault(); setOpen(true) }
  return <div ref={row} className="relative flex min-w-0 flex-1 items-center" onContextMenu={show}
    onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); setOpen(true) } }}>
    {children}
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none absolute inset-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label={label} align="end" onCloseAutoFocus={event => {
        event.preventDefault()
        if (!document.activeElement?.closest('[role=dialog] input, [role=alertdialog]')) row.current?.querySelector('button')?.focus()
      }}>{items}</DropdownMenuContent>
    </DropdownMenu>
  </div>
}

type Action = 'enable' | 'disable' | 'edit'
export function AgentMenu({ agent, children, create, reload }: {
  agent: DigitalEmployeeAgent; children: ReactNode; create?: (id: string) => void; reload: () => void
}) {
  const [dialog, setDialog] = useState<{ workspace: AcpWorkspaceView; action: Action }>()
  const manage = async (action: Action) => {
    const progress = toast.loading('正在读取助手配置…')
    try {
      const workspace = await botApi<AcpWorkspaceView>('GET', '/acp/workspace', undefined)
      if (!workspace.agents.some(a => a.id === agent.id) || !workspace.profiles.some(p => p.id === agent.id) || workspace.sharedProfiles?.some(p => p.id === agent.id))
        throw Error()
      setDialog({ workspace, action })
    } catch { toast.error('无法编辑该助手，请刷新名册后重试') }
    finally { toast.dismiss(progress) }
  }
  return <>
    <RowMenu label={agent.name + ' 的助手操作'} items={<>
      <DropdownMenuItem disabled={!create || agent.enabled === false || agent.online === false} onSelect={() => create?.(agent.id)}>新建会话</DropdownMenuItem>
      {!agent.shared && agent.description !== 'OpenBot' && <>
        <DropdownMenuItem onSelect={() => void manage('edit')}>编辑助手</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void manage(agent.enabled === false ? 'enable' : 'disable')}>{agent.enabled === false ? '启用助手' : '停用助手'}</DropdownMenuItem>
      </>}
      <DropdownMenuItem asChild><a href="/assistants">助手管理</a></DropdownMenuItem>
    </>}>{children}</RowMenu>
    {dialog && <AcpWorkspaceProvider workspace={dialog.workspace} disabled={false} onChange={async () => { setDialog(undefined); reload() }}>
      <AssistantShortcut agentId={agent.id} action={dialog.action} close={() => setDialog(undefined)} />
    </AcpWorkspaceProvider>}
  </>
}
