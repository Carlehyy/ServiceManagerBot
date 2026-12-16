import { beforeEach, describe, expect, it, vi } from 'vitest'
import { botApi } from '@/lib/botApi'
import {
  ACP_AGENT_PRESETS,
  ACP_ID_PATTERN,
  assistantRows,
  checkHostSsh,
  createHostSshKey,
  fixedAgentEnvironments,
  hostCwdError,
  hostEnvironments,
  hostFormError,
  hostFormFrom,
  hostOsLabel,
  hostTargetText,
  hostUsageText,
  hostsForAssistant,
  newAssistantForm,
  presetsForHost,
  profileFormError,
  profileFormFrom,
  profilesUsingHost,
  putWelinkIdentity,
  putWorkspace,
  sanitizeHost,
  sanitizeProfile,
  slugifyAcpId,
  suggestAcpId,
  testAcpAgent,
  testModelsText,
  testOutcomeText,
  trustHostSsh,
  welinkCredentialsError,
  welinkCredentialsValue,
  workspacePutBody,
  type AcpHost,
  type AcpProfile,
  type AcpWorkspaceView,
} from './acpWorkspace'

vi.mock('@/lib/botApi', () => ({ botApi: vi.fn() }))

const HOSTS: AcpHost[] = [
  { id: 'dev', name: 'Windows 开发机', kind: 'ssh', os: 'windows', target: 'demo@dev', port: 2222, ownerId: 7 },
  { id: 'lab', name: 'Linux 实验室', kind: 'ssh', os: 'linux', target: 'demo@lab.example', ownerId: 8 },
]
const PROFILES: AcpProfile[] = [
  { id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer', ownerId: 7, welinkConfigured: true },
  { id: 'remote-review', name: '远程复核', preset: 'codeagent', hostId: 'lab', cwd: '/home/user/review', model: 'glm-4.7', ownerId: 8, welinkConfigured: false },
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
    { id: 'claude', name: 'Claude Code', remote: true, installed: true },
  ],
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

describe('主机与助手表单', () => {
  it('只回填 SSH 主机，Windows 为新建默认值，owner 与 WeLink 状态不进入表单', () => {
    expect(hostFormFrom(null)).toEqual({ id: '', name: '', os: 'windows', target: '', port: '' })
    expect(hostFormFrom(HOSTS[0])).toEqual({ id: 'dev', name: 'Windows 开发机', os: 'windows', target: 'demo@dev', port: '2222' })
    expect(profileFormFrom(PROFILES[0])).toEqual({ id: 'writer', name: '写作助手', hostId: 'dev', preset: 'zcode', cwd: 'C:\\acp\\writer', model: '' })
    expect(profileFormFrom(null)).toEqual({ id: '', name: '', hostId: '', preset: '', cwd: '', model: '' })
  })

  it('sanitize 固定 kind=ssh，收敛可选端口与模型，不写入服务端只读字段', () => {
    expect(sanitizeHost({ id: ' build ', name: ' 构建机 ', os: 'windows', target: ' build@ci ', port: '' }))
      .toEqual({ id: 'build', name: '构建机', kind: 'ssh', os: 'windows', target: 'build@ci' })
    expect(sanitizeHost({ id: 'ci', name: 'CI', os: 'linux', target: 'ci', port: '22' }))
      .toEqual({ id: 'ci', name: 'CI', kind: 'ssh', os: 'linux', target: 'ci', port: 22 })
    expect(sanitizeProfile({ id: ' x ', name: ' X ', hostId: ' dev ', preset: 'zcode', cwd: ' C:\\w ', model: '  ' }))
      .toEqual({ id: 'x', name: 'X', hostId: 'dev', preset: 'zcode', cwd: 'C:\\w' })
  })

  it('主机校验覆盖名称、目标、系统和端口，不再接受 WSL 字段', () => {
    const base = { id: 'ci', name: '构建机', os: 'windows' as const, target: 'builder@ci', port: '' }
    expect(hostFormError(base, HOSTS)).toBeNull()
    expect(hostFormError({ ...base, os: 'linux', target: 'user@host.example', port: '2222' }, HOSTS)).toBeNull()
    expect(hostFormError({ ...base, id: 'dev' }, HOSTS)).toContain('已存在')
    expect(hostFormError({ ...base, id: 'dev' }, HOSTS, 'dev')).toBeNull()
    expect(hostFormError({ ...base, name: '' }, [])).toContain('主机名称')
    expect(hostFormError({ ...base, target: '' }, [])).toContain('用户名@主机地址')
    expect(hostFormError({ ...base, target: 'user @host' }, [])).toContain('空白')
    expect(hostFormError({ ...base, target: 'local-ssh-alias' }, [])).toContain('不要填写本机 SSH 别名')
    expect(hostFormError({ ...base, port: '0' }, [])).toContain('端口')
    expect(hostFormError({ ...base, port: '65536' }, [])).toContain('端口')
    expect(hostFormError({ ...base, os: 'wsl' as 'windows' }, [])).toContain('Windows 或 Linux')
  })

  it('助手必须绑定一个已有主机和固定 Agent，可改绑但不能回本机', () => {
    const base = { id: 'builder', name: '构建助手', hostId: 'dev', preset: 'zcode', cwd: 'C:\\acp\\build', model: '' }
    expect(profileFormError(base, WORKSPACE)).toBeNull()
    expect(profileFormError({ ...base, hostId: '' }, WORKSPACE)).toContain('必须绑定')
    expect(profileFormError({ ...base, hostId: 'ghost' }, WORKSPACE)).toContain('不存在')
    expect(profileFormError({ ...base, preset: '' }, WORKSPACE)).toContain('请选择 Agent')
    expect(profileFormError({ ...base, preset: 'claude' }, WORKSPACE)).toContain('仅支持')
    expect(profileFormError({ ...base, cwd: '' }, WORKSPACE)).toContain('工作目录')
    expect(profileFormError({ ...base, model: 'x'.repeat(201) }, WORKSPACE)).toContain('模型 ID')
    expect(profileFormError({ ...base, hostId: 'lab', preset: 'deepseek', cwd: '/home/u/build' }, WORKSPACE)).toBeNull()
    expect(profileFormError({ ...base, hostId: 'dev' }, WORKSPACE, 'writer')).toBeNull()
    expect(profileFormError({ ...base, hostId: 'lab', preset: 'deepseek', cwd: '/home/u/build' }, WORKSPACE, 'writer')).toContain('不能变更助手归属')
  })

  it('既有助手只列出同 owner 主机；新建不在前端猜测或提交 owner', () => {
    expect(hostsForAssistant(HOSTS, PROFILES[0]).map(host => host.id)).toEqual(['dev'])
    expect(hostsForAssistant(HOSTS, PROFILES[1]).map(host => host.id)).toEqual(['lab'])
    expect(hostsForAssistant(HOSTS).map(host => host.id)).toEqual(['dev', 'lab'])
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES).hosts.every(host => !('ownerId' in host))).toBe(true)
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES).profiles.every(profile => !('ownerId' in profile))).toBe(true)
  })
})

