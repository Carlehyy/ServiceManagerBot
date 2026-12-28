import { matchesComputer, recentContact, selectableModels } from './acpWorkspace'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import {
  ACP_AGENT_PRESETS,
  ACP_ID_PATTERN,
  acpHostComputerText,
  acpHostOsText,
  acpNodeOffline,
  acpNodeOnline,
  acpNodeState,
  acpNodeStatus,
  acpUpgradeNotice,
  acpUpgradeSettled,
  acpUpgradeState,
  assistantHostId,
  assistantRows,
  createAcpPairing,
  daemonErrorText,
  fixedAgentEnvironments,
  selectedAssistantEnvironment,
  suggestedAssistantDirectory,
  formatLastSeenAt,
  getAcpPairing,
  hostCwdError,
  hostEnvironments,
  hostUsageText,
  hostsForAssistant,
  listHostDirectories,
  newAssistantForm,
  presetsForHost,
  profileFormError,
  profileFormFrom,
  profilesUsingHost,
  putAssistantSharing,
  putWelinkIdentity,
  putWorkspace,
  revokeAcpHost,
  sanitizeProfile,
  setAcpDefaultHost,
  slugifyAcpId,
  suggestAcpId,
  testAcpAgent,
  testModelsText,
  testOutcomeText,
  upgradeAcpHost,
  upgradeReasonText,
  UPGRADE_TIMEOUT_TEXT,
  UPGRADE_UNKNOWN_REASON_TEXT,
  UPGRADE_WAITING_TEXT,
  welinkCredentialsError,
  welinkCredentialsValue,
  workspacePutBody,
  type AcpDaemonInfo,
  type AcpHost,
  type AcpNodeState,
  type AcpNodeUpgrade,
  type AcpProfile,
  type AcpUpgradeWait,
  type AcpWorkspaceView,
} from './acpWorkspace'

vi.mock('@/lib/botApi', () => ({ botApi: vi.fn() }))

