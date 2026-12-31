import { daemonProgressText } from '../daemonProgress'
import type { AgentRuntime } from '../../../../../smbot/src/agent/acp/daemon-protocol'
import { ACP_PRESETS, ACP_PRESET_IDS } from '../../../../../smbot/src/agent/acp/presets'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { requestId } from '@/lib/request-id'
import { errorText } from './policyView'

/**
 * 助手工作区只管理通过用户级 Daemon 接入的电脑；资源归属与成员可见性完全由后端判定。
 * 目标机不需要 OpenSSH：电脑上的 Daemon 主动连接平台，在线状态、计算机名与升级进度都由 `nodes` 下发。
 */
export const ACP_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/
export const ACP_NAME_MAX = 80
export const ACP_DESCRIPTION_MAX = 200
/** 添加电脑时填写的名称长度上限（1–40 字符）。 */
export const ACP_HOST_NAME_MAX = 40
export const ACP_MODEL_MAX = 200

export const ACP_AGENT_PRESETS = ACP_PRESET_IDS.map(id => {
  const preset = ACP_PRESETS[id]
  return { id, name: 'compactName' in preset ? preset.compactName : preset.name }
})
export const agentNames = ACP_AGENT_PRESETS.map(item => item.name).join('、')

const AGENT_PRESET_BY_ID = new Map<string, (typeof ACP_AGENT_PRESETS)[number]>(
  ACP_AGENT_PRESETS.map(preset => [preset.id, preset]),
)

/** 主机只剩 Daemon 一种接入方式，系统由配对时上报。 */
export type AcpHost = {
  id: string
  ownerId: number
  name: string
  kind: 'daemon'
  os: 'windows' | 'macos' | 'linux'
  /** 每位用户最多一台默认电脑；只是新建助手时的预选项。 */
  default?: true
  autoUpgrade?: false
}
export type AcpHostInput = { id: string; name: string; kind: 'daemon'; os: 'windows' | 'macos' | 'linux' }

export type AcpNodeStateValue = 'online' | 'offline' | 'revoked'
export type AcpDaemonUpdateState = 'offering' | 'transferring' | 'applying' | 'succeeded' | 'failed'

export type AcpNodeUpdate = { state: AcpDaemonUpdateState; version: string; reason?: string; received?: number; total?: number }

/** 后端在 Daemon 应答更新后写入的持久升级结果；state 为 null 表示没有结果。 */
export type AcpNodeUpgradeState = 'applying' | 'succeeded' | 'failed'
export type AcpNodeUpgrade = {
  state: AcpNodeUpgradeState | null
  /** 目标版本。 */
  version: string
  /** 失败时的简短机器码，如 confirm_timeout、busy。 */
  reason: string | null
  /** 结果时间（毫秒时间戳）。 */
  at: number
}

/** 一台电脑的运行态；只有 daemon 主机有条目。 */
export type AcpNodeState = {
  transport?: 'websocket' | 'http'
  load?: { running: number; queued: number }
  state: AcpNodeStateValue
  /** 最近一次在线时间（毫秒时间戳）；从未上线为 null。 */
  lastSeenAt: number | null
  daemonVersion: string | null
  latestVersion?: string | null
  upgradeSupported?: boolean
  upgradeAvailable?: boolean
  /** 目标机计算机名。 */
  computerName: string | null
  /** 展示用系统名，由后端按内部版本号映射，如 "Windows 11（10.0.22631）"。 */
  os: string | null
  update: AcpNodeUpdate | null
  /** 最近一次升级的持久结果；老后端不返回时视为没有结果。 */
  upgrade?: AcpNodeUpgrade | null
}

export type AcpDaemonRelease = { version: string; sha256: string; size: number }

/** 平台 Daemon 接入通道状态；未启用时页面不给配对入口。 */
export type AcpDaemonInfo = {
  enabled: boolean
  /** 能否发起新的配对：enabled 且平台有可下发的安装包。 */
  pairingEnabled: boolean
  /** Daemon 服务器地址 wss://host:port。 */
  serverUrl: string | null
  release: AcpDaemonRelease | null
  /** 未启用时给用户看的中文说明。 */
  disabledReason: string | null
}

export type AcpProfileInput = {
  id: string
  name: string
  description?: string
  preset: string
  hostId: string
  cwd: string
  model?: string
  thought?: string
  shared?: boolean
}
export type AcpProfile = AcpProfileInput & { ownerId: number; welinkConfigured: boolean | null; canShare: boolean }
export type AcpSharedProfile = { id: string; name: string; preset: string; hostName: string; model?: string; offline: boolean }
export type AcpPresetView = { id: string; name: string; remote: boolean; installed: boolean }
export type AcpEnvironment = {
  runtime?: AgentRuntime
  id: string
  name: string
  installed: boolean
  command: string
  installPackages: string[]
  instructions: string
  missing?: string
}
export type AcpInspection = { ok: true; workspace?: string; environments: AcpEnvironment[] }
export type AcpWorkspaceView = {
  agents: { id: string; name: string }[]
  agentRegistryStatus: 'ready' | 'missing' | 'invalid'
  offlineAgentIds: string[]
  revision: string
  status: 'ready' | 'missing' | 'invalid'
  hosts: AcpHost[]
  profiles: AcpProfile[]
  sharedProfiles?: AcpSharedProfile[]
  sharingEnabled?: boolean
  presets: AcpPresetView[]
  secretsStatus: 'ready' | 'unavailable'
  daemon: AcpDaemonInfo
  /** 键是 hostId；只有 daemon 主机有条目。 */
  nodes: Record<string, AcpNodeState>
}

