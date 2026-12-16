import { botApi } from '@/lib/botApi'
import { errorText } from './policyView'

/**
 * 助手工作区（本机 / SSH / WSL 助手与远程主机）的展示模型与提交封装：
 * 类型对齐 PUT /api/admin/acp/workspace 与 POST /api/admin/acp/test 的口径。
 * 本文件只含纯函数与请求封装，不引 React / UI 组件，单测在 node 环境直接覆盖（acpWorkspace.test.ts）。
 *
 * 登记与角色分配是两件事：这里的登记保存（PUT）立即生效；
 * 助手的使用权限由机主通过权限策略接口单独保存。
 */

/** 与后端登记口径一致：小写字母开头，其后为小写字母、数字、下划线或连字符，最长 48 位。 */
export const ACP_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/

/** 名称与连接目标的长度上限，与后端登记文件口径一致。 */
export const ACP_NAME_MAX = 80
export const ACP_TARGET_MAX = 255

/** 可选模型 ID 的长度上限（仅前端提示，不参与协议）。 */
export const ACP_MODEL_MAX = 200

export type AcpHost = { id: string; name: string; kind: 'ssh' | 'wsl'; target: string; port?: number }
export type AcpProfile = { id: string; name: string; preset: string; hostId?: string; cwd: string; model?: string }
export type AcpPresetView = { id: string; name: string; remote: boolean; installed: boolean }
export type AcpEnvironment = {
  id: string
  name: string
  installed: boolean
  command: string
  installPackages: string[]
  instructions: string
}
export type AcpInspection = { environments: AcpEnvironment[]; defaultCwd?: string }
export type AcpWorkspaceView = {
  agents: { id: string; name: string }[]
  agentRegistryStatus: 'ready' | 'missing' | 'invalid'
  offlineAgentIds: string[]
  revision: string
  status: 'ready' | 'missing' | 'invalid'
  hosts: AcpHost[]
  profiles: AcpProfile[]
  presets: AcpPresetView[]
  defaultCwd: string
}

/** 测试连接的结果：成功带可选模型列表，失败带可直接展示的中文原因。 */
export type AcpTestOutcome = { ok: true; models: string[] } | { ok: false; error: string }

/** 表单草稿：hostId / preset 为空串表示未选，port 以文本暂存，保存前由 sanitize* 收敛。 */
export interface HostFormState { id: string; name: string; kind: AcpHost['kind']; target: string; port: string }
export interface ProfileFormState { id: string; name: string; hostId: string; preset: string; cwd: string; model: string }

/** 名称 → 合法 ID 候选：小写化、非法字符折叠为连字符、去掉开头非字母与首尾连字符；拿不到字母开头时回落 agent。 */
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

/** 由名称生成不与现有 ID 冲突的候选（后缀 -2 起），主机与助手共用同一规则。 */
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

/** ID 语法校验；合法返回 null。 */
export function acpIdError(id: string): string | null {
  const trimmed = id.trim()
  if (!trimmed) return 'ID 不能为空。'
  if (!ACP_ID_PATTERN.test(trimmed)) return 'ID 需以小写字母开头，只能含小写字母、数字、下划线或连字符，最长 48 位。'
  return null
}

/** 主机表单 → 登记项：收敛可选字段（空端口与空 hostId / model 一律不带）。 */
export function hostFormFrom(host: AcpHost | null): HostFormState {
  if (!host) return { id: '', name: '', kind: 'ssh', target: '', port: '' }
  return { id: host.id, name: host.name, kind: host.kind, target: host.target, port: host.port === undefined ? '' : String(host.port) }
}

/** 助手表单 → 登记项；新建时工作目录预填工作区默认目录（由后端负责创建）。 */
export function profileFormFrom(profile: AcpProfile | null, defaultCwd = ''): ProfileFormState {
  if (!profile) return { id: '', name: '', hostId: '', preset: '', cwd: defaultCwd, model: '' }
  return { id: profile.id, name: profile.name, hostId: profile.hostId ?? '', preset: profile.preset, cwd: profile.cwd, model: profile.model ?? '' }
}

export function sanitizeHost(form: HostFormState): AcpHost {
  const host: AcpHost = { id: form.id.trim(), name: form.name.trim(), kind: form.kind, target: form.target.trim() }
  const port = form.port.trim()
  if (form.kind === 'ssh' && /^\d+$/.test(port)) host.port = Number(port)
  return host
}