const HOSTS: AcpHost[] = [
  { id: 'dev', name: 'Windows 开发机', kind: 'daemon', os: 'windows', ownerId: 7, default: true },
  { id: 'lab', name: '实验室电脑', kind: 'daemon', os: 'windows', ownerId: 8 },
]
const NODES: Record<string, AcpNodeState> = {
  dev: { state: 'online', lastSeenAt: 1_700_000_000_000, daemonVersion: '1.2.0', computerName: 'DEV-PC', os: 'Windows 10.0.22631', update: null },
  lab: { state: 'offline', lastSeenAt: null, daemonVersion: null, computerName: null, os: null, update: null },
}
const DAEMON: AcpDaemonInfo = {
  enabled: true, pairingEnabled: true, serverUrl: 'wss://platform.example:8443',
  release: { version: '1.3.0', sha256: 'a'.repeat(64), size: 1024 }, disabledReason: null,
}
const PROFILES: AcpProfile[] = [
  { id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer', ownerId: 7, welinkConfigured: true, canShare: true },
  { id: 'remote-review', name: '远程复核', preset: 'codeagent', hostId: 'lab', cwd: 'C:\\acp\\review', model: 'glm-4.7', ownerId: 8, welinkConfigured: false, canShare: false },
]
const WORKSPACE: AcpWorkspaceView = {
  revision: 'r1',
  secretsStatus: 'ready',
  status: 'ready',
  agents: [...PROFILES.map(({ id, name }) => ({ id, name })), { id: 'agent', name: '待绑定助手' }],
  agentRegistryStatus: 'ready',
  offlineAgentIds: ['remote-review', 'agent'],
  hosts: HOSTS,
  profiles: PROFILES,
  presets: [
    { id: 'zcode', name: 'ZCode', remote: true, installed: true },
    { id: 'codeagent', name: 'CodeAgent 3.x', remote: true, installed: true },
    { id: 'deepseek', name: 'DeepSeek', remote: true, installed: true },
    { id: 'codex', name: 'Codex', remote: true, installed: true },
    { id: 'claude', name: 'Claude Code', remote: true, installed: true },
  ],
  daemon: DAEMON,
  nodes: NODES,
}

beforeEach(() => vi.mocked(botApi).mockReset())

describe('ID 生成与校验', () => {
  it('slug 清洗、回落与唯一后缀保持稳定', () => {
    expect(slugifyAcpId('Code Review')).toBe('code-review')
    expect(slugifyAcpId('复核助手')).toBe('agent')
    expect(slugifyAcpId('a'.repeat(80))).toHaveLength(48)
    expect(slugifyAcpId('a'.repeat(80))).toMatch(ACP_ID_PATTERN)
    expect(suggestAcpId('writer', ['writer', 'writer-2'])).toBe('writer-3')
    expect(suggestAcpId('复核', [])).toBe('agent')
  })
})

describe('助手表单', () => {
  it('回填助手表单，owner 与 WeLink 状态不进入表单', () => {
    expect(profileFormFrom(PROFILES[0])).toEqual({ id: 'writer', name: '写作助手', hostId: 'dev', preset: 'zcode', cwd: 'C:\\acp\\writer', model: '' })
    expect(profileFormFrom(null)).toEqual({ id: '', name: '', hostId: '', preset: '', cwd: '', model: '' })
    expect(profileFormFrom({ ...PROFILES[0]!, description: '复核代码' }).description).toBe('复核代码')
  })

  it('sanitize 收敛可选模型，不写入服务端只读字段', () => {
    expect(sanitizeProfile({ id: ' x ', name: ' X ', hostId: ' dev ', preset: 'zcode', cwd: ' C:\\w ', model: '  ' }))
      .toEqual({ id: 'x', name: 'X', hostId: 'dev', preset: 'zcode', cwd: 'C:\\w' })
  })

  it('助手 ID 不得与本人或可见共享助手冲突', () => {
    const form = { id: 'shared-one', name: '共享复用', hostId: 'dev', preset: 'zcode', cwd: 'C:\\acp\\build', model: '' }
    const workspace = { ...WORKSPACE, sharedProfiles: [{ id: 'shared-one', name: '同事助手', preset: 'deepseek', hostName: '同事电脑', offline: false }] }
    expect(profileFormError(form, workspace)).toContain('已被使用')
  })

  it('助手必须绑定一台已有电脑和固定 Agent，可改绑但不能回本机', () => {
    const base = { id: 'builder', name: '构建助手', hostId: 'dev', preset: 'zcode', cwd: 'C:\\acp\\build', model: '' }
    expect(profileFormError(base, WORKSPACE)).toBeNull()
    expect(profileFormError({ ...base, hostId: '' }, WORKSPACE)).toContain('必须绑定')
    expect(profileFormError({ ...base, hostId: 'ghost' }, WORKSPACE)).toContain('不存在')
    expect(profileFormError({ ...base, preset: '' }, WORKSPACE)).toContain('请选择 Agent')
    expect(profileFormError({ ...base, preset: 'claude' }, WORKSPACE)).toContain('仅支持')
    expect(profileFormError({ ...base, cwd: '' }, WORKSPACE)).toContain('工作目录')
    expect(profileFormError({ ...base, model: 'x'.repeat(201) }, WORKSPACE)).toContain('模型 ID')
    expect(profileFormError({ ...base, hostId: 'lab', preset: 'deepseek', cwd: 'C:\\build' }, WORKSPACE)).toBeNull()
    expect(profileFormError({ ...base, hostId: 'dev' }, WORKSPACE, 'writer')).toBeNull()
    expect(profileFormError({ ...base, hostId: 'lab', preset: 'deepseek', cwd: 'C:\\build' }, WORKSPACE, 'writer')).toContain('不能变更助手归属')
  })

  it('既有助手只列出同 owner 电脑；新建不在前端猜测或提交 owner', () => {
    expect(hostsForAssistant(HOSTS, PROFILES[0]).map(host => host.id)).toEqual(['dev'])
    expect(hostsForAssistant(HOSTS, PROFILES[1]).map(host => host.id)).toEqual(['lab'])
    expect(hostsForAssistant(HOSTS).map(host => host.id)).toEqual(['dev', 'lab'])
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES).hosts.every(host => !('ownerId' in host))).toBe(true)
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES).profiles.every(profile => !('ownerId' in profile))).toBe(true)
  })

  it('新建助手预选默认电脑；默认电脑不在列表时退回第一台', () => {
    expect(assistantHostId(HOSTS)).toBe('dev')
    expect(assistantHostId([{ ...HOSTS[0]!, default: undefined }, HOSTS[1]!])).toBe('dev')
    expect(assistantHostId([{ ...HOSTS[0]!, default: undefined }, { ...HOSTS[1]!, default: true }])).toBe('lab')
    expect(assistantHostId([])).toBe('')
    expect(assistantHostId(HOSTS, PROFILES[1])).toBe('lab')
  })
})