export type AcpTestOutcome = { ok: true; models: string[]; verified?: true } | { ok: false; error: string }

export type AcpPairing = {
  ok: true
  pairingCode: string
  expiresAt: number
  hostId: string
  /** 一条完整、可直接粘贴到 PowerShell 执行的命令；前端原样展示，不自己拼。 */
  installCommand: string
  posixCommand?: string
  serverUrl: string
  pin: string
  releaseVersion: string | null
}
export type AcpPairingState = 'pending' | 'paired' | 'expired' | 'unknown'
export type AcpPairingStatus = { ok: true; state: AcpPairingState; hostId: string | null; expiresAt: number }
export type AcpRevokeResult = { ok: true; revision: string; nodes: Record<string, AcpNodeState> }
export type AcpDefaultResult = { ok: true; revision: string; hosts: AcpHost[] }

export interface ProfileFormState { id: string; name: string; description?: string; hostId: string; preset: string; cwd: string; model: string; thought?: string }

export function slugifyAcpId(raw: string): string {
  const slug = raw.trim().toLowerCase().normalize('NFKD')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 48)
    .replace(/-+$/, '')
  return slug || 'agent'
}

export function suggestAcpId(name: string, existingIds: readonly string[]): string {
  const used = new Set(existingIds)
  const base = slugifyAcpId(name)
  if (!used.has(base)) return base
  for (let i = 2; ; i++) {
    const suffix = `-${i}`
    const candidate = base.slice(0, 48 - suffix.length) + suffix
    if (!used.has(candidate)) return candidate
  }
}

export function acpIdError(id: string): string | null {
  const trimmed = id.trim()
  if (!trimmed) return 'ID 不能为空。'
  if (!ACP_ID_PATTERN.test(trimmed)) return 'ID 需以小写字母开头，只能含小写字母、数字、下划线或连字符，最长 48 位。'
  return null
}

export function profileFormFrom(profile: AcpProfile | null): ProfileFormState {
  if (!profile) return { id: '', name: '', hostId: '', preset: '', cwd: '', model: '' }
  return {
    id: profile.id,
    name: profile.name,
    ...(profile.description === undefined ? {} : { description: profile.description }),
    hostId: profile.hostId,
    preset: profile.preset,
    cwd: profile.cwd,
    model: profile.model ?? '',
    ...(profile.thought && { thought: profile.thought }),
  }
}

/** ownerId 与 default 是只读服务端字段：default 只由「设为默认」接口改，绝不通过全量工作区写回。 */
export function hostInput(host: AcpHostInput): AcpHostInput {
  return { id: host.id, name: host.name, kind: 'daemon', os: host.os }
}

export function profileInput(profile: AcpProfileInput): AcpProfileInput {
  const input: AcpProfileInput = {
    id: profile.id,
    name: profile.name,
    preset: profile.preset,
    hostId: profile.hostId,
    cwd: profile.cwd,
  }
  if (profile.model !== undefined) input.model = profile.model
  if (profile.model && profile.thought) input.thought = profile.thought
  if (profile.description !== undefined) input.description = profile.description
  if (profile.shared !== undefined) input.shared = profile.shared
  return input
}

export function sanitizeProfile(form: ProfileFormState): AcpProfileInput {
  const profile: AcpProfileInput = {
    id: form.id.trim(),
    name: form.name.trim(),
    preset: form.preset,
    hostId: form.hostId.trim(),
    cwd: form.cwd.trim(),
  }
  const model = form.model.trim()
  if (form.description !== undefined) profile.description = form.description.trim()
  if (model) profile.model = model
  if (model && form.thought) profile.thought = form.thought
  return profile
}

export function isFixedAgentPreset(preset: string): boolean {
  return AGENT_PRESET_BY_ID.has(preset)
}

export function runtimeDescription(entry: AcpEnvironment) {
  if (!entry.installed || entry.id === 'codeagent') return entry.command
  const runtime = entry.runtime
  if (!runtime) return '运行方式未知，请升级 Daemon 后重新检测'
  const source = { adapter: '外部 ACP 适配器', cli: '独立 CLI', desktop: '桌面内置程序',
    mixed: '外部适配器与桌面程序', custom: '本机指定入口' }[runtime.source]
  const mode = runtime.desktop === 'off' ? '独立后台 · 桌面联动关闭'
    : runtime.desktop === 'collaborate' ? '允许桌面协同'
    : entry.id === 'zcode' ? '允许读取桌面设置' : '允许同步桌面设置'
  if (runtime.desktop !== 'off' && typeof runtime.connected === 'boolean')
    return source + ' · ' + (runtime.connected ? '桌面已连接' : '桌面未连接')
  return source + ' · ' + mode
}

