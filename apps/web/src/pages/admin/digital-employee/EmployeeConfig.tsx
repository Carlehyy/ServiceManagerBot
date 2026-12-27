import { supportsLocalConfig } from '../../../../../smbot/src/agent/acp/presets'
import { Blocks, ChevronDown, Plug, RefreshCw, type LucideIcon } from 'lucide-react'
import { useContext, useEffect, useState, type ReactNode } from 'react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Skeleton } from '@/components/ui/skeleton'
import { botApi } from '@/lib/botApi'
import { daemonErrorText, hostAgentConfig, type AcpAgentConfig, type AcpWorkspaceView } from '../users/acpWorkspace'
import type { DigitalEmployeeAgent } from './digitalEmployeeApi'
import { EmployeeCatalogContext, catalogKey } from './useEmployeeCatalog'
import { ownedProfile } from './useEmployeeSettings'

export function canViewConfig(agent?: DigitalEmployeeAgent | null) {
  return agent?.shared === false && supportsLocalConfig(agent.description)
}

export async function readEmployeeConfig(agent: DigitalEmployeeAgent, snapshot?: AcpWorkspaceView) {
  if (!canViewConfig(agent)) throw Error('仅助手所有者可查看运行环境')
  const workspace = snapshot ?? await botApi<AcpWorkspaceView>('GET', '/acp/workspace')
  const profile = ownedProfile(agent, workspace)
  return hostAgentConfig(workspace.revision, profile.hostId, profile.preset)
}

export function ConfigSection({ title, icon: Icon, detail, children, ...props }: {
  title: string; icon: LucideIcon; detail?: ReactNode; children: ReactNode
  defaultOpen?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void
}) {
  return <Collapsible className="flex min-w-0 flex-col gap-2 border-t pt-3" {...props}>
    <CollapsibleTrigger asChild>
      <Button variant="ghost" size="sm" type="button" className="group w-full justify-start gap-2">
        <Icon aria-hidden /><span className="flex-1 text-start">{title}</span>{detail}
        <ChevronDown aria-hidden className="group-aria-expanded:rotate-180" />
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent className="flex min-w-0 flex-col gap-3">{children}</CollapsibleContent>
  </Collapsible>
}

export function EmployeeConfig({ agent, workspace }: { agent: DigitalEmployeeAgent; workspace: AcpWorkspaceView }) {
  const catalog = useContext(EmployeeCatalogContext)
  const [retry, refresh] = useState(0)
  const [config, setConfig] = useState<AcpAgentConfig>()
  const [error, setError] = useState('')
  const { id, name, description, shared, online } = agent
  useEffect(() => {
    let current = true
    setError('')
    setConfig(undefined)
    if (online === false) return
    void readEmployeeConfig({ id, name, description, shared }, workspace).then(
      value => { if (current) setConfig(value) },
      reason => { if (current) setError(daemonErrorText(reason, '无法读取配置，请检查助手和电脑状态')) },
    )
    return () => { current = false }
  }, [id, name, description, shared, retry, workspace, online])

  const runtime = description === 'deepseek' && catalogKey(agent) ? catalog : null
  const extra = [...new Set(runtime?.state?.skills)].filter(skill => !config?.skills.some(item => item.name === skill))
  const count = (config?.skills.length ?? 0) + extra.length
  const total = (n: number) => config && <Badge variant="outline" className="tabular-nums">{n}</Badge>
  const refreshButton = <Button type="button" size="sm" variant="outline" className="self-start"
    onClick={() => { refresh(n => n + 1); runtime?.refresh() }}><RefreshCw />{error ? '重试' : '刷新'}</Button>
  const status = online === false ? <p className="text-muted-foreground">电脑离线，连接后可查看</p>
    : error ? <><p role="alert">{error}</p>{refreshButton}</>
    : <div role="status" aria-label="正在读取助手能力"><Skeleton className="h-10" /></div>
  return <>
    <ConfigSection title="Skills" icon={Blocks} detail={total(count)}>
      {!config ? status : <>
        {count > 0 ? <ul className="flex flex-col gap-3">
          {config.skills.map(skill => <li key={skill.name}>
            <p className="font-medium">{skill.name}</p>
            {skill.description && <p className="text-xs text-muted-foreground">{skill.description}</p>}
          </li>)}
          {extra.map(skill => <li key={skill} className="font-medium">{skill}</li>)}
        </ul> : !runtime || runtime.state?.ids ? <p className="text-muted-foreground">暂无可用技能</p> : null}
        {runtime?.state?.error ? <p role="alert">未能读取运行时技能</p>
          : runtime && !runtime.state?.ids && <Skeleton className="h-6" />}
        {refreshButton}
      </>}
    </ConfigSection>
    {config?.mcpSupported !== false && <ConfigSection title="MCP 服务" icon={Plug} detail={total(config?.mcp.length ?? 0)}>
      {!config ? status : <>
        {config.mcp.length ? <ul className="flex flex-col gap-2">{config.mcp.map(server =>
          <li key={server.name} className="flex items-center justify-between gap-2">
            {server.name}<Badge variant={server.enabled ? 'success-light' : 'outline'}>{server.enabled ? '已启用' : '已停用'}</Badge>
          </li>)}</ul> : <p className="text-muted-foreground">暂无 MCP 服务</p>}
        {refreshButton}
      </>}
    </ConfigSection>}
  </>
}