describe('固定 Agent 与电脑环境', () => {
  it('仅在线且唯一可用时自动选择，已选择但后来失效时等待用户重选', () => {
    const available = { id: 'deepseek', name: 'DeepSeek', installed: true, command: 'deepseek', installPackages: [], instructions: '' }
    const missing = { ...available, id: 'codeagent', installed: false }
    expect(selectedAssistantEnvironment([available, missing], '', true)).toBe(available)
    expect(selectedAssistantEnvironment([available, missing], '', false)).toBeUndefined()
    expect(selectedAssistantEnvironment([available, missing], 'codeagent', true)).toBeUndefined()
    expect(selectedAssistantEnvironment([available, { ...available, id: 'codex' }], '', true)).toBeUndefined()
  })

  it('推荐目录取自当前电脑，不依赖已选 Agent，也不沿用上一台电脑的路径', () => {
    expect(suggestedAssistantDirectory(undefined, 'assistant-01', 'linux')).toBe('')
    expect(suggestedAssistantDirectory('C:\\preview\\', 'assistant-01', 'windows')).toBe('C:\\preview\\assistant-01')
    expect(suggestedAssistantDirectory('C:\\preview\\', 'assistant-01', 'linux')).toBe('')
    expect(suggestedAssistantDirectory('/home/preview/', 'assistant-01', 'linux')).toBe('/home/preview/assistant-01')
  })

  it('提供四种 ACP 助手，其他预设和空电脑均不可选', () => {
    expect(ACP_AGENT_PRESETS.map(item => item.id)).toEqual(['zcode', 'codeagent', 'deepseek', 'codex'])
    expect(presetsForHost(WORKSPACE.presets, '').map(item => item.id)).toEqual([])
    expect(presetsForHost(WORKSPACE.presets, 'dev').map(item => [item.id, item.name])).toEqual([
      ['zcode', 'ZCode'], ['codeagent', 'CodeAgent3.x'], ['deepseek', 'DeepSeek'], ['codex', 'Codex'],
    ])
    expect(presetsForHost([{ id: 'zcode', name: 'ZCode', remote: false, installed: true }], 'dev')).toEqual([])
  })

  it('环境检测过滤其他 Agent；创建目录完全来自用户输入，不依赖 defaultCwd', () => {
    const zcode = { id: 'zcode', name: '旧名称', installed: true, command: 'zcode-acp', installPackages: [], instructions: '' }
    const claude = { ...zcode, id: 'claude' }
    const inspection = { ok: true as const, environments: [zcode] }
    expect(fixedAgentEnvironments([zcode, claude])).toEqual([{ ...zcode, name: 'ZCode' }])
    const missing = { ...zcode, id: 'codeagent', installed: false, missing: '未找到 CodeAgent 程序文件' }
    expect(fixedAgentEnvironments([missing])).toEqual([{ ...missing, name: 'CodeAgent3.x' }])
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', 'zcode', 'C:\\Users\\demo')).toBeNull()
    const first = newAssistantForm(WORKSPACE, '助手', 'dev', 'zcode', 'C:\\Users\\demo', inspection)
    const second = newAssistantForm(WORKSPACE, '配置测试 1227', 'dev', 'zcode', 'C:\\Users\\demo', inspection)
    expect(first).toMatchObject({ id: expect.stringMatching(ACP_ID_PATTERN), hostId: 'dev', cwd: 'C:\\Users\\demo' })
    expect(second?.id).toMatch(ACP_ID_PATTERN)
    // 不同成员看不到对方的私有助手，不能都使用 agent 或 agent-2。
    expect(second?.id).not.toBe(first?.id)
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', 'zcode', '/home/demo', inspection)).toBeNull()
    expect(newAssistantForm(WORKSPACE, '助手', 'lab', 'zcode', 'C:\\Users\\demo', inspection)).not.toBeNull()
    expect(newAssistantForm(WORKSPACE, '助手', 'lab', 'claude', 'C:\\Users\\demo', { ok: true, environments: [claude] })).toBeNull()
    expect(inspection).not.toHaveProperty('defaultCwd')
  })

  it('工作目录只接受 Windows 绝对路径或 UNC 共享路径', () => {
    expect(hostCwdError('C:\\work')).toBeNull()
    expect(hostCwdError('C:/work')).toBeNull()
    expect(hostCwdError('\\\\server\\share')).toBeNull()
    expect(hostCwdError('relative/work')).toContain('带盘符')
    expect(hostCwdError('/home/demo')).toContain('带盘符')
    expect(hostCwdError('')).toContain('请填写')
  })

  it('检测和安装始终携带 hostId，不提供本机请求', async () => {
    vi.mocked(botApi).mockResolvedValue({ ok: true, environments: [] })
    await hostEnvironments('r1', 'dev')
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/environments', { revision: 'r1', hostId: 'dev' })
    await hostEnvironments('r1', 'dev', 'zcode')
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/environments/install', { revision: 'r1', hostId: 'dev', preset: 'zcode' })
    vi.mocked(botApi).mockResolvedValue({})
    await expect(hostEnvironments('r1', 'dev')).rejects.toThrow('重新检测')
  })
})

