import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, CircleAlert, Link2, Link2Off } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { Skeleton } from '@/components/ui/skeleton'
import { AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { hostKindLabel, type AcpWorkspaceView } from './acpWorkspace'
import type { AgentRegistryView } from './policyFlow'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  ADMIN_ROLE_ID,
  GUEST_ROLE_ID,
  UNASSIGNED_AGENT,
  acpBindingFaults,
  acpBindingFaultText,
  agentAssignedRole,
  agentAssignmentOptions,
  assignAgentToRole,
  bindablePolicyRoles,
  setRoleAgent,
} from './policyFlow'
import { usePolicyDraft } from './policyDraftContext'
import { PolicyDraftFrame } from './policyDraftFrame'

/**
 * 助手配置：机主登记和后台预设共用同一张角色分配表。
 * 一个助手同一时间只服务一个角色；分配后该角色即可使用 Agent 会话（capabilities.agent 一并置 true），
 * 解除时一并置 false。内置管理员与自定义角色可分配，游客不可。保存仍在共享的「保存权限策略」。
 */
export function AssistantsPage() {
  const { view } = usePolicyDraft()

  return <>
    <PageHead
      title="助手配置"
      desc="配置本机、SSH 或 WSL 助手，为每个角色分配一个 ACP 助手。"
      right={view && view.agentRegistryStatus === 'ready' && view.agents.length > 0 ? <Badge variant="secondary">{view.agents.length} 个已登记</Badge> : undefined}
    />
    <PolicyDraftFrame migrationHintTo="users"><AssistantWorkspace /></PolicyDraftFrame>
  </>
}

function AssistantWorkspace() {
  const { syncRegistry, loading, saving, stale, loadError, refreshAudit } = usePolicyDraft()
  const [workspace, setWorkspace] = useState<AcpWorkspaceView>()
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const request = ++sequence.current
    try {
      const next = await botApi<AcpWorkspaceView & AgentRegistryView>('GET', '/acp/workspace')
      if (request !== sequence.current) return false
      if (!next?.revision || !Array.isArray(next.hosts) || !Array.isArray(next.profiles) || !Array.isArray(next.presets) || !Array.isArray(next.agents)) {
        throw new Error('助手与主机数据不完整')
      }
      syncRegistry(next)
      setWorkspace(next)
      setError('')
      return true
    } catch (e) {
      if (request === sequence.current) setError(e instanceof Error ? e.message : '读取助手与主机失败')
      return false
    }
  }, [syncRegistry])
  useEffect(() => {
    if (!loading) void reload()
    return () => { sequence.current++ }
  }, [loading, reload])

  const failure = error && <Alert variant="destructive">
    <AlertTitle>助手登记加载失败</AlertTitle>
    <AlertDescription>{error}<Button variant="outline" size="sm" onClick={() => void reload()}>重新读取助手</Button></AlertDescription>
  </Alert>
  if (!workspace) return failure || <Skeleton className="h-48 w-full" />
  return <div className="flex flex-col gap-4">
    {failure}
    <AcpWorkspaceProvider workspace={workspace} disabled={loading || saving || stale || Boolean(loadError) || Boolean(error)} onChange={async () => {
      if (!await reload()) throw new Error('登记已保存或发生冲突，但读取最新登记失败。请点击「重新读取助手」。')
      refreshAudit()
    }}>
      <AssistantsBody workspace={workspace} />
    </AcpWorkspaceProvider>
  </div>
}