export function sanitizeProfile(form: ProfileFormState): AcpProfile {
  const profile: AcpProfile = { id: form.id.trim(), name: form.name.trim(), preset: form.preset, cwd: form.cwd.trim() }
  const hostId = form.hostId.trim()
  if (hostId) profile.hostId = hostId
  const model = form.model.trim()
  if (model) profile.model = model
  return profile
}

/** 主机表单校验；ignoreId 供编辑时豁免自身。合法返回 null。 */
export function hostFormError(form: HostFormState, hosts: readonly AcpHost[], ignoreId?: string): string | null {
  const id = acpIdError(form.id)
  if (id) return id
  if (hosts.some(host => host.id === form.id.trim() && host.id !== ignoreId)) return `主机 ID「${form.id.trim()}」已存在。`
  const name = form.name.trim()
  if (!name) return '请填写主机名称。'
  if (name.length > ACP_NAME_MAX) return `主机名称最多 ${ACP_NAME_MAX} 个字符。`
  const target = form.target.trim()
  if (!target) return form.kind === 'ssh' ? '请填写 SSH 连接目标，例如 dev 或 user@host。' : '请填写 WSL 发行版名称。'
  if (/\s/.test(target)) return '连接目标不能包含空白字符。'
  if (target.length > ACP_TARGET_MAX) return `连接目标最多 ${ACP_TARGET_MAX} 个字符。`
  const port = form.port.trim()
  if (form.kind === 'wsl' && port) return 'WSL 主机不需要端口。'
  if (form.kind === 'ssh' && port) {
    const value = Number(port)
    if (!/^\d+$/.test(port) || !Number.isInteger(value) || value < 1 || value > 65535) return '端口需为 1-65535 的数字，可不填。'
  }
  return null
}

/** 助手表单校验：位置、预设匹配与目录非空；ignoreId 供编辑时豁免自身。合法返回 null。 */
export function profileFormError(form: ProfileFormState, workspace: AcpWorkspaceView, ignoreId?: string): string | null {
  const id = acpIdError(form.id)
  if (id) return id
  if (workspace.profiles.some(profile => profile.id === form.id.trim() && profile.id !== ignoreId)) return `助手 ID「${form.id.trim()}」已被使用。`
  const name = form.name.trim()
  if (!name) return '请填写助手名称。'
  if (name.length > ACP_NAME_MAX) return `助手名称最多 ${ACP_NAME_MAX} 个字符。`
  const hostId = form.hostId.trim()
  if (hostId && !workspace.hosts.some(host => host.id === hostId)) return '所选远程主机不存在，请重新选择运行位置。'
  if (!form.preset) return '请选择助手预设。'
  if (!workspace.presets.some(preset => preset.id === form.preset)) return '所选预设已不可用，请重新选择。'
  if (!presetsForHost(workspace.presets, hostId || undefined).some(preset => preset.id === form.preset)) return '所选预设与运行位置不匹配，请重新选择。'
  if (!form.cwd.trim()) return '请填写工作目录。'
  if (form.model.trim().length > ACP_MODEL_MAX) return `模型 ID 最多 ${ACP_MODEL_MAX} 个字符。`
  return null
}

/** remote 表示同时支持远端，本机能使用所有预设。 */
export function presetsForHost(presets: readonly AcpPresetView[], hostId: string | undefined): AcpPresetView[] {
  return presets.filter(preset => !hostId || preset.remote)
}

export type AssistantStatus = 'all' | 'online' | 'offline'

export function assistantRows(workspace: AcpWorkspaceView, query: string, status: AssistantStatus) {
  const offline = new Set(workspace.offlineAgentIds)
  const profiles = new Map(workspace.profiles.map(profile => [profile.id, profile]))
  const needle = query.trim().toLowerCase()
  return workspace.agents.map(agent => {
    const profile = profiles.get(agent.id)
    const host = workspace.hosts.find(item => item.id === profile?.hostId)
    const preset = profile ? workspace.presets.find(item => item.id === profile.preset)?.name ?? profile.preset : '机主登记'
    const location = host ? `${hostKindLabel(host.kind)} · ${host.name}` : '本地主机'
    return { ...agent, profile, preset, location, offline: offline.has(agent.id) }
  }).filter(row => (status === 'all' || row.offline === (status === 'offline')) &&
    [row.id, row.name, row.preset, row.location, row.profile?.model].some(text => text?.toLowerCase().includes(needle)))
}