describe('展示与筛选', () => {
  it('默认电脑标记、助手引用与测试文案正确', () => {
    expect(profilesUsingHost(PROFILES, 'dev').map(item => item.id)).toEqual(['writer'])
    expect(profilesUsingHost(PROFILES, 'lab').map(item => item.id)).toEqual(['remote-review'])
    expect(hostUsageText(0)).toBe('未被使用')
    expect(hostUsageText(2)).toBe('已被 2 个助手使用')
    expect(testOutcomeText(['glm-4.7', 'glm-4.6'])).toBe('连接成功 · 可用模型 2 个')
    expect(testOutcomeText(['qa'], true)).toContain('已回读模型和思考深度')
    expect(testOutcomeText([])).toContain('默认模型')
    expect(testModelsText(['a', 'b'])).toBe('a、b')
  })

  it('按公开名称、ID、电脑、Agent、模型和启停状态筛选，不暴露凭据', () => {
    for (const query of ['复核', 'REMOTE-', 'Windows', 'CodeAgent3', 'glm-4']) {
      expect(assistantRows(WORKSPACE, query, 'offline').map(row => row.id)).toEqual(['remote-review'])
    }
    expect(assistantRows(WORKSPACE, '', 'online').map(row => row.id)).toEqual(['writer'])
    expect(assistantRows(WORKSPACE, '待绑定', 'all')[0]).toMatchObject({ preset: '未绑定 Agent', location: '未绑定电脑' })
    const withShared = { ...WORKSPACE, agents: [...WORKSPACE.agents, { id: 'shared-one', name: '共享助手' }], sharedProfiles: [{ id: 'shared-one', name: '共享助手', preset: 'deepseek', hostName: '同事电脑', model: 'demo/shared', offline: false }] }
    expect(assistantRows(withShared, '同事电脑', 'online')[0]).toMatchObject({ canManage: false, shared: true, preset: 'DeepSeek', location: '共享 · 同事电脑', model: 'demo/shared' })
  })

  it('状态徽标只给离线和已撤销上色，在线保持中性', () => {
    expect(acpNodeStatus(NODES.dev)).toEqual({ label: '在线', variant: 'outline' })
    expect(acpNodeStatus({ ...NODES.lab!, lastSeenAt: 1_700_000_000_000 })).toEqual({ label: '离线', variant: 'destructive-light' })
    expect(acpNodeStatus({ ...NODES.lab!, lastSeenAt: null })).toEqual({ label: '未连接', variant: 'outline' })
    expect(acpNodeStatus({ ...NODES.lab!, state: 'revoked' })).toEqual({ label: '已撤销', variant: 'warning-light' })
    expect(acpNodeStatus(undefined)).toEqual({ label: '未连接', variant: 'outline' })
    expect(acpNodeOnline(NODES.dev)).toBe(true)
    expect(acpNodeOnline(NODES.lab)).toBe(false)
    expect(acpNodeOffline(NODES.lab)).toBe(true)
    expect(acpNodeOffline({ ...NODES.lab!, state: 'revoked' })).toBe(false)
    expect(acpNodeState(NODES, 'lab')).toBe(NODES.lab)
    expect(acpNodeState(NODES, 'ghost')).toBeUndefined()
  })

  it('计算机名与系统缺失时给占位说明，最近在线时间本地化', () => {
    expect(acpHostComputerText(NODES.dev)).toBe('DEV-PC')
    expect(acpHostComputerText(NODES.lab)).toBe('未登记计算机名')
    expect(acpHostOsText(NODES.dev)).toBe('Windows 10.0.22631')
    expect(acpHostOsText(NODES.lab)).toBe('Windows')
    expect(formatLastSeenAt(null)).toBe('从未上线')
    expect(formatLastSeenAt(Number.NaN)).toBe('从未上线')
    expect(formatLastSeenAt(1_700_000_000_000)).toMatch(/\d{4}/)
  })

  it('升级入口只在线且版本不同时出现，升级进行中显示进度', () => {
    expect(acpUpgradeState(DAEMON, NODES.dev)).toEqual({ visible: true, busy: false, label: '升级 Daemon' })
    expect(acpUpgradeState(DAEMON, NODES.lab).visible).toBe(false)
    expect(acpUpgradeState(DAEMON, { ...NODES.dev!, daemonVersion: '1.3.0' }).visible).toBe(false)
    expect(acpUpgradeState({ ...DAEMON, release: null }, NODES.dev).visible).toBe(false)
    expect(acpUpgradeState(DAEMON, { ...NODES.dev!, update: { state: 'offering', version: '1.3.0' } }))
      .toEqual({ visible: true, busy: true, label: '升级中…' })
    expect(acpUpgradeState(DAEMON, { ...NODES.dev!, update: { state: 'failed', version: '1.3.0', reason: '网络中断' } }).visible).toBe(true)
    // 新版本已经装好但旧进程还没上报新版本：不再提示“可以升级”，与升级结果保持一致。
    const upgraded = { state: 'succeeded' as const, version: '1.3.0', reason: null, at: 1 }
    expect(acpUpgradeState(DAEMON, { ...NODES.dev!, upgrade: upgraded }).visible).toBe(false)
    expect(acpUpgradeState(DAEMON, { ...NODES.dev!, upgrade: { ...upgraded, version: '1.2.5' } }).visible).toBe(true)
  })

  it('后端给出中文句子时原样显示，不用状态码的通用说明盖掉具体原因', () => {
    expect(daemonErrorText(new ApiError('平台还没有可用的 Daemon 升级包', 503, 'daemon_release_unavailable'), '兜底')).toBe('平台还没有可用的 Daemon 升级包')
    expect(daemonErrorText(new ApiError('接入证书不可用，需由平台部署负责人检查平台配置目录', 503, 'daemon_tls_unavailable'), '兜底')).toBe('接入证书不可用，需由平台部署负责人检查平台配置目录')
    expect(daemonErrorText(new ApiError('这台电脑未连接，请确认 Daemon 正在运行', 409, 'daemon_host_offline'), '兜底')).toBe('这台电脑未连接，请确认 Daemon 正在运行')
  })

  it('后端只给机器码时查表换成中文说明', () => {
    expect(daemonErrorText(new ApiError('OFFLINE', 409, 'daemon_host_offline'), '兜底')).toBe('这台电脑未连接，请确认 Daemon 正在运行。')
    expect(daemonErrorText(new ApiError('daemon_tls_unavailable', 503), '兜底')).toContain('接入证书不可用')
    expect(daemonErrorText(new ApiError('daemon_host_offline', 409), '兜底')).toBe('这台电脑未连接，请确认 Daemon 正在运行。')
    expect(daemonErrorText(new ApiError('daemon_release_unavailable', 409), '兜底')).toContain('升级包')
    expect(daemonErrorText(new ApiError('daemon_up_to_date', 409), '兜底')).toContain('最新版本')
    expect(daemonErrorText(new ApiError('daemon_busy', 409), '兜底')).toContain('稍后再试')
    expect(daemonErrorText(new ApiError('too_many', 429), '兜底')).toContain('待配对请求太多')
    expect(daemonErrorText(new ApiError('disabled', 503), '兜底')).toBe('平台尚未开通电脑接入，请联系平台部署负责人。')
    expect(daemonErrorText(new Error('网络中断'), '兜底')).toBe('网络中断')
    expect(daemonErrorText('unknown', '兜底')).toBe('兜底')
  })

  it('电脑接入没开通、证书不可用时把人指向平台部署负责人：管理员账号只管账号和反馈，改不了部署配置', () => {
    const operatorOnly = ['daemon_disabled', 'daemon_tls_unavailable'].map(code => daemonErrorText(new ApiError(code, 503), '兜底'))
    expect(operatorOnly).toEqual([
      '平台尚未开通电脑接入，请联系平台部署负责人。',
      '接入证书不可用，请联系平台部署负责人检查配置目录。',
    ])
    // 连状态码兜底（后端只回 503、没有可识别的原因码）也不能把普通成员支去「管理员」那里。
    expect(daemonErrorText(new ApiError('unrecognised', 503), '兜底')).toBe('平台尚未开通电脑接入，请联系平台部署负责人。')
    for (const text of [...operatorOnly, daemonErrorText(new ApiError('unrecognised', 503), '兜底')]) {
      expect(text).toContain('平台部署负责人')
      expect(text).not.toContain('管理员')
    }
  })
})

