import { botApi } from '@/lib/botApi'
import { errorText } from './policyView'

/** 助手工作区只管理远程 SSH 主机；资源归属与成员可见性完全由后端判定。 */
export const ACP_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/
export const ACP_NAME_MAX = 80
export const ACP_TARGET_MAX = 255
export const ACP_MODEL_MAX = 200

export const ACP_AGENT_PRESETS = [
  { id: 'zcode', name: 'ZCode' },
  { id: 'codeagent', name: 'CodeAgent3.x' },
  { id: 'deepseek', name: 'DeepSeek' },
] as const

const AGENT_PRESET_BY_ID = new Map<string, (typeof ACP_AGENT_PRESETS)[number]>(
  ACP_AGENT_PRESETS.map(preset => [preset.id, preset]),
)

export type AcpHostOs = 'windows' | 'linux'
export type AcpHostInput = {
  id: string
  name: string
  kind: 'ssh'
  os: AcpHostOs
  target: string
  port?: number
}
export type AcpHost = AcpHostInput & { ownerId: number }
export type AcpProfileInput = {
  id: string
  name: string
  preset: string
  hostId: string
  cwd: string
  model?: string
}
export type AcpProfile = AcpProfileInput & { ownerId: number; welinkConfigured: boolean | null }
export type AcpPresetView = { id: string; name: string; remote: boolean; installed: boolean }
export type AcpEnvironment = {
  id: string
  name: string
  installed: boolean
  command: string
  installPackages: string[]
  instructions: string
  missing?: string
}
export type AcpInspection = { ok: true; environments: AcpEnvironment[] }
export type AcpWorkspaceView = {
  agents: { id: string; name: string }[]
  agentRegistryStatus: 'ready' | 'missing' | 'invalid'
  offlineAgentIds: string[]
  revision: string
  status: 'ready' | 'missing' | 'invalid'
  hosts: AcpHost[]
  profiles: AcpProfile[]
  presets: AcpPresetView[]
  secretsStatus: 'ready' | 'unavailable'
}

export type AcpTestOutcome = { ok: true; models: string[] } | { ok: false; error: string }
export type AcpSshKey = { ok: true; publicKey: string; revision: string }
export type AcpSshCheck =
  | { ok: true; revision: string }
  | { ok: false; requiresTrust: true; fingerprint: string; revision: string }

export interface HostFormState { id: string; name: string; os: AcpHostOs; target: string; port: string }
export interface ProfileFormState { id: string; name: string; hostId: string; preset: string; cwd: string; model: string }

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

export function hostFormFrom(host: AcpHost | null): HostFormState {
  if (!host) return { id: '', name: '', os: 'windows', target: '', port: '' }
  return { id: host.id, name: host.name, os: host.os, target: host.target, port: host.port === undefined ? '' : String(host.port) }
}

export function profileFormFrom(profile: AcpProfile | null): ProfileFormState {
  if (!profile) return { id: '', name: '', hostId: '', preset: '', cwd: '', model: '' }
  return {
    id: profile.id,
    name: profile.name,
    hostId: profile.hostId,
    preset: profile.preset,
    cwd: profile.cwd,
    model: profile.model ?? '',
  }
}

/** ownerId 与 welinkConfigured 是只读服务端字段，绝不通过全量工作区写回。 */
export function hostInput(host: AcpHostInput): AcpHostInput {
  const input: AcpHostInput = {
    id: host.id,
    name: host.name,
    kind: 'ssh',
    os: host.os,
    target: host.target,
  }
  if (host.port !== undefined) input.port = host.port
  return input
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
  return input
}

export function sanitizeHost(form: HostFormState): AcpHostInput {
  const host: AcpHostInput = {
    id: form.id.trim(),
    name: form.name.trim(),
    kind: 'ssh',
    os: form.os,
    target: form.target.trim(),
  }
  if (/^\d+$/.test(form.port.trim())) host.port = Number(form.port.trim())
  return host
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
  if (model) profile.model = model
  return profile
}

export function hostFormError(form: HostFormState, hosts: readonly AcpHost[], ignoreId?: string): string | null {
  const id = acpIdError(form.id)
  if (id) return id
  if (hosts.some(host => host.id === form.id.trim() && host.id !== ignoreId)) return `主机 ID「${form.id.trim()}」已存在。`
  const name = form.name.trim()
  if (!name) return '请填写主机名称。'
  if (name.length > ACP_NAME_MAX) return `主机名称最多 ${ACP_NAME_MAX} 个字符。`
  if (form.os !== 'windows' && form.os !== 'linux') return '请选择 Windows 或 Linux 主机。'
  const target = form.target.trim()
  if (!target) return '请填写用户名@主机地址，例如 user@192.168.1.10。'
  if (/\s/.test(target)) return '连接目标不能包含空白字符。'
  const [user, address, extra] = target.split('@')
  if (!user || !address || extra !== undefined || !/^[A-Za-z0-9._-]{1,64}$/.test(user)
    || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(address)) {
    return '请使用“用户名@IP 或 DNS 地址”，不要填写本机 SSH 别名。'
  }
  if (target.length > ACP_TARGET_MAX) return `连接目标最多 ${ACP_TARGET_MAX} 个字符。`
  const port = form.port.trim()
  if (port) {
    const value = Number(port)
    if (!/^\d+$/.test(port) || !Number.isInteger(value) || value < 1 || value > 65535) return '端口需为 1-65535 的数字，可不填。'
  }
  return null
}