export function fixedAgentEnvironments(entries: readonly AcpEnvironment[]): AcpEnvironment[] {
  return entries.filter(entry => isFixedAgentPreset(entry.id))
    .map(entry => ({ ...entry, name: AGENT_PRESET_BY_ID.get(entry.id)!.name }))
}

export function selectedAssistantEnvironment(entries: readonly AcpEnvironment[], preset: string, online: boolean) {
  const available = entries.filter(entry => entry.installed)
  return preset ? available.find(entry => entry.id === preset) : online && available.length === 1 ? available[0] : undefined
}

export function suggestedAssistantDirectory(root: string | undefined, child: string, os: AcpHost['os'] | undefined) {
  if (!root || !os || !root.endsWith(os === 'windows' ? '\\' : '/')) return ''
  const path = root + child
  return hostCwdError(path, os) ? '' : path
}

export function profileFormError(form: ProfileFormState, workspace: AcpWorkspaceView, ignoreId?: string): string | null {
  const id = acpIdError(form.id)
  if (id) return id
  if (workspace.profiles.some(profile => profile.id === form.id.trim() && profile.id !== ignoreId)
    || (workspace.sharedProfiles ?? []).some(profile => profile.id === form.id.trim())) return `助手 ID「${form.id.trim()}」已被使用。`
  const name = form.name.trim()
  if (!name) return '请填写助手名称。'
  if (name.length > ACP_NAME_MAX) return `助手名称最多 ${ACP_NAME_MAX} 个字符。`
  if ((form.description?.length ?? 0) > ACP_DESCRIPTION_MAX) return `助手描述最多 ${ACP_DESCRIPTION_MAX} 个字符。`
  const hostId = form.hostId.trim()
  if (!hostId) return '一个助手必须绑定一台电脑。'
  const host = workspace.hosts.find(item => item.id === hostId)
  if (!host) return '所选电脑不存在，请重新选择。'
  const existing = ignoreId ? workspace.profiles.find(profile => profile.id === ignoreId) : undefined
  if (existing && host.ownerId !== existing.ownerId) return '改绑不能变更助手归属，请选择同一归属账号的电脑。'
  if (!form.preset) return '请选择 Agent。'
  if (!isFixedAgentPreset(form.preset)) return `Agent 仅支持 ${agentNames}。`
  if (!workspace.presets.some(preset => preset.id === form.preset)) return '所选 Agent 已不可用，请重新选择。'
  if (!presetsForHost(workspace.presets, hostId).some(preset => preset.id === form.preset)) return '所选 Agent 不支持远程运行，请重新选择。'
  const cwdError = hostCwdError(form.cwd, host.os)
  if (cwdError) return cwdError
  if (form.model.trim().length > ACP_MODEL_MAX) return `模型 ID 最多 ${ACP_MODEL_MAX} 个字符。`
  return null
}

export function presetsForHost(presets: readonly AcpPresetView[], hostId: string): AcpPresetView[] {
  if (!hostId) return []
  return presets.filter(preset => isFixedAgentPreset(preset.id) && preset.remote)
    .map(preset => ({ ...preset, name: AGENT_PRESET_BY_ID.get(preset.id)!.name }))
}

export type AssistantStatus = 'all' | 'online' | 'offline'

export interface OpenBotAssistant {
  id: string
  hostId: string
  name: string
  enabled: boolean
  hidden: boolean
  missing: boolean
}