describe('升级结果提示', () => {
  const nodeWithUpgrade = (upgrade: Partial<AcpNodeUpgrade>): AcpNodeState => ({
    ...NODES.dev!,
    upgrade: { state: 'succeeded', version: '1.3.0', reason: null, at: 1_000, ...upgrade },
  })
  const WAIT: AcpUpgradeWait = { hostId: 'dev', since: 2_000, waitingSince: 2_100, phase: 'waiting' }

  it('成功、失败与进行中的结果分别给出明确文案', () => {
    expect(acpUpgradeNotice(nodeWithUpgrade({}))).toEqual({ tone: 'success', text: '已升级到 1.3.0' })
    expect(acpUpgradeNotice(nodeWithUpgrade({ state: 'failed', reason: 'busy' })))
      .toEqual({ tone: 'failed', text: '这台电脑正在执行其他任务，请稍后再试' })
    expect(acpUpgradeNotice(nodeWithUpgrade({ state: 'applying' }))).toEqual({ tone: 'progress', text: '升级中…' })
    expect(acpUpgradeNotice({ ...NODES.dev!, upgrade: null })).toBeNull()
    expect(acpUpgradeNotice(undefined)).toBeNull()
  })

  it('失败原因按机器码映射成中文，未知码给通用说明', () => {
    const cases: Record<string, string> = {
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
    for (const [reason, text] of Object.entries(cases)) expect(upgradeReasonText(reason)).toBe(text)
    expect(upgradeReasonText(null)).toBe(UPGRADE_UNKNOWN_REASON_TEXT)
    expect(upgradeReasonText(undefined)).toBe(UPGRADE_UNKNOWN_REASON_TEXT)
    expect(upgradeReasonText('future_code')).toBe(UPGRADE_UNKNOWN_REASON_TEXT)
  })

  it('等待期间隐藏上一轮失败，超时后提示刷新查看', () => {
    const oldFailure = nodeWithUpgrade({ state: 'failed', reason: 'busy', at: 1_000 })
    expect(acpUpgradeNotice(oldFailure, WAIT)).toEqual({ tone: 'progress', text: UPGRADE_WAITING_TEXT })
    expect(acpUpgradeNotice(oldFailure, { ...WAIT, phase: 'requesting' })).toBeNull()
    expect(acpUpgradeNotice(oldFailure, { ...WAIT, phase: 'timeout' }))
      .toEqual({ tone: 'warning', text: UPGRADE_TIMEOUT_TEXT })
  })

  it('本轮终态优先于等待与超时，旧终态不会终止新一轮等待', () => {
    const freshSuccess = nodeWithUpgrade({ at: 3_000 })
    expect(acpUpgradeNotice(freshSuccess, WAIT)).toEqual({ tone: 'success', text: '已升级到 1.3.0' })
    expect(acpUpgradeNotice(freshSuccess, { ...WAIT, phase: 'timeout' }))
      .toEqual({ tone: 'success', text: '已升级到 1.3.0' })
    expect(acpUpgradeSettled(nodeWithUpgrade({ state: 'failed', at: 1_000 }), WAIT)).toBe(false)
    expect(acpUpgradeSettled(freshSuccess, WAIT)).toBe(true)
    expect(acpUpgradeSettled(nodeWithUpgrade({ state: 'applying', at: 3_000 }), WAIT)).toBe(false)
    expect(acpUpgradeSettled(undefined, WAIT)).toBe(false)
  })
})

describe('workspace 与 WeLink 保存契约', () => {
  it('整份保存只提交 id / name / kind / os，新增默认停用', () => {
    const body = workspacePutBody(WORKSPACE, HOSTS, [...PROFILES, { ...PROFILES[0]!, id: 'new' }])
    expect(body.hosts[0]).toEqual({ id: 'dev', name: 'Windows 开发机', kind: 'daemon', os: 'windows' })
    expect(body.profiles[0]).toEqual({ id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer' })
    expect(body.offlineAgentIds).toEqual(['remote-review', 'agent', 'new'])
    expect(JSON.stringify(body)).not.toMatch(/ownerId|welinkConfigured|"ak"|"sk"|"default"/)
  })

  it('整份编辑保留自有助手的共享标记，并为新助手保持私有', () => {
    const sharedWriter = { ...PROFILES[0]!, shared: true }
    const body = workspacePutBody({ ...WORKSPACE, profiles: [sharedWriter, PROFILES[1]!] }, HOSTS, [sharedWriter, { ...sharedWriter, id: 'new' }])
    expect(body.profiles).toEqual([
      { id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer', shared: true },
      { id: 'new', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer' },
    ])
  })

  it('共享状态通过独立接口按助手 ID 和 revision 提交', async () => {
    vi.mocked(botApi).mockResolvedValue({ ok: true, revision: 'r2' })
    await putAssistantSharing(WORKSPACE, 'writer', true)
    expect(botApi).toHaveBeenCalledWith('PUT', '/acp/assistants/writer/share', { revision: 'r1', shared: true })
  })

  it('显式 enabled 写入目标状态，409 刷新后重复确认不会反转', () => {
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES, 'agent', true).offlineAgentIds).toEqual(['remote-review'])
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES, 'agent', true).offlineAgentIds).toEqual(['remote-review'])
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES, 'writer', false).offlineAgentIds).toEqual(['remote-review', 'agent', 'writer'])
  })

  it('putWorkspace 使用既有短路径与 revision', async () => {
    vi.mocked(botApi).mockResolvedValue({ ok: true })
    await putWorkspace(WORKSPACE, [], [])
    expect(botApi).toHaveBeenCalledWith('PUT', '/acp/workspace', { revision: 'r1', hosts: [], profiles: [], offlineAgentIds: ['agent'] })
  })

  it('WeLink 双项整体替换时配置和凭据在同一 PUT 原子提交，不含 profile.id', async () => {
    vi.mocked(botApi).mockResolvedValue({ ok: true })
    await putWelinkIdentity(WORKSPACE, 'writer', { ...PROFILES[0]!, shared: true }, ' new-ak ', ' new-sk ')
    expect(botApi).toHaveBeenCalledWith('PUT', '/acp/assistants/writer/welink-identity', {
      revision: 'r1',
      profile: { name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer', shared: true },
      ak: 'new-ak', sk: 'new-sk',
    })
  })

  it('凭据不可读时专用 PUT 被拦截，但留空凭据的普通 workspace 保存仍可执行', async () => {
    const unavailable: AcpWorkspaceView = {
      ...WORKSPACE,
      secretsStatus: 'unavailable',
      profiles: PROFILES.map(profile => ({ ...profile, welinkConfigured: null })),
    }
    await expect(putWelinkIdentity(unavailable, 'writer', PROFILES[0]!, 'ak', 'sk')).rejects.toThrow('状态不可读')
    expect(botApi).not.toHaveBeenCalled()
    expect(welinkCredentialsValue('', '')).toBeNull()
    vi.mocked(botApi).mockResolvedValue({ ok: true, revision: 'r2', secretsStatus: 'unavailable' })
    await putWorkspace(unavailable, HOSTS, unavailable.profiles)
    expect(botApi).toHaveBeenCalledWith('PUT', '/acp/workspace', expect.objectContaining({ revision: 'r1' }))
  })

  it('两项留空表示不写入，单填在发请求前拦截', async () => {
    expect(welinkCredentialsValue(' ', '')).toBeNull()
    expect(welinkCredentialsError('', '')).toBeNull()
    expect(welinkCredentialsError('ak', '')).toContain('同时填写')
    expect(welinkCredentialsError('', 'sk')).toContain('同时填写')
    await expect(putWelinkIdentity(WORKSPACE, 'writer', PROFILES[0]!, 'ak', '')).rejects.toThrow('同时填写')
    expect(botApi).not.toHaveBeenCalled()
  })
})

