import { useEffect, useState } from 'react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { botApi } from '@/lib/botApi'
import { daemonErrorText, hostAgentConfig, type AcpAgentConfig, type AcpWorkspaceView } from '../users/acpWorkspace'
import type { DigitalEmployeeAgent } from './digitalEmployeeApi'

export function canViewConfig(agent?: DigitalEmployeeAgent | null) {
  return agent?.shared === false && !!agent.description && agent.description !== 'OpenBot'
}

export async function readEmployeeConfig(agent: DigitalEmployeeAgent) {
  if (!canViewConfig(agent)) throw Error('仅助手所有者可查看运行环境')
  const workspace = await botApi<AcpWorkspaceView>('GET', '/acp/workspace')
  const profile = workspace.profiles.find(item => item.id === agent.id)
  if (!profile || profile.preset !== agent.description || workspace.sharedProfiles?.some(item => item.id === agent.id))
    throw Error('助手配置已变更，请刷新名册后重试')
  return hostAgentConfig(workspace.revision, profile.hostId, profile.preset)
}

export function EmployeeConfig({ agent }: { agent: DigitalEmployeeAgent }) {
  const [retry, refresh] = useState(0)
  const [config, setConfig] = useState<AcpAgentConfig>()
  const [error, setError] = useState('')
  const { id, name, description, shared } = agent
  useEffect(() => {
    let current = true
    setError('')
    setConfig(undefined)
    readEmployeeConfig({ id, name, description, shared }).then(
      value => { if (current) setConfig(value) },
      reason => { if (current) setError(daemonErrorText(reason, '无法读取配置，请检查助手和电脑状态')) },
    )
    return () => { current = false }
  }, [id, name, description, shared, retry])

  return <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-3 text-sm wrap-anywhere">
    <div className="flex items-center justify-between gap-2">
      <span className="font-medium">{description} · 用户级配置</span>
      <Button size="sm" variant="ghost" disabled={!error && !config} onClick={() => refresh(n => n + 1)}>{error ? '重试' : '刷新'}</Button>
    </div>
    <p className="text-xs text-muted-foreground">来自助手所在电脑，不含项目配置。当前会话实际加载的能力可能不同。</p>
    {error ? <p role="alert">{error}</p> : !config ? <div role="status" className="grid gap-2">
      正在读取运行环境…<Skeleton className="h-12" /><Skeleton className="h-12" />
    </div> : <>
      <section className="grid gap-2">
        <h3 className="font-semibold">Skill · {config.skills.length}</h3>
        {!config.skills.length && <p className="text-muted-foreground">未发现用户级 Skill</p>}
        <ul className="grid gap-3">{config.skills.map(skill => <li key={skill.name}>
          <p className="font-medium">{skill.name}</p>
          {skill.description && <p className="text-xs text-muted-foreground">{skill.description}</p>}
        </li>)}</ul>
      </section>
      <section className="grid gap-2 border-t pt-3">
        <h3 className="font-semibold">MCP{config.mcpSupported && ' · ' + config.mcp.length}</h3>
        {!config.mcpSupported ? <p>此运行环境不加载本机 MCP</p> : !config.mcp.length
          ? <p className="text-muted-foreground">未发现用户级 MCP</p>
          : <ul className="grid gap-2">{config.mcp.map(server => <li key={server.name} className="flex items-center justify-between gap-2">
            {server.name}<Badge variant={server.enabled ? 'success-light' : 'outline'}>{server.enabled ? '已启用' : '已停用'}</Badge>
          </li>)}</ul>}
      </section>
    </>}
  </div>
}