/** 快照就绪后的主体：登记表状态、分配表与需要处理的绑定。 */
export function AssistantsBody({ workspace }: { workspace?: AcpWorkspaceView }) {
  const { view, draft, update } = usePolicyDraft()
  // 框架保证快照就绪后才挂载主体；兜底空值，避免把 null 当草稿编辑。
  if (!view || !draft) return null
  const registry = { agents: view.agents, agentRegistryStatus: view.agentRegistryStatus }
  const registered = view.agentRegistryStatus === 'ready' ? view.agents : []

  const bindableRoles = bindablePolicyRoles(draft)
  const unboundRoles = bindableRoles.filter(([, role]) => !role.agentId)

  const faulty = Object.entries(draft.roles).flatMap(([roleId, role]) => {
    if (!role.agentId) return []
    const faults = acpBindingFaults(draft, registry, roleId)
    return faults.length ? [{ roleId, role, agentId: role.agentId, faults }] : []
  })

  const unassignedCount = registered.filter(agent => agentAssignedRole(draft, agent.id) === UNASSIGNED_AGENT).length
  const boundRoleCount = bindableRoles.filter(([, role]) => role.agentId && !faulty.some(item => item.agentId === role.agentId)).length

  return <div className="flex flex-col gap-4">
    {view.agentRegistryStatus === 'invalid' && <Alert variant="destructive">
      <AlertTitle>ACP 登记配置无效</AlertTitle>
      <AlertDescription>请检查 acp-agents.json 和 acp-workspace.json 的格式与重复 ID，修复后重新加载策略。</AlertDescription>
    </Alert>}
    {!view.configured && <Alert variant="warning">
      <AlertTitle>角色暂不能使用助手</AlertTitle>
      <AlertDescription>尚未保存权限策略：保存前角色不能使用助手，机器人入口保持静默。</AlertDescription>
    </Alert>}

    <Card className="gap-4">
      <CardHeader>
        <CardTitle asChild className="text-base"><h2>已登记的助手</h2></CardTitle>
        <CardDescription className="leading-6">一个助手分配给一个非游客角色。同角色下，每位成员的不同话题分别保留上下文。</CardDescription>
        <CardAction><AcpWorkspaceActions /></CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {view.agentRegistryStatus === 'invalid' ? <p className="text-sm text-muted-foreground">登记表不可用，暂无可分配的助手。</p>
          : registered.length === 0 ? <p className="text-sm text-muted-foreground">尚未登记 ACP 助手。点击「新增助手」配置本机，或先在「远程主机」添加 SSH 主机或 WSL 发行版。</p>
            : <Table>
              <TableHeader><TableRow>
                <TableHead>助手</TableHead>
                <TableHead>Agent / 运行位置</TableHead>
                <TableHead className="w-56">分配角色</TableHead>
                <TableHead className="w-56">操作</TableHead>
              </TableRow></TableHeader>
              <TableBody className="[&_tr:nth-child(even)]:bg-secondary/60">
                {registered.map(agent => {
                  const assignedRole = agentAssignedRole(draft, agent.id)
                  const options = agentAssignmentOptions(draft, agent.id)
                  const profile = workspace?.profiles.find(p => p.id === agent.id)
                  const host = workspace?.hosts.find(h => h.id === profile?.hostId)
                  return <TableRow key={agent.id}>
                    <TableCell className="min-w-44 whitespace-normal wrap-anywhere">
                      <div className="flex items-center gap-3">
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-cold/10 text-cold" aria-hidden><Bot className="size-4" /></span>
                        <div className="min-w-0 max-w-48">
                          <p className="font-medium">{agent.name}</p>
                          <p className="mt-0.5 font-mono text-xs text-muted-foreground">{agent.id}</p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="min-w-48 whitespace-normal wrap-anywhere">
                      <Badge variant="secondary">{profile ? workspace?.presets.find(p => p.id === profile.preset)?.name ?? profile.preset : '机主登记'}</Badge>
                      <p className="mt-1 max-w-64 text-xs text-muted-foreground">{host ? `${hostKindLabel(host.kind)} · ${host.name}` : '本机'} · 有效登记</p>
                      {profile && <p className="mt-1 max-w-64 text-xs text-muted-foreground">{profile.cwd}{profile.model ? ` · ${profile.model}` : ''}</p>}
                    </TableCell>
                    <TableCell className="min-w-40">
                      <Select
                        value={assignedRole}
                        onValueChange={(nextRoleId) => update(policy => assignAgentToRole(policy, agent.id, nextRoleId === UNASSIGNED_AGENT ? null : nextRoleId))}
                      >
                        <SelectTrigger className="h-9 w-full text-sm" aria-label={`助手 ${agent.name} 的分配角色`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
                          <SelectGroup>
                            {options.map(option => <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>)}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </TableCell>
                    <TableCell className="min-w-48 whitespace-normal wrap-anywhere">
                      <AcpRowActions agentId={agent.id} bound={Boolean(assignedRole !== UNASSIGNED_AGENT || Object.values(view.policy.roles).some(r => r.agentId === agent.id))} />
                    </TableCell>
                  </TableRow>
                })}
              </TableBody>
            </Table>}
        {view.agentRegistryStatus === 'ready' && registered.length > 0 && <p className="text-xs leading-5 text-muted-foreground">
          已分配 {boundRoleCount} 个角色 · 未分配 {unassignedCount} 个助手。改选即改绑：原角色的绑定会被替换。
        </p>}
      </CardContent>
    </Card>

    {faulty.length > 0 && <Card className="gap-4">
      <CardHeader>
        <CardTitle asChild className="text-base"><h2>需要处理的绑定</h2></CardTitle>
        <CardDescription className="leading-6">这些角色的助手绑定当前不可用。可先解除绑定，待登记表恢复后重新分配。</CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader><TableRow>
            <TableHead>角色</TableHead>
            <TableHead>绑定的助手</TableHead>
            <TableHead>问题</TableHead>
            <TableHead className="w-28">操作</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {faulty.map(({ roleId, role, agentId, faults }) => <TableRow key={`${roleId}:${agentId}`}>
              <TableCell>
                <p className="font-medium">{role.name || roleId}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{roleId === GUEST_ROLE_ID ? '内置 · 游客' : roleId === ADMIN_ROLE_ID ? '内置 · 管理员' : '自定义'}</p>
              </TableCell>
              <TableCell className="font-mono text-xs">{agentId}</TableCell>
              <TableCell className="text-xs leading-5 text-destructive">
                <span className="flex items-start gap-1.5"><CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />{faults.map(fault => acpBindingFaultText(fault, roleId, agentId)).join('；')}</span>
              </TableCell>
              <TableCell>
                <Button type="button" variant="outline" size="xs" onClick={() => update(p => setRoleAgent(p, roleId, null))}>
                  <Link2Off data-icon="inline-start" />解除
                </Button>
              </TableCell>
            </TableRow>)}
          </TableBody>
        </Table>
      </CardContent>
    </Card>}

    <Card className="gap-2">
      <CardHeader className="flex flex-row flex-wrap items-center gap-2">
        <CardTitle asChild className="text-base"><h2>未绑定助手的角色</h2></CardTitle>
        <Badge variant="outline">{unboundRoles.length} 个</Badge>
      </CardHeader>
      <CardDescription className="px-(--card-spacing) leading-6">未绑定助手的角色不能使用 Agent 会话；行为提示保留在角色配置，绑定后即随会话生效。</CardDescription>
      <CardContent>
        <div className="flex flex-wrap gap-1.5">
          {unboundRoles.map(([rid, role]) => (
            <Badge key={rid} variant="secondary">{role.name || rid}<Link2 className="ml-1 size-3 text-muted-foreground" aria-hidden /></Badge>
          ))}
          {unboundRoles.length === 0 && <span className="text-sm text-muted-foreground">全部角色均已绑定助手。</span>}
        </div>
      </CardContent>
    </Card>
  </div>
}