export function assistantRows(workspace: AcpWorkspaceView, query: string, status: AssistantStatus, bots: OpenBotAssistant[] = [], includeHidden = false) {
  const offline = new Set(workspace.offlineAgentIds)
  const profiles = new Map(workspace.profiles.map(profile => [profile.id, profile]))
  const shared = new Map((workspace.sharedProfiles ?? []).map(profile => [profile.id, profile]))
  const needle = query.trim().toLowerCase()
  const rows = workspace.agents.map(agent => {
    const profile = profiles.get(agent.id)
    const sharedProfile = shared.get(agent.id)
    const host = workspace.hosts.find(item => item.id === profile?.hostId)
    const presetId = profile?.preset ?? sharedProfile?.preset
    const preset = presetId
      ? AGENT_PRESET_BY_ID.get(presetId)?.name ?? workspace.presets.find(item => item.id === presetId)?.name ?? presetId
      : '未绑定 Agent'
    const location = sharedProfile ? `共享 · ${sharedProfile.hostName}` : host ? `${host.os === 'macos' ? 'macOS' : host.os === 'linux' ? 'Linux' : 'Windows'} · ${host.name}` : '未绑定电脑'
    const isShared = sharedProfile !== undefined
    return {
      ...agent,
      bot: undefined as OpenBotAssistant | undefined,
      profile,
      sharedProfile,
      shared: isShared || profile?.shared === true,
      canManage: !isShared,
      preset,
      location,
      offline: isShared ? sharedProfile.offline : offline.has(agent.id),
      model: profile?.model ?? sharedProfile?.model,
    }
  })
  for (const bot of bots) {
    const host = workspace.hosts.find(item => item.id === bot.hostId)
    if (!host || (bot.hidden && !includeHidden)) continue
    rows.push({
      id: bot.id, name: bot.name, bot, profile: undefined, sharedProfile: undefined, shared: false, canManage: true,
      preset: 'OpenBot', location: host.name, offline: bot.missing || bot.hidden || !bot.enabled, model: undefined,
    })
  }
  return rows.filter(row => (status === 'all' || row.offline === (status === 'offline')) &&
    [row.id, row.name, row.profile?.description, row.preset, row.location, row.model].some(text => text?.toLowerCase().includes(needle)))
}

export async function hostEnvironments(revision: string, hostId: string, preset?: string): Promise<AcpInspection> {
  const result = await botApi<AcpInspection>('POST', `/acp/environments${preset ? '/install' : ''}`, {
    revision,
    hostId,
    ...(preset ? { preset } : {}),
  })
  if (result?.ok !== true || !Array.isArray(result.environments)) throw new Error('未取得完整的电脑环境信息，请重新检测。')
  return result
}

/** 目标电脑上某个 Agent 运行时的一个 MCP server；凭据只报有无，不含内容。 */
export type AcpAgentMcpServer = {
  name: string
  transport: string | null
  enabled: boolean
  /** 命令名或 URL 的主机部分；识别不出为 null。 */
  target: string | null
  hasSecrets: boolean
}

/** 目标电脑上某个 Agent 运行时的一个用户级 Skill。 */
export type AcpAgentSkill = {
  name: string
  description: string | null
  /** 模型能否自动调用。 */
  modelInvocable: boolean
  /** 是否出现在用户的斜杠命令里。 */
  userInvocable: boolean
}

/** 某个 Agent 运行时的用户级配置：MCP server 与 Skill。 */
export type AcpAgentConfig = {
  preset: string
  /** 该运行时是否读取本机 MCP 配置；false 时 mcp 恒为空，界面要说明原因而不是显示「未配置」。 */
  mcpSupported: boolean
  mcpFound: boolean
  mcpSource: string | null
  mcp: AcpAgentMcpServer[]
  skillFound: boolean
  skillSource: string
  skills: AcpAgentSkill[]
}

function isAgentMcpServer(value: unknown): value is AcpAgentMcpServer {
  const item = value as AcpAgentMcpServer | null
  return Boolean(item) && typeof item!.name === 'string'
    && (item!.transport === null || typeof item!.transport === 'string')
    && typeof item!.enabled === 'boolean'
    && (item!.target === null || typeof item!.target === 'string')
    && typeof item!.hasSecrets === 'boolean'
}

function isAgentSkill(value: unknown): value is AcpAgentSkill {
  const item = value as AcpAgentSkill | null
  return Boolean(item) && typeof item!.name === 'string'
    && (item!.description === null || typeof item!.description === 'string')
    && typeof item!.modelInvocable === 'boolean' && typeof item!.userInvocable === 'boolean'
}

/**
 * 读取目标电脑上某个 Agent 运行时的用户级 MCP 与 Skill 配置。
 * 只读；读哪个文件由后端与 Daemon 按预设决定，这里只传预设名。
 */
export async function hostAgentConfig(revision: string, hostId: string, preset: string): Promise<AcpAgentConfig> {
  const result = await botApi<{ ok: true; config: AcpAgentConfig }>('POST', '/acp/environments/config', { revision, hostId, preset })
  const config = result?.config
  if (result?.ok !== true || !config || typeof config.preset !== 'string'
    || typeof config.mcpSupported !== 'boolean' || typeof config.mcpFound !== 'boolean'
    || typeof config.skillFound !== 'boolean' || typeof config.skillSource !== 'string'
    || !Array.isArray(config.mcp) || !config.mcp.every(isAgentMcpServer)
    || !Array.isArray(config.skills) || !config.skills.every(isAgentSkill)) {
    throw new Error('未取得完整的 Agent 配置，请重试。')
  }
  return config
}

/** 目标电脑上的一个子文件夹；path 是后端规范化的完整路径。 */
export type DirectoryEntry = { name: string; path: string }

/**
 * 目录列表的一页：path 为 null 表示盘符清单，home 是这台电脑当前用户的用户目录。
 * nextOffset 不为 null 时还有下一页，续页把它当作 offset 再请求同一个 path。
 */