export function isFixedAgentPreset(preset: string): boolean {
  return AGENT_PRESET_BY_ID.has(preset)
}

export function fixedAgentEnvironments(entries: readonly AcpEnvironment[]): AcpEnvironment[] {
  return entries.filter(entry => isFixedAgentPreset(entry.id))
    .map(entry => ({ ...entry, name: AGENT_PRESET_BY_ID.get(entry.id)!.name }))
}

export function profileFormError(form: ProfileFormState, workspace: AcpWorkspaceView, ignoreId?: string): string | null {
  const id = acpIdError(form.id)
  if (id) return id
  if (workspace.profiles.some(profile => profile.id === form.id.trim() && profile.id !== ignoreId)) return `助手 ID「${form.id.trim()}」已被使用。`
  const name = form.name.trim()
  if (!name) return '请填写助手名称。'
  if (name.length > ACP_NAME_MAX) return `助手名称最多 ${ACP_NAME_MAX} 个字符。`
  const hostId = form.hostId.trim()
  if (!hostId) return '一个助手必须绑定一台远程主机。'
  const host = workspace.hosts.find(item => item.id === hostId)
  if (!host) return '所选远程主机不存在，请重新选择。'
  const existing = ignoreId ? workspace.profiles.find(profile => profile.id === ignoreId) : undefined
  if (existing && host.ownerId !== existing.ownerId) return '改绑不能变更助手归属，请选择同一归属账号的主机。'
  if (!form.preset) return '请选择 Agent。'
  if (!isFixedAgentPreset(form.preset)) return 'Agent 仅支持 ZCode、CodeAgent3.x 和 DeepSeek。'
  if (!workspace.presets.some(preset => preset.id === form.preset)) return '所选 Agent 已不可用，请重新选择。'
  if (!presetsForHost(workspace.presets, hostId).some(preset => preset.id === form.preset)) return '所选 Agent 不支持远程运行，请重新选择。'
  const cwdError = hostCwdError(host, form.cwd)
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

export function assistantRows(workspace: AcpWorkspaceView, query: string, status: AssistantStatus) {
  const offline = new Set(workspace.offlineAgentIds)
  const profiles = new Map(workspace.profiles.map(profile => [profile.id, profile]))
  const needle = query.trim().toLowerCase()
  return workspace.agents.map(agent => {
    const profile = profiles.get(agent.id)
    const host = workspace.hosts.find(item => item.id === profile?.hostId)
    const preset = profile
      ? AGENT_PRESET_BY_ID.get(profile.preset)?.name ?? workspace.presets.find(item => item.id === profile.preset)?.name ?? profile.preset
      : '未绑定 Agent'
    const location = host ? `${hostOsLabel(host.os)} · ${host.name}` : '未绑定主机'
    return { ...agent, profile, preset, location, offline: offline.has(agent.id) }
  }).filter(row => (status === 'all' || row.offline === (status === 'offline')) &&
    [row.id, row.name, row.preset, row.location, row.profile?.model].some(text => text?.toLowerCase().includes(needle)))
}

export async function hostEnvironments(revision: string, hostId: string, preset?: string): Promise<AcpInspection> {
  const result = await botApi<AcpInspection>('POST', `/acp/environments${preset ? '/install' : ''}`, {
    revision,
    hostId,
    ...(preset ? { preset } : {}),
  })
  if (result?.ok !== true || !Array.isArray(result.environments)) throw new Error('未取得完整的主机环境信息，请重新检测。')
  return result
}

export function hostCwdError(host: AcpHost, cwd: string): string | null {
  const value = cwd.trim()
  if (!value) return '请填写远程工作目录。'
  if (value.length > 4096) return '工作目录最多 4096 个字符。'
  if (host.os === 'linux' && !value.startsWith('/')) return 'Linux 工作目录必须是以 / 开头的绝对路径。'
  if (host.os === 'windows' && !/^[a-zA-Z]:[\\/]/.test(value) && !value.startsWith('\\\\')) {
    return 'Windows 工作目录必须是带盘符的绝对路径或 UNC 共享路径。'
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
  if (hostCwdError(host, cwd)) return null
  const id = suggestAcpId(name, [...workspace.agents.map(item => item.id), ...workspace.offlineAgentIds])
  return { id, name, hostId, preset, cwd: cwd.trim(), model: '' }
}

export function profilesUsingHost(profiles: readonly AcpProfile[], hostId: string): AcpProfile[] {
  return profiles.filter(profile => profile.hostId === hostId)
}

/** 新建不猜测操作人 owner；编辑既有助手时，改绑只能在其既有 owner 的主机间进行。 */
export function hostsForAssistant(hosts: readonly AcpHost[], profile?: AcpProfile): AcpHost[] {
  return profile ? hosts.filter(host => host.ownerId === profile.ownerId) : [...hosts]
}

export function hostOsLabel(os: AcpHostOs): string {
  return os === 'windows' ? 'Windows SSH' : 'Linux SSH'
}

export function hostTargetText(host: AcpHostInput): string {
  return host.port === undefined ? host.target : `${host.target}:${host.port}`
}

export function hostUsageText(usageCount: number): string {
  return usageCount > 0 ? `已被 ${usageCount} 个助手使用` : '未被使用'
}

export function testOutcomeText(models: readonly string[]): string {
  return models.length > 0 ? `连接成功 · 可用模型 ${models.length} 个` : '连接成功 · 未报告模型列表，使用默认模型'
}

export function testModelsText(models: readonly string[]): string {
  return models.join('、')
}

export function welinkCredentialsValue(ak: string, sk: string): { ak: string; sk: string } | null {
  const accessKey = ak.trim()
  const secretKey = sk.trim()
  if (!accessKey && !secretKey) return null
  return { ak: accessKey, sk: secretKey }
}

export function welinkCredentialsError(ak: string, sk: string): string | null {
  const credentials = welinkCredentialsValue(ak, sk)
  if (credentials && (!credentials.ak || !credentials.sk)) return 'WeLink AK 和 SK 必须同时填写；留空两项则保留现有凭据。'
  return null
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
    profiles: profiles.map(profileInput),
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

/** 凭据与助手配置由后端在同一事务保存；调用方不得降级为两次 HTTP。 */
export function putWelinkIdentity(workspace: AcpWorkspaceView, agentId: string, profile: AcpProfileInput, ak: string, sk: string): Promise<{ ok: boolean }> {
  const credentials = welinkCredentialsValue(ak, sk)
  if (!credentials || welinkCredentialsError(ak, sk)) return Promise.reject(new Error('WeLink AK 和 SK 必须同时填写。'))
  if (workspace.secretsStatus === 'unavailable') return Promise.reject(new Error('WeLink 凭据状态不可读，暂不能更换凭据。'))
  const { id: _id, ...profilePatch } = profileInput(profile)
  return botApi('PUT', `/acp/assistants/${encodeURIComponent(agentId)}/welink-identity`, {
    revision: workspace.revision,
    profile: profilePatch,
    ...credentials,
  })
}

export async function createHostSshKey(hostId: string, revision: string): Promise<AcpSshKey> {
  const result = await botApi<AcpSshKey>('POST', `/acp/hosts/${encodeURIComponent(hostId)}/ssh/key`, { revision })
  if (result?.ok !== true || typeof result.publicKey !== 'string' || !result.publicKey
    || typeof result.revision !== 'string' || !result.revision) {
    throw new Error('未取得完整的 SSH 公钥，请重试。')
  }
  return result
}

export async function checkHostSsh(hostId: string, revision: string): Promise<AcpSshCheck> {
  const result = await botApi<AcpSshCheck>('POST', `/acp/hosts/${encodeURIComponent(hostId)}/ssh/check`, { revision })
  if (result?.ok === true && typeof result.revision === 'string' && result.revision) return result
  if (result?.ok === false && result.requiresTrust === true && typeof result.fingerprint === 'string'
    && result.fingerprint && typeof result.revision === 'string' && result.revision) return result
  throw new Error('SSH 检查响应不完整，请重试。')
}

export function trustHostSsh(hostId: string, revision: string, fingerprint: string): Promise<{ ok: true; revision: string }> {
  return botApi('POST', `/acp/hosts/${encodeURIComponent(hostId)}/ssh/trust`, { revision, fingerprint })
}

export async function testAcpAgent(workspace: AcpWorkspaceView, agentId: string): Promise<AcpTestOutcome> {
  try {
    const result = await botApi<{ ok: true; models?: unknown }>('POST', '/acp/test', { revision: workspace.revision, agentId })
    const models = Array.isArray(result?.models) ? result.models.filter((model): model is string => typeof model === 'string') : []
    return { ok: true, models }
  } catch (error) {
    return { ok: false, error: errorText(error, '测试连接失败') }
  }
}