describe('配对与电脑连接契约', () => {
  const PAIRING = {
    ok: true as const, pairingCode: 'ABCDEF-234567', expiresAt: 1_700_000_900_000, hostId: 'dev',
    installCommand: 'powershell -c "iwr https://platform/daemon/install.ps1 | iex"',
    serverUrl: 'wss://platform.example:8443', pin: '123456', releaseVersion: '1.3.0',
  }

  it('新建电脑传名称，重新配对传 hostId，安装命令原样返回', async () => {
    vi.mocked(botApi).mockResolvedValueOnce(PAIRING)
    await expect(createAcpPairing({ name: ' 我的工作电脑 ' })).resolves.toEqual(PAIRING)
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/pairing', { name: ' 我的工作电脑 ' })
    vi.mocked(botApi).mockResolvedValueOnce(PAIRING)
    await createAcpPairing({ hostId: 'dev' })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/pairing', { hostId: 'dev' })
  })

  it('安装命令缺失时拒绝使用不完整的响应', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ...PAIRING, installCommand: '' })
    await expect(createAcpPairing({ name: '电脑' })).rejects.toThrow('安装命令')
    vi.mocked(botApi).mockResolvedValueOnce({ ...PAIRING, hostId: '' })
    await expect(createAcpPairing({ name: '电脑' })).rejects.toThrow('安装命令')
  })

  it('轮询配对状态使用配对码路径并严格校验状态', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, state: 'paired', hostId: 'dev', expiresAt: 1 })
    await expect(getAcpPairing('ABCDEF-234567')).resolves.toEqual({ ok: true, state: 'paired', hostId: 'dev', expiresAt: 1 })
    expect(botApi).toHaveBeenLastCalledWith('GET', '/acp/pairing/ABCDEF-234567')
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, state: 'unknown-ish', hostId: null, expiresAt: 1 })
    await expect(getAcpPairing('x')).rejects.toThrow('配对状态')
  })

  it('撤销连接与设为默认都携带 revision，并返回新的运行态', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, revision: 'r2', nodes: { dev: { ...NODES.dev!, state: 'revoked' } } })
    await expect(revokeAcpHost('dev', 'r1')).resolves.toMatchObject({ revision: 'r2' })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/revoke', { revision: 'r1' })

    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, revision: 'r2', hosts: HOSTS })
    await setAcpDefaultHost('dev', 'r1', true)
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/default', { revision: 'r1', value: true })

    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, revision: 'r2', hosts: [] })
    await setAcpDefaultHost('dev', 'r1', false)
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/default', { revision: 'r1', value: false })
  })

  it('撤销响应不完整时抛出可重试错误', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, revision: 'r2' })
    await expect(revokeAcpHost('dev', 'r1')).rejects.toThrow('撤销响应')
  })

  it('升级 Daemon 只带 revision，失败时由调用方按 409 机器码提示', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true })
    await expect(upgradeAcpHost('dev', 'r1')).resolves.toEqual({ ok: true })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/upgrade', { revision: 'r1' })
    vi.mocked(botApi).mockResolvedValueOnce({ ok: false })
    await expect(upgradeAcpHost('dev', 'r1')).rejects.toThrow('升级响应')
  })
})