export type DirectoryPage = {
  path: string | null
  home: string | null
  entries: DirectoryEntry[]
  total: number
  nextOffset: number | null
}

/** 列出目标电脑某个目录的下一级文件夹；路径与权限完全由后端与 Daemon 判定。 */
export async function listHostDirectories(hostId: string, path: string | null, offset = 0): Promise<DirectoryPage> {
  const result = await botApi<DirectoryPage>('POST', '/acp/directories', { hostId, path, offset })
  if (!result || (result.path !== null && typeof result.path !== 'string')
    || !Array.isArray(result.entries)
    || typeof result.total !== 'number' || !Number.isFinite(result.total)
    || result.entries.some(entry => !entry || typeof entry.name !== 'string' || typeof entry.path !== 'string')) {
    throw new Error('未取得完整的目录列表，请重试。')
  }
  return {
    path: result.path,
    home: typeof result.home === 'string' && result.home ? result.home : null,
    entries: result.entries,
    total: result.total,
    nextOffset: typeof result.nextOffset === 'number' && Number.isFinite(result.nextOffset) ? result.nextOffset : null,
  }
}

/** 按目标电脑的系统校验绝对路径。 */
export function hostCwdError(cwd: string, os: AcpHost['os'] = 'windows'): string | null {
  const value = cwd.trim()
  if (!value) return '请填写工作目录。'
  if (value.length > 4096) return '工作目录最多 4096 个字符。'
  if (/[\u0000-\u001f\u007f]/.test(value)) return '工作目录不能包含控制字符。'
  if (os !== 'windows') return value.startsWith('/') ? null : '请填写以 / 开头的绝对路径。'
  if (!/^[a-zA-Z]:[\\/]/.test(value) && !value.startsWith('\\\\')) {
    return '工作目录必须是带盘符的绝对路径或 UNC 共享路径。'
  }
  return null
}

export function newAssistantForm(
  workspace: AcpWorkspaceView,
  name: string,
  hostId: string,
  preset: string,
  cwd: string,
  inspection?: AcpInspection,
): ProfileFormState | null {
  const host = workspace.hosts.find(item => item.id === hostId)
  if (!host || !isFixedAgentPreset(preset)) return null
  if (!inspection?.environments.some(item => item.id === preset && item.installed)) return null
  if (hostCwdError(cwd, host.os)) return null
  // 名册不包含其他成员的私有 ID。没有可用英文标识时，在提交时生成独立 ID。
  const base = slugifyAcpId(name)
  const id = suggestAcpId(base === 'agent' ? 'agent-' + requestId() : base,
    [...workspace.agents.map(item => item.id), ...workspace.offlineAgentIds])
  return { id, name, hostId, preset, cwd: cwd.trim(), model: '' }
}

export function profilesUsingHost(profiles: readonly AcpProfile[], hostId: string): AcpProfile[] {
  return profiles.filter(profile => profile.hostId === hostId)
}

/** 新建不猜测操作人 owner；编辑既有助手时，改绑只能在其既有 owner 的电脑间进行。 */
export function hostsForAssistant(hosts: readonly AcpHost[], profile?: AcpProfile): AcpHost[] {
  return profile ? hosts.filter(host => host.ownerId === profile.ownerId) : [...hosts]
}

/** 新建助手时预选默认电脑；默认电脑不在列表里时退回第一台，没有电脑则为空。 */
export function assistantHostId(hosts: readonly AcpHost[], profile?: AcpProfile | null): string {
  if (profile && hosts.some(host => host.id === profile.hostId)) return profile.hostId
  return hosts.find(host => host.default)?.id ?? hosts[0]?.id ?? ''
}

export function hostUsageText(usageCount: number): string {
  return usageCount > 0 ? `已被 ${usageCount} 个助手使用` : '未被使用'
}

/** 与服务端 ACP_MODEL_ID 一致，连接测试可能返回未过滤的模型。 */
export function selectableModels(ids: readonly string[]): string[] {
  return [...new Set(ids.filter(id => /^[A-Za-z0-9][A-Za-z0-9._:/()\\+-]{0,199}$/.test(id)))]
}

export function testOutcomeText(models: readonly string[], verified = false): string {
  if (verified) return '连接成功 · 已回读模型和思考深度'
  return models.length > 0 ? `连接成功 · 可用模型 ${models.length} 个` : '连接成功 · 未报告模型列表，使用默认模型'
}

export function testModelsText(models: readonly string[]): string {
  return models.join('、')
}

/** 主机运行态：只有 daemon 主机有条目，缺失时按未连接处理。 */
export function acpNodeState(nodes: Record<string, AcpNodeState>, hostId: string): AcpNodeState | undefined {
  return nodes[hostId]
}

export type AcpNodeBadgeVariant = 'outline' | 'warning-light' | 'destructive-light'

