/**
 * 运行总览的展示模型（纯函数，不依赖 React / DOM）。
 *
 * 响应合同对照 /api/admin/overview：
 * - 保留 ok / bot / meta / health.overall、gateway、agent、accessPolicy 与 pending / errors；
 * - 已删除 counts 与 health.defaultModel / health.scheduler（定时任务与 Pi 模型页已退役）；
 * - 新增 health.assistants：只反映本机 ACP 登记表（state）与登记 / 绑定计数。
 *   agent.state=ok 仅说明当前执行内核为 ACP，不代表助手进程测活；助手可用性以显式绑定为准。
 * 单测在 node 环境直接覆盖（overview-model.test.ts）。
 */

export type OverviewArea = 'gateway' | 'agent' | 'accessPolicy' | 'assistants'
export type OverviewTone = 'ok' | 'warning' | 'error' | 'unknown' | 'neutral'

/** 助手登记表健康：state 只反映登记文件本身，计数未知时为 null。 */
export interface OverviewAssistantsHealth {
  state: 'ready' | 'missing' | 'invalid' | 'unknown'
  registered: number | null
  boundRoles: number | null
  unavailableBindings: number | null
}

export interface OverviewResponse {
  ok: true
  bot?: { displayName: string }
  meta: { dataMode: string; generatedAt: string; partial: boolean }
  health: {
    overall: 'ok' | 'attention' | 'todo' | 'unknown'
    gateway: { state: string }
    agent: { state: string; backend?: string; reason?: string }
    accessPolicy: { state: string }
    assistants: OverviewAssistantsHealth
  }
  pending: Array<{
    code: string
    kind: 'service' | 'ops'
    severity: 'high' | 'medium' | 'low'
    area: OverviewArea
    count?: number
    reason?: string
  }>
  errors: OverviewArea[]
}

export interface OverviewStatus {
  label: string
  detail: string
  tone: OverviewTone
}

/** 四张模块卡与四个待处理分区一一对应：接入、权限、执行内核、助手绑定。 */
export interface OverviewCard {
  id: 'access' | 'policy' | 'agent' | 'assistants'
  title: string
  value: string
  detail: string
  note?: string
  tone: OverviewTone
  actionLabel: string
  href: string
}

export type OverviewArchitectureNodeId = 'gateway' | 'core' | 'agent' | 'assistants' | 'delivery' | 'records'
export type OverviewArchitectureLane = 'message' | 'dependency' | 'record'

export interface OverviewArchitectureNode {
  id: OverviewArchitectureNodeId
  title: string
  subtitle: string
  tone: OverviewTone
  compactTitle?: string
  detail?: string
}

export interface OverviewArchitectureEdge {
  from: OverviewArchitectureNodeId
  to: OverviewArchitectureNodeId
  lane: OverviewArchitectureLane
}

export interface OverviewArchitecture {
  nodes: OverviewArchitectureNode[]
  edges: OverviewArchitectureEdge[]
  ariaLabel: string
}

export function botDisplayName(response: OverviewResponse): string {
  const value = response.bot?.displayName?.trim()
  return value || '服务经理Bot'
}

export function overviewStatus(response: OverviewResponse): OverviewStatus {
  const serviceCount = response.pending.filter((item) => item.kind === 'service').length
  if (serviceCount > 0) return {
    label: `${serviceCount} 项服务异常`,
    detail: '异常已在下方对应模块标出，可直接进入处理。',
    tone: 'error',
  }
  if (response.meta.partial || response.health.overall === 'unknown') return {
    label: '部分状态未知',
    detail: '未知模块已在下方标出，不能据此判断全部正常。',
    tone: 'warning',
  }
  return {
    label: '服务状态正常',
    detail: '接入、权限、执行内核与助手绑定检查已完成。',
    tone: 'ok',
  }
}

function gatewayTone(state: string): OverviewTone {
  if (state === 'connected') return 'ok'
  if (state === 'disabled') return 'neutral'
  if (state === 'disconnected' || state === 'unauthenticated') return 'error'
  return 'unknown'
}

function policyTone(state: string): OverviewTone {
  if (state === 'ok') return 'ok'
  if (state === 'missing' || state === 'invalid') return 'error'
  return 'unknown'
}

/** 执行内核只看自身状态：ok 说明当前内核为 ACP，助手可用性另由助手绑定卡表达。 */
function agentTone(state: string): OverviewTone {
  if (state === 'unavailable') return 'error'
  if (state === 'ok') return 'ok'
  return 'unknown'
}

/** 助手绑定卡口径：登记表不可用或存在不可用绑定为异常；零分配是运营待办；零登记为空态。 */
function assistantsTone(assistants: OverviewAssistantsHealth): OverviewTone {
  if ((assistants.unavailableBindings ?? 0) > 0 || assistants.state === 'invalid') return 'error'
  if (assistants.state === 'missing' || assistants.state === 'unknown') {
    return assistants.state === 'missing' ? 'warning' : 'unknown'
  }
  if (assistants.registered === null || assistants.boundRoles === null) return 'unknown'
  if (assistants.registered === 0) return 'neutral'
  return assistants.boundRoles > 0 ? 'ok' : 'warning'
}