describe('目录列表契约', () => {
  it('盘符请求 path 为 null，目录请求带 offset，响应收敛成可直接使用的分页', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({
      path: null, home: 'C:\\Users\\demo', entries: [{ name: 'C:', path: 'C:\\' }], total: 1, nextOffset: null,
    })
    await expect(listHostDirectories('dev', null)).resolves.toEqual({
      path: null, home: 'C:\\Users\\demo', entries: [{ name: 'C:', path: 'C:\\' }], total: 1, nextOffset: null,
    })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/directories', { hostId: 'dev', path: null, offset: 0 })

    vi.mocked(botApi).mockResolvedValueOnce({
      path: 'C:\\work', home: null, entries: [{ name: 'project-a', path: 'C:\\work\\project-a' }], total: 3, nextOffset: 400,
    })
    await expect(listHostDirectories('dev', 'C:\\work', 200)).resolves.toMatchObject({ nextOffset: 400 })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/directories', { hostId: 'dev', path: 'C:\\work', offset: 200 })
  })

  it('响应不完整时拒绝使用，缺失的可选字段按 null 处理', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ path: 'C:\\work', entries: [{ name: 'a', path: 'C:\\work\\a' }], total: 1 })
    const page = await listHostDirectories('dev', 'C:\\work')
    expect(page).toEqual({ path: 'C:\\work', home: null, entries: [{ name: 'a', path: 'C:\\work\\a' }], total: 1, nextOffset: null })

    for (const broken of [
      {},
      { path: null, entries: 'nope', total: 0 },
      { path: null, entries: [], total: Number.NaN },
      { path: null, entries: [{ name: 'a' }], total: 1 },
      { path: 42, entries: [], total: 0 },
    ]) {
      vi.mocked(botApi).mockResolvedValueOnce(broken)
      await expect(listHostDirectories('dev', null)).rejects.toThrow('目录列表')
    }
  })

  it('后端错误原样透传，由目录浏览的调度器决定是否退避重试', async () => {
    const error = new ApiError('这台电脑未连接', 409, 'daemon_host_offline')
    vi.mocked(botApi).mockRejectedValueOnce(error)
    await expect(listHostDirectories('dev', null)).rejects.toBe(error)
    const busy = new ApiError('太频繁', 429)
    vi.mocked(botApi).mockRejectedValueOnce(busy)
    await expect(listHostDirectories('dev', 'C:\\work')).rejects.toBe(busy)
  })
})