/** 主机检测和安装只传登记 ID，不能把本机的 installed 当成远端检测结果。 */
export async function hostEnvironments(revision: string, hostId: string, preset?: string): Promise<AcpInspection> {
  const result = await botApi<AcpInspection>('POST', `/acp/environments${preset ? '/install' : ''}`, {
    revision, ...(hostId ? { hostId } : {}), ...(preset ? { preset } : {}),
  })
  if (!Array.isArray(result?.environments)) throw new Error('未取得完整的主机环境信息，请重新检测。')
  return result
}

export function newAssistantForm(workspace: AcpWorkspaceView, name: string, hostId: string, preset: string, inspection?: AcpInspection): ProfileFormState | null {
  if (!inspection?.environments.some(item => item.id === preset && item.installed)) return null
  const cwd = hostId ? inspection.defaultCwd : workspace.defaultCwd
  if (!cwd || (hostId && !cwd.startsWith('/'))) return null
  const id = suggestAcpId(name, [...workspace.agents.map(item => item.id), ...workspace.offlineAgentIds])
  return { id, name, hostId, preset, cwd, model: '' }
}

/** 引用防护：正在使用某主机的助手登记。 */
export function profilesUsingHost(profiles: readonly AcpProfile[], hostId: string): AcpProfile[] {
  return profiles.filter(profile => profile.hostId === hostId)
}

export function hostKindLabel(kind: AcpHost['kind']): string {
  return kind === 'ssh' ? 'SSH' : 'WSL'
}

/** 主机连接目标展示：SSH 追加可选端口，WSL 即发行版名称。 */
export function hostTargetText(host: AcpHost): string {
  return host.port === undefined ? host.target : `${host.target}:${host.port}`
}

export function hostUsageText(usageCount: number): string {
  return usageCount > 0 ? `已被 ${usageCount} 个助手使用` : '未被使用'
}

/** 测试成功的可见结论：模型列表有则报数量，无则说明使用默认模型。 */
export function testOutcomeText(models: readonly string[]): string {
  return models.length > 0 ? `连接成功 · 可用模型 ${models.length} 个` : '连接成功 · 未报告模型列表，使用默认模型'
}

export function testModelsText(models: readonly string[]): string {
  return models.join('、')
}

/** 新增默认下线，移除托管记录时只清理对应状态，保留机主登记。 */
export function workspacePutBody(workspace: AcpWorkspaceView, hosts: readonly AcpHost[], profiles: readonly AcpProfile[], toggleId?: string) {
  const offline = new Set(workspace.offlineAgentIds)
  const before = new Set(workspace.profiles.map(item => item.id))
  const after = new Set(profiles.map(item => item.id))
  for (const id of before) if (!after.has(id)) offline.delete(id)
  for (const id of after) if (!before.has(id)) offline.add(id)
  if (toggleId) {
    if (offline.has(toggleId)) offline.delete(toggleId)
    else offline.add(toggleId)
  }
  return {
    revision: workspace.revision,
    hosts: hosts.map(host => ({ ...host })),
    profiles: profiles.map(profile => ({ ...profile })),
    offlineAgentIds: [...offline],
  }
}

export function putWorkspace(workspace: AcpWorkspaceView, hosts: readonly AcpHost[], profiles: readonly AcpProfile[], toggleId?: string): Promise<{ ok: boolean }> {
  return botApi('PUT', '/acp/workspace', workspacePutBody(workspace, hosts, profiles, toggleId))
}

/** 测试连接：实际握手并新建会话，不发送 prompt；失败以非 200 返回中文原因，这里收敛为可展示的结果。 */
export async function testAcpAgent(workspace: AcpWorkspaceView, agentId: string): Promise<AcpTestOutcome> {
  try {
    const result = await botApi<{ ok: true; models?: unknown }>('POST', '/acp/test', { revision: workspace.revision, agentId })
    const models = Array.isArray(result?.models) ? result.models.filter((model): model is string => typeof model === 'string') : []
    return { ok: true, models }
  } catch (error) {
    return { ok: false, error: errorText(error, '测试连接失败') }
  }
}