/** 列表里逐行重复的在线状态不抢色：只有离线和已撤销需要被看见。 */
export function acpNodeStatus(node?: AcpNodeState | null): { label: string; variant: AcpNodeBadgeVariant } {
  if (!node) return { label: '未连接', variant: 'outline' }
  if (node.state === 'online') return { label: '在线', variant: 'outline' }
  if (node.state === 'revoked') return { label: '已撤销', variant: 'warning-light' }
  return node.lastSeenAt != null ? { label: '离线', variant: 'destructive-light' } : { label: '未连接', variant: 'outline' }
}

export function acpNodeOnline(node?: AcpNodeState | null): boolean {
  return node?.state === 'online'
}

/** 已撤销的电脑需要重新配对，和普通离线分开提示。 */
export function acpNodeOffline(node?: AcpNodeState | null): boolean {
  return node?.state === 'offline'
}

export function acpHostComputerText(node?: AcpNodeState | null): string {
  return node?.computerName ?? '未登记计算机名'
}

export function acpHostOsText(node?: AcpNodeState | null): string {
  return node?.os ?? 'Windows'
}

export function matchesComputer(host: AcpHost, node: AcpNodeState | undefined, query: string, status: string) {
  if (status !== 'all' && (node?.state ?? 'offline') !== status) return false
  const needle = query.trim().toLowerCase()
  return [host.name, host.os, node?.computerName, node?.os, node?.daemonVersion]
    .some(value => value?.toLowerCase().includes(needle))
}