describe('测试连接', () => {
  it('携带 revision 与 agentId，收敛成功模型和失败原因', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, models: ['glm-4.7'] })
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: true, models: ['glm-4.7'] })
    expect(botApi).toHaveBeenCalledWith('POST', '/acp/test', { revision: 'r1', agentId: 'writer' })
    vi.mocked(botApi).mockRejectedValueOnce(new ApiError('远程主机未连接，请确认目标电脑上的 Daemon 正在运行', 409))
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: false, error: '远程主机未连接，请确认目标电脑上的 Daemon 正在运行' })
  })
})

it('配置只列出可保存的模型，并保留报告顺序', () => {
  expect(selectableModels(['demo/fast', '', 'bad id', '__default__', 'demo/fast', 'a'.repeat(201), 'basic:v2']))
    .toEqual(['demo/fast', 'basic:v2'])
  expect(selectableModels([])).toEqual([])
})

it('电脑检索结合通信状态，最近通信按实际时间显示', () => {
  const host = WORKSPACE.hosts[0]!
  const node = { state: 'online' as const, daemonVersion: '2.1', os: 'Linux', computerName: 'DEV-PC', lastSeenAt: 1000, update: null }
  expect(matchesComputer(host, node, ' dev-pc ', 'online')).toBe(true)
  expect(matchesComputer(host, node, '2.1', 'offline')).toBe(false)
  expect(matchesComputer(host, undefined, '', 'online')).toBe(false)
  expect(recentContact(null, 6000)).toBe('从未上线')
  expect(recentContact(1000, 6000)).toBe('5 秒前')
  expect(recentContact(1000, 61000)).toBe('1 分钟前')
})

describe('OpenBot 同步清单', () => {
  const bot = { id: 'ob-demo', name: '技术支持', hostId: 'dev', enabled: true, hidden: false, missing: false }
  it('与 ACP 合并搜索，保留来源和归属，失效时不能进入已启用列表', () => {
    const assistants = [bot, { ...bot, id: 'old', missing: true }, { ...bot, id: 'other', hostId: 'unavailable' }]
    expect(assistantRows(WORKSPACE, 'OpenBot', 'online', assistants)).toMatchObject([{ id: bot.id, shared: false, bot }])
    expect(assistantRows(WORKSPACE, '技术支持', 'offline', assistants)).toMatchObject([{ id: 'old', offline: true }])
    expect(assistantRows(WORKSPACE, 'OpenBot', 'all')).toHaveLength(0)
  })
  it('隐藏的 Bot 仅在查看已隐藏时出现，不能通过启用筛选', () => {
    const hidden = [{ ...bot, hidden: true }]
    expect(assistantRows(WORKSPACE, 'OpenBot', 'all', hidden)).toHaveLength(0)
    expect(assistantRows(WORKSPACE, 'OpenBot', 'online', hidden, true)).toHaveLength(0)
    expect(assistantRows(WORKSPACE, 'OpenBot', 'all', hidden, true)).toMatchObject([{ id: bot.id, offline: true }])
  })
})
