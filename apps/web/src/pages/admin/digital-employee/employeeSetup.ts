import { ACP_PRESETS, ACP_PRESET_IDS } from '../../../../../smbot/src/agent/acp/presets'

const names = ACP_PRESET_IDS.map(id => ACP_PRESETS[id].name).join('、')
const installers = ACP_PRESET_IDS.filter(id => ACP_PRESETS[id].packages.length).map(id => ACP_PRESETS[id].name).join('、')

export interface EmployeeSetupWorkspace {
  hosts: { id: string }[]
  profiles: { id: string; shared?: boolean }[]
  agents: { id: string }[]
  offlineAgentIds: string[]
  sharedProfiles?: { id: string; offline: boolean }[]
  daemon: { enabled: boolean; disabledReason: string | null }
  nodes: Record<string, { state: 'online' | 'offline' | 'revoked' } | undefined>
}

export type EmployeeSetupStepStatus = 'not_started' | 'pending' | 'complete'
export type EmployeeSetupAction = 'computers' | 'new' | 'assistants' | null

export interface EmployeeSetupStep {
  id: 'computer' | 'agent' | 'assistant'
  title: string
  description: string
  status: EmployeeSetupStepStatus
  action: EmployeeSetupAction
  actionLabel?: string
}

export interface EmployeeSetupGuide {
  steps: EmployeeSetupStep[]
  /** 电脑接入尚未开通、又没有可用的共享助手：提示去找平台部署负责人。开通接入是部署事项，后台的管理员账号改不了。 */
  contactDeployer: boolean
}

/** 只从已存在的工作区视图推导首次上手状态，不触发环境检测或任何目标机 RPC。 */
export function employeeSetupGuide(workspace: EmployeeSetupWorkspace): EmployeeSetupGuide {
  const ownedHosts = workspace.hosts
  const onlineHosts = ownedHosts.filter(host => workspace.nodes[host.id]?.state === 'online')
  const validAgents = workspace.profiles.filter(profile => workspace.agents.some(agent => agent.id === profile.id))
  const enabled = validAgents.filter(profile => !workspace.offlineAgentIds.includes(profile.id))
  const sharedUsable = (workspace.sharedProfiles ?? []).some(profile => !profile.offline)
  const allDisconnected = ownedHosts.length > 0 && onlineHosts.length === 0
  const agentPrepared = validAgents.length > 0 || sharedUsable
  const assistantReady = enabled.length > 0 || sharedUsable
  const revokedHosts = ownedHosts.filter(host => workspace.nodes[host.id]?.state === 'revoked')
  const computer: EmployeeSetupStep = sharedUsable && ownedHosts.length === 0
    ? { id: 'computer', title: '接入你的电脑', description: '你已有可用的共享助手，无需接入自己的电脑', status: 'complete', action: null }
    : ownedHosts.length === 0
      ? { id: 'computer', title: '接入你的电脑', description: workspace.daemon.enabled ? '添加电脑，让助手在你的 Windows、macOS 或 Linux 电脑上运行' : workspace.daemon.disabledReason || '平台尚未开通电脑接入，请联系平台部署负责人', status: workspace.daemon.enabled ? 'not_started' : 'pending', action: workspace.daemon.enabled ? 'computers' : null, actionLabel: workspace.daemon.enabled ? '添加电脑' : undefined }
    : revokedHosts.length > 0 && onlineHosts.length === 0
      ? { id: 'computer', title: '接入你的电脑', description: '电脑连接已撤销，请重新配对后再使用', status: 'pending', action: 'computers', actionLabel: '重新配对' }
      : allDisconnected
        ? { id: 'computer', title: '接入你的电脑', description: '电脑已登记，但目前都未连接；确认电脑已开机且 Daemon 正在运行', status: 'pending', action: 'computers', actionLabel: '查看电脑' }
      : { id: 'computer', title: '接入你的电脑', description: '电脑已连接，可以继续准备 Agent', status: 'complete', action: 'computers', actionLabel: '查看电脑' }
  const agent: EmployeeSetupStep = !agentPrepared
    ? { id: 'agent', title: '准备 Agent', description: `检测 ${names}。Windows 支持一键安装 ${installers} 的适配器。也可在「我的电脑」连接 OpenBot，自动同步 Bot`, status: 'not_started', action: ownedHosts.length ? 'computers' : null, actionLabel: ownedHosts.length ? '去环境检测' : undefined }
    : { id: 'agent', title: '准备 Agent', description: '已登记 Agent，可以创建助手', status: 'complete', action: 'new', actionLabel: '新增助手' }
  const assistant: EmployeeSetupStep = !assistantReady
    ? { id: 'assistant', title: '新建并启用助手', description: validAgents.length ? '启用一个已登记助手后，就能开始对话' : '选择电脑和 Agent，填写工作目录并测试连接。已同步的 Bot 可直接在「我的助手」启用', status: 'not_started', action: validAgents.length ? 'assistants' : 'new', actionLabel: validAgents.length ? '去启用' : '新增助手' }
    : { id: 'assistant', title: '新建并启用助手', description: '已有已启用助手，可以开始对话', status: 'complete', action: null }
  return { steps: [computer, agent, assistant], contactDeployer: !workspace.daemon.enabled && !sharedUsable }
}

export function employeeSetupStatusText(status: EmployeeSetupStepStatus): string {
  if (status === 'complete') return '已完成'
  if (status === 'pending') return '待处理'
  return '未开始'
}