function agentBackendLabel(backend: string | undefined): string {
  if (!backend || backend === 'acp') return 'ACP 内核'
  return `${backend} 内核`
}

export function overviewCards(response: OverviewResponse): OverviewCard[] {
  const gateway = response.health.gateway.state
  const accessTone = gatewayTone(gateway)
  const accessValue = gateway === 'connected'
    ? 'WeLink 已连接'
    : gateway === 'disabled'
      ? 'WeLink 未启用'
      : gateway === 'disconnected' || gateway === 'unauthenticated'
        ? 'WeLink 连接异常'
        : '连接状态未知'
  const accessDetail = gateway === 'connected'
    ? '私聊与群聊定向 @ 消息接入'
    : gateway === 'disabled'
      ? '网关未启用，消息不接入'
      : gateway === 'disconnected'
        ? '网关未连接，需检查服务装配'
        : gateway === 'unauthenticated'
          ? '网关鉴权未通过'
          : '网关连接状态未知'

  const policy = response.health.accessPolicy.state
  const policyHref = policy === 'missing' || policy === 'invalid' ? '/users' : '/roles'

  const agent = response.health.agent
  const backend = agentBackendLabel(agent.backend)
  const agentValue = agent.state === 'unavailable'
    ? '执行内核不可用'
    : agent.state === 'ok'
      ? `${backend}已接入`
      : '执行内核状态未知'
  const agentDetail = agent.state === 'unavailable'
    ? agent.reason === 'agent_disabled'
      ? 'Agent 会话已在系统配置停用'
      : '内核不可用，消息会话无法处理'
    : agent.state === 'ok'
      ? '仅代表执行内核为 ACP，助手可用性看绑定'
      : '内核运行状态未知'
  const agentHref = agent.state === 'unavailable'
    ? agent.reason === 'agent_disabled' ? '/system' : '/roles'
    : '/system'

  const assistants = response.health.assistants
  const unavailable = assistants.unavailableBindings ?? 0
  const registered = assistants.registered
  const boundRoles = assistants.boundRoles
  // 绑定/改绑在「角色配置」的角色「配置」里随权限策略保存；登记（主机、助手与上下线）留在「助手配置」。
  const assistantsBindable = assistants.state === 'ready' && registered !== null && registered > 0
  const assistantsValue = assistants.state === 'ready'
    ? registered === null
      ? '登记数量未知'
      : registered === 0
        ? '尚未登记助手'
        : `${registered} 个助手已登记`
    : assistants.state === 'missing'
      ? '登记文件不存在'
      : assistants.state === 'invalid'
        ? '登记配置无效'
        : '助手状态未知'
  const assistantsDetail = assistants.state === 'ready'
    ? registered !== null && registered > 0
      ? boundRoles === null ? '绑定数量未知' : `${boundRoles} 个角色已绑定助手`
      : '在「助手配置」登记主机与助手'
    : assistants.state === 'missing'
      ? '需在「助手配置」登记助手后重新读取'
      : assistants.state === 'invalid'
        ? '登记文件无法解析，暂不能分配'
        : '登记表暂不可用'

  return [
    {
      id: 'access', title: '服务接入', value: accessValue, detail: accessDetail,
      tone: accessTone,
      actionLabel: accessTone === 'error' ? '检查系统配置' : '查看系统配置',
      href: '/system',
    },
    {
      id: 'policy', title: '权限策略',
      value: policy === 'ok' ? '策略已生效' : policy === 'missing' ? '尚未配置' : policy === 'invalid' ? '未通过校验' : '状态未知',
      detail: policy === 'ok'
        ? '名单与角色按策略生效'
        : policy === 'missing'
          ? '入口保持静默，保存前不响应'
          : policy === 'invalid'
            ? '已保存的策略无效，保存可覆盖'
            : '权限策略状态未知',
      tone: policyTone(policy),
      actionLabel: policy === 'missing' || policy === 'invalid' ? '去用户配置' : '去角色配置',
      href: policyHref,
    },
    {
      id: 'agent', title: '执行内核', value: agentValue, detail: agentDetail,
      tone: agentTone(agent.state),
      actionLabel: agent.state === 'unavailable' ? (agent.reason === 'agent_disabled' ? '检查系统配置' : '去角色配置') : '查看系统配置',
      href: agentHref,
    },
    {
      id: 'assistants', title: '助手绑定', value: assistantsValue, detail: assistantsDetail,
      ...(unavailable > 0 ? { note: `${unavailable} 个绑定当前不可用` } : {}),
      tone: assistantsTone(assistants),
      actionLabel: assistantsBindable
        ? boundRoles !== null && boundRoles > 0 ? '管理助手分配' : '去角色配置'
        : '去助手配置',
      href: assistantsBindable ? '/roles' : '/assistants',
    },
  ]
}