export function recentContact(value: number | null | undefined, now: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value > now) return formatLastSeenAt(value)
  const seconds = Math.floor((now - value) / 1000)
  if (seconds < 60) return seconds < 5 ? '刚刚' : `${seconds} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return formatLastSeenAt(value)
}

/** 最近在线时间沿用后台已有的本地化写法；从未上线时给一句说明。 */
export function formatLastSeenAt(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '从未上线'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '从未上线'
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 仅在电脑在线、平台有升级包且版本不同时提供升级入口；升级进行中把按钮换成进度文案。 */
export function acpUpgradeState(daemon: AcpDaemonInfo, node?: AcpNodeState | null): { visible: boolean; busy: boolean; label: string } {
  const busy = node?.update?.state === 'offering' || node?.update?.state === 'transferring' || node?.update?.state === 'applying'
  if (busy) return { visible: true, busy: true, label: '升级中…' }
  // 新版本已经装上、只是还没连回平台时不再给“升级 Daemon”，避免与升级结果提示互相矛盾。
  const installed = node?.upgrade?.state === 'succeeded' || node?.update?.state === 'succeeded'
  const installedVersion = node?.upgrade?.state === 'succeeded' ? node.upgrade.version : node?.update?.version
  const target = node?.latestVersion === undefined ? daemon.release?.version : node.latestVersion
  const visible = acpNodeOnline(node) && node?.upgradeSupported !== false && !!target && !!node?.daemonVersion
    && (node.upgradeAvailable ?? (target.localeCompare(node.daemonVersion, 'en', { numeric: true }) > 0))
    && !(installed && installedVersion === target)
  return { visible, busy: false, label: '升级 Daemon' }
}

/** 点击升级后等待新版本连回平台的本地阶段：请求返回后才开始计时轮询。 */
export type AcpUpgradeWaitPhase = 'requesting' | 'waiting' | 'timeout'
export type AcpUpgradeWait = {
  hostId: string
  /** 点击升级的时间；更早的结果视为上一次升级的旧状态。 */
  since: number
  /** 请求返回、开始等待新版本的时间；轮询最长 60 秒从这里起算。 */
  waitingSince?: number
  phase: AcpUpgradeWaitPhase
}

export const UPGRADE_POLL_INTERVAL_MS = 3000
export const UPGRADE_POLL_TIMEOUT_MS = 60_000
export const UPGRADE_WAITING_TEXT = '新版本已安装，等待它连接平台…'
export const UPGRADE_TIMEOUT_TEXT = '还没有收到升级结果，请稍后刷新查看'
export const UPGRADE_UNKNOWN_REASON_TEXT = '升级未完成，请稍后重试'

/** 失败原因按后端机器码换成中文；后端以后新增的码先走通用说明。 */
const UPGRADE_REASON_TEXT: Record<string, string> = {
  confirm_timeout: '新版本没有在限定时间内连上平台，已回滚到旧版本或已失联，请稍后重试',
  busy: '这台电脑正在执行其他任务，请稍后再试',
  declined: '这台电脑的 Daemon 拒绝了升级',
  release_unavailable: '平台还没有可用的 Daemon 升级包',
  offline: '这台电脑已断开连接',
  timeout: '等待这台电脑响应超时，请稍后重试',
  'send stalled': '升级包传输中断，请稍后重试',
  no_update_key: '这台电脑的 Daemon 没有拿到平台的升级公钥，无法校验升级包，请稍后重试',
  size_mismatch: '升级包传输不完整，这台电脑仍在运行旧版本，请稍后重试',
  incomplete: '升级包传输不完整，这台电脑仍在运行旧版本，请稍后重试',
  sha256_mismatch: '升级包校验未通过，这台电脑仍在运行旧版本，请稍后重试',
  signature_mismatch: '升级包签名校验未通过，这台电脑仍在运行旧版本，请确认平台升级包来源后重试',
  apply_failed: '新版本安装失败，已恢复旧版本，请稍后重试',
  rolled_back: '新版本启动后没有正常运行，已回滚到旧版本，请确认升级包后再试',
}

export function upgradeReasonText(reason: string | null | undefined): string {
  return (reason ? UPGRADE_REASON_TEXT[reason] : null) ?? UPGRADE_UNKNOWN_REASON_TEXT
}

export type AcpUpgradeNoticeTone = 'progress' | 'success' | 'failed' | 'warning'
export type AcpUpgradeNotice = { tone: AcpUpgradeNoticeTone; text: string }

/** 结果已是这一轮升级产生的终态：用于停止轮询和解除按钮的等待状态。 */
export function acpUpgradeSettled(node?: AcpNodeState | null, wait?: AcpUpgradeWait | null): boolean {
  const upgrade = node?.upgrade
  if (!upgrade || (wait && upgrade.at < wait.since)) return false
  return upgrade.state === 'succeeded' || upgrade.state === 'failed'
}

/**
 * 升级提示的取舍：本轮升级的终态优先；等待期间不显示上一次的失败结果，
 * 超时后给出可刷新查看的说明，而不是继续声称“升级中”。
 */
export function acpUpgradeNotice(node?: AcpNodeState | null, wait?: AcpUpgradeWait | null): AcpUpgradeNotice | null {
  const upgrade = node?.upgrade
  const current = upgrade && (!wait || upgrade.at >= wait.since) ? upgrade : null
  const update = node?.update
  if (update && (update.state === 'offering' || update.state === 'transferring' || update.state === 'applying')) {
    const state = current?.state === 'applying' ? 'reconnecting' : update.state
    return { tone: 'progress', text: daemonProgressText({ ...update, state }) }
  }
  if (current?.state === 'succeeded') return { tone: 'success', text: `已升级到 ${current.version}` }
  if (current?.state === 'failed') return { tone: 'failed', text: upgradeReasonText(current.reason) }
  if (wait?.phase === 'timeout') return { tone: 'warning', text: UPGRADE_TIMEOUT_TEXT }
  if (wait?.phase === 'waiting') return { tone: 'progress', text: UPGRADE_WAITING_TEXT }
  if (current?.state === 'applying') return { tone: 'progress', text: daemonProgressText({state:'reconnecting', version:current.version}) }
  return null
}

/**
 * 后端只给机器码时（error 字段是代码而不是句子）换成的中文说明；后端给了中文句子时直接用后端的。
 * 开通接入、检查证书是平台所在主机的部署事项，要找的是平台部署负责人；后台的管理员账号改不了这些。
 */
const DAEMON_ERROR_TEXT: Record<string, string> = {
  daemon_disabled: '平台尚未开通电脑接入，请联系平台部署负责人。',
  daemon_host_offline: '这台电脑未连接，请确认 Daemon 正在运行。',
  daemon_release_unavailable: '平台还没有可用的 Daemon 升级包。',
  daemon_tls_unavailable: '接入证书不可用，请联系平台部署负责人检查配置目录。',
  daemon_up_to_date: '这台电脑的 Daemon 已是最新版本。',
  daemon_busy: '这台电脑正在执行其他任务，请稍后再试。',
}

/** 只含字母、数字、下划线的 error 字段是机器码（如 OFFLINE），不是给用户看的句子。 */
const MACHINE_CODE = /^[A-Za-z0-9_]+$/

/**
 * 失败说明的取舍：后端的中文句子最能说明具体原因（缺安装包、证书不可用、电脑离线各不相同），
 * 所以优先原样显示；只有 error 字段是机器码时才查表换成中文，查不到再按状态码给通用说明。
 */
export function daemonErrorText(error: unknown, fallback: string): string {
  if (!(error instanceof ApiError)) return errorText(error, fallback)
  const message = error.message.trim()
  if (message && !MACHINE_CODE.test(message)) return message
  const code = error.code ?? message
  if (code && DAEMON_ERROR_TEXT[code]) return DAEMON_ERROR_TEXT[code]
  if (error.status === 429) return '待配对请求太多，请稍后再试。'
  if (error.status === 503) return '平台尚未开通电脑接入，请联系平台部署负责人。'
  return errorText(error, fallback)
}

/** enabled 存在时写入目标状态，而非盲目反转，确保 409 刷新后的再次确认幂等。 */
export function workspacePutBody(
  workspace: AcpWorkspaceView,
  hosts: readonly AcpHostInput[],
  profiles: readonly AcpProfileInput[],
  toggleId?: string,
  enabled?: boolean,
) {
  const offline = new Set(workspace.offlineAgentIds)
  const before = new Set(workspace.profiles.map(item => item.id))
  const after = new Set(profiles.map(item => item.id))
  for (const id of before) if (!after.has(id)) offline.delete(id)
  for (const id of after) if (!before.has(id)) offline.add(id)
  if (toggleId) {
    if (enabled === undefined) {
      if (offline.has(toggleId)) offline.delete(toggleId)
      else offline.add(toggleId)
    } else if (enabled) offline.delete(toggleId)
    else offline.add(toggleId)
  }
  return {
    revision: workspace.revision,
    hosts: hosts.map(hostInput),
    profiles: profiles.map(profile => {
      const input = profileInput(profile)
      const existing = workspace.profiles.find(item => item.id === profile.id)
      if (!existing?.shared) delete input.shared
      return input
    }),
    offlineAgentIds: [...offline],
  }
}

export function putWorkspace(
  workspace: AcpWorkspaceView,
  hosts: readonly AcpHostInput[],
  profiles: readonly AcpProfileInput[],
  toggleId?: string,
  enabled?: boolean,
): Promise<{ ok: boolean }> {
  return botApi('PUT', '/acp/workspace', workspacePutBody(workspace, hosts, profiles, toggleId, enabled))
}

export function putAssistantSharing(workspace: AcpWorkspaceView, agentId: string, shared: boolean): Promise<{ ok: boolean; revision: string }> {
  return botApi('PUT', `/acp/assistants/${encodeURIComponent(agentId)}/share`, { revision: workspace.revision, shared })
}

function isNodeMap(value: unknown): value is Record<string, AcpNodeState> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 发起配对：新建电脑传名称，重新配对传 hostId；installCommand 原样展示。 */
export async function createAcpPairing(input: { name: string; assistantControl?: true } | { hostId: string }): Promise<AcpPairing> {
  const result = await botApi<AcpPairing>('POST', '/acp/hosts/pairing', input)
  if (result?.ok !== true || typeof result.pairingCode !== 'string' || !result.pairingCode
    || typeof result.hostId !== 'string' || !result.hostId
    || typeof result.installCommand !== 'string' || (!result.installCommand && !result.posixCommand)
    || typeof result.expiresAt !== 'number' || !Number.isFinite(result.expiresAt)) {
    throw new Error('未取得完整的安装命令，请重试。')
  }
  return result
}

const PAIRING_STATES: readonly AcpPairingState[] = ['pending', 'paired', 'expired', 'unknown']

export async function getAcpPairing(pairingCode: string): Promise<AcpPairingStatus> {
  const result = await botApi<AcpPairingStatus>('GET', `/acp/pairing/${encodeURIComponent(pairingCode)}`)
  if (result?.ok !== true || !PAIRING_STATES.includes(result.state)
    || typeof result.expiresAt !== 'number' || !Number.isFinite(result.expiresAt)) {
    throw new Error('配对状态响应不完整，请重试。')
  }
  return result
}

/** 撤销连接：主机仍在列表里，状态变为已撤销，助手绑定保留。 */
export async function revokeAcpHost(hostId: string, revision: string): Promise<AcpRevokeResult> {
  const result = await botApi<AcpRevokeResult>('POST', `/acp/hosts/${encodeURIComponent(hostId)}/revoke`, { revision })
  if (result?.ok !== true || typeof result.revision !== 'string' || !result.revision || !isNodeMap(result.nodes)) {
    throw new Error('撤销响应不完整，请重试。')
  }
  return result
}

export async function setAcpDefaultHost(hostId: string, revision: string, value: boolean, key: 'default' | 'autoUpgrade' = 'default'): Promise<AcpDefaultResult> {
  const result = await botApi<AcpDefaultResult>('POST', `/acp/hosts/${encodeURIComponent(hostId)}/${key}`, { revision, value })
  if (result?.ok !== true || typeof result.revision !== 'string' || !result.revision || !Array.isArray(result.hosts)) {
    throw new Error('电脑设置响应不完整，请重试。')
  }
  return result
}

export async function upgradeAcpHost(hostId: string, revision: string): Promise<{ ok: true }> {
  const result = await botApi<{ ok?: boolean }>('POST', `/acp/hosts/${encodeURIComponent(hostId)}/upgrade`, { revision })
  if (result?.ok !== true) throw new Error('升级响应不完整，请重试。')
  return { ok: true }
}

export async function testAcpAgent(workspace: AcpWorkspaceView, agentId: string): Promise<AcpTestOutcome> {
  try {
    const result = await botApi<{ ok: true; models?: unknown; verified?: unknown }>('POST', '/acp/test', { revision: workspace.revision, agentId })
    const models = Array.isArray(result?.models) ? result.models.filter((model): model is string => typeof model === 'string') : []
    return { ok: true, models, ...(result?.verified === true ? { verified: true as const } : {}) }
  } catch (error) {
    return { ok: false, error: errorText(error, '测试连接失败') }
  }
}