describe('固定 Agent 与主机环境', () => {
  it('只提供 ZCode、CodeAgent3.x、DeepSeek，其他预设和空主机均不可选', () => {
    expect(ACP_AGENT_PRESETS.map(item => item.id)).toEqual(['zcode', 'codeagent', 'deepseek'])
    expect(presetsForHost(WORKSPACE.presets, '').map(item => item.id)).toEqual([])
    expect(presetsForHost(WORKSPACE.presets, 'dev').map(item => [item.id, item.name])).toEqual([
      ['zcode', 'ZCode'], ['codeagent', 'CodeAgent3.x'], ['deepseek', 'DeepSeek'],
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
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', 'zcode', 'C:\\Users\\demo', inspection))
      .toMatchObject({ id: 'agent-2', hostId: 'dev', cwd: 'C:\\Users\\demo' })
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', 'zcode', '/home/demo', inspection)).toBeNull()
    expect(newAssistantForm(WORKSPACE, '助手', 'lab', 'zcode', '/home/demo', inspection)).not.toBeNull()
    expect(newAssistantForm(WORKSPACE, '助手', 'lab', 'claude', '/home/demo', { ok: true, environments: [claude] })).toBeNull()
    expect(inspection).not.toHaveProperty('defaultCwd')
  })

  it('Windows/Linux 工作目录必须是各自系统的绝对路径', () => {
    expect(hostCwdError(HOSTS[0], 'C:\\work')).toBeNull()
    expect(hostCwdError(HOSTS[0], 'C:/work')).toBeNull()
    expect(hostCwdError(HOSTS[0], '\\\\server\\share')).toBeNull()
    expect(hostCwdError(HOSTS[0], 'relative/work')).toContain('Windows')
    expect(hostCwdError(HOSTS[1], '/home/demo')).toBeNull()
    expect(hostCwdError(HOSTS[1], 'home/demo')).toContain('Linux')
    expect(hostCwdError(HOSTS[1], '')).toContain('请填写')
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
  it('主机引用、目标、系统与测试文案正确', () => {
    expect(profilesUsingHost(PROFILES, 'dev').map(item => item.id)).toEqual(['writer'])
    expect(profilesUsingHost(PROFILES, 'lab').map(item => item.id)).toEqual(['remote-review'])
    expect(hostUsageText(0)).toBe('未被使用')
    expect(hostUsageText(2)).toBe('已被 2 个助手使用')
    expect(hostTargetText(HOSTS[0])).toBe('demo@dev:2222')
    expect(hostOsLabel('windows')).toBe('Windows SSH')
    expect(hostOsLabel('linux')).toBe('Linux SSH')
    expect(testOutcomeText(['glm-4.7', 'glm-4.6'])).toBe('连接成功 · 可用模型 2 个')
    expect(testOutcomeText([])).toContain('默认模型')
    expect(testModelsText(['a', 'b'])).toBe('a、b')
  })

  it('按公开名称、ID、主机、Agent、模型和启停状态筛选，不暴露凭据', () => {
    for (const query of ['复核', 'REMOTE-', 'Linux', 'CodeAgent3', 'glm-4']) {
      expect(assistantRows(WORKSPACE, query, 'offline').map(row => row.id)).toEqual(['remote-review'])
    }
    expect(assistantRows(WORKSPACE, '', 'online').map(row => row.id)).toEqual(['writer'])
    expect(assistantRows(WORKSPACE, '待绑定', 'all')[0]).toMatchObject({ preset: '未绑定 Agent', location: '未绑定主机' })
  })
})

describe('workspace 与 WeLink 保存契约', () => {
  it('整份保存显式剥离 ownerId 和 welinkConfigured，新增默认停用', () => {
    const body = workspacePutBody(WORKSPACE, HOSTS, [...PROFILES, { ...PROFILES[0], id: 'new' }])
    expect(body.hosts[0]).toEqual({ id: 'dev', name: 'Windows 开发机', kind: 'ssh', os: 'windows', target: 'demo@dev', port: 2222 })
    expect(body.profiles[0]).toEqual({ id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer' })
    expect(body.offlineAgentIds).toEqual(['remote-review', 'agent', 'new'])
    expect(JSON.stringify(body)).not.toMatch(/ownerId|welinkConfigured|"ak"|"sk"/)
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
    await putWelinkIdentity(WORKSPACE, 'writer', PROFILES[0], ' new-ak ', ' new-sk ')
    expect(botApi).toHaveBeenCalledWith('PUT', '/acp/assistants/writer/welink-identity', {
      revision: 'r1',
      profile: { name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\acp\\writer' },
      ak: 'new-ak', sk: 'new-sk',
    })
  })

  it('凭据不可读时专用 PUT 被拦截，但留空凭据的普通 workspace 保存仍可执行', async () => {
    const unavailable: AcpWorkspaceView = {
      ...WORKSPACE,
      secretsStatus: 'unavailable',
      profiles: PROFILES.map(profile => ({ ...profile, welinkConfigured: null })),
    }
    await expect(putWelinkIdentity(unavailable, 'writer', PROFILES[0], 'ak', 'sk')).rejects.toThrow('状态不可读')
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
    await expect(putWelinkIdentity(WORKSPACE, 'writer', PROFILES[0], 'ak', '')).rejects.toThrow('同时填写')
    expect(botApi).not.toHaveBeenCalled()
  })
})

describe('SSH 公钥与首次指纹信任契约', () => {
  it('生成公钥、检查、信任使用主机专用接口并携带字符串 revision', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, publicKey: 'ssh-ed25519 public-test', revision: 'r2' })
    await expect(createHostSshKey('dev', 'r2')).resolves.toEqual({ ok: true, publicKey: 'ssh-ed25519 public-test', revision: 'r2' })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/ssh/key', { revision: 'r2' })

    vi.mocked(botApi).mockResolvedValueOnce({ ok: false, requiresTrust: true, fingerprint: 'ssh-ed25519 SHA256:test', revision: 'r2' })
    await expect(checkHostSsh('dev', 'r2')).resolves.toEqual({ ok: false, requiresTrust: true, fingerprint: 'ssh-ed25519 SHA256:test', revision: 'r2' })
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/ssh/check', { revision: 'r2' })

    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, revision: 'r2' })
    await trustHostSsh('dev', 'r2', 'ssh-ed25519 SHA256:test')
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/hosts/dev/ssh/trust', { revision: 'r2', fingerprint: 'ssh-ed25519 SHA256:test' })
  })

  it('检查成功与异常响应都严格校验', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, revision: 'r2' })
    await expect(checkHostSsh('dev', 'r2')).resolves.toEqual({ ok: true, revision: 'r2' })
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true })
    await expect(checkHostSsh('dev', 'r2')).rejects.toThrow('响应不完整')
    vi.mocked(botApi).mockResolvedValueOnce({ publicKey: '', revision: 'r2' })
    await expect(createHostSshKey('dev', 'r2')).rejects.toThrow('公钥')
  })
})

describe('测试连接', () => {
  it('携带 revision 与 agentId，收敛成功模型和失败原因', async () => {
    vi.mocked(botApi).mockResolvedValueOnce({ ok: true, models: ['glm-4.7'] })
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: true, models: ['glm-4.7'] })
    expect(botApi).toHaveBeenCalledWith('POST', '/acp/test', { revision: 'r1', agentId: 'writer' })
    vi.mocked(botApi).mockRejectedValueOnce(new Error('助手进程启动失败（acp_spawn_failed）'))
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: false, error: '助手进程启动失败（acp_spawn_failed）' })
  })
})