/** 页面模块卡：在业务卡片之上补充空态标记，接口没有数据时显示空态文案而不是示例数值。 */
export interface OverviewModuleCard extends OverviewCard {
  /** true = 尚未拿到运行数据（首屏检查失败），卡片只显示空态文案。 */
  empty: boolean
}

export const MODULE_EMPTY_VALUE = '暂无数据'
export const MODULE_EMPTY_DETAIL = '尚未获取到运行数据'

/** 无数据时四张卡的标题、入口文案与默认去向（沿用各模块健康状态下的入口）。 */
const MODULE_EMPTY_CARDS: Array<Pick<OverviewCard, 'id' | 'title' | 'actionLabel' | 'href'>> = [
  { id: 'access', title: '服务接入', actionLabel: '查看系统配置', href: '/system' },
  { id: 'policy', title: '权限策略', actionLabel: '去角色配置', href: '/roles' },
  { id: 'agent', title: '执行内核', actionLabel: '查看系统配置', href: '/system' },
  { id: 'assistants', title: '助手绑定', actionLabel: '去助手配置', href: '/assistants' },
]

/** 模块卡数据：有响应时取真实数值；没有响应时给出空态卡，不回退到任何示例数值。 */
export function overviewModuleCards(response: OverviewResponse | null): OverviewModuleCard[] {
  if (!response) return MODULE_EMPTY_CARDS.map((card) => ({
    ...card, value: MODULE_EMPTY_VALUE, detail: MODULE_EMPTY_DETAIL, tone: 'unknown', empty: true,
  }))
  return overviewCards(response).map((card) => ({ ...card, empty: false }))
}

/**
 * 架构说明使用真实组件与依赖：WeLink → 接入/权限与编排 → 角色绑定 ACP → 原路回复；
 * 即时派发与会话轨迹保留，FAQ、模型与定时任务节点已退役。
 * 状态点只作辅助，不代表助手进程测活或实时消息量。
 */
export function overviewArchitecture(response: OverviewResponse): OverviewArchitecture {
  const backend = agentBackendLabel(response.health.agent.backend)
  const assistants = response.health.assistants
  const assistantsSubtitle = assistants.state === 'ready'
    ? assistants.registered === null
      ? '登记数量未知'
      : assistants.registered === 0
        ? '尚无已登记助手'
        : `${assistants.registered} 个助手 · ${assistants.boundRoles ?? '—'} 个角色绑定`
    : assistants.state === 'missing'
      ? '登记文件不存在'
      : assistants.state === 'invalid'
        ? '登记配置无效'
        : '登记状态未知'
  return {
    nodes: [
      { id: 'gateway', title: 'WeLink 接入', compactTitle: 'WeLink', subtitle: '私聊 · 定向 @', tone: gatewayTone(response.health.gateway.state) },
      { id: 'core', title: '权限与消息编排', compactTitle: '权限与编排', subtitle: '身份 · 会话 · 意图', tone: policyTone(response.health.accessPolicy.state) },
      { id: 'agent', title: backend, subtitle: '按角色绑定助手执行', tone: agentTone(response.health.agent.state) },
      { id: 'assistants', title: 'ACP 助手登记', compactTitle: '助手登记', subtitle: assistantsSubtitle, tone: assistantsTone(assistants) },
      { id: 'delivery', title: '回复与推送', compactTitle: '回复推送', subtitle: '原路回复 · 即时派发', tone: 'neutral' },
      { id: 'records', title: '会话与执行记录', compactTitle: '会话记录', subtitle: '消息 · 轨迹 · 结果', tone: 'neutral' },
    ],
    edges: [
      { from: 'gateway', to: 'core', lane: 'message' },
      { from: 'core', to: 'agent', lane: 'message' },
      { from: 'agent', to: 'delivery', lane: 'message' },
      { from: 'agent', to: 'assistants', lane: 'dependency' },
      { from: 'core', to: 'records', lane: 'record' },
    ],
    ariaLabel: `WeLink 私聊或群聊定向 @ 经网关与权限校验进入消息编排，再由${backend}按角色绑定的 ACP 助手处理，结果原路回复；即时派发按角色授权私聊白名单成员。助手登记表决定可绑定的助手（${assistantsSubtitle}），内核状态不代表助手进程测活。会话与执行记录侧向写入；未通过校验的消息静默忽略或收到固定提示。`,
  }
}

export function formatCheckedAt(value: string, now = new Date()): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '时间未知'
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  const time = date.toLocaleTimeString('zh-CN', { hour12: false })
  if (sameDay) return `今天 ${time}`
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return `${day} ${time}`
}
