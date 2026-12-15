import { describe, expect, it, vi } from 'vitest'
import { botApi } from '@/lib/botApi'
import {
  ACP_ID_PATTERN,
  hostFormError,
  hostFormFrom,
  hostKindLabel,
  hostTargetText,
  hostUsageText,
  presetsForHost,
  assistantRows,
  hostEnvironments,
  newAssistantForm,
  profileFormError,
  profileFormFrom,
  profilesUsingHost,
  putWorkspace,
  sanitizeHost,
  sanitizeProfile,
  slugifyAcpId,
  suggestAcpId,
  testAcpAgent,
  testModelsText,
  testOutcomeText,
  workspacePutBody,
  type AcpHost,
  type AcpProfile,
  type AcpWorkspaceView,
} from './acpWorkspace'

vi.mock('@/lib/botApi', () => ({ botApi: vi.fn() }))

/**
 * 助手工作区展示模型与提交封装的单测（node 环境，不触网）：
 * ID 生成与校验、表单校验（位置 / 预设 / 目录 / 端口）、引用防护与文案、
 * PUT /acp/workspace 与 POST /acp/test 的请求体口径、测试结果展示文案。
 */

const HOSTS: AcpHost[] = [
  { id: 'dev', name: '开发机', kind: 'ssh', target: 'dev', port: 2222 },
  { id: 'lab-wsl', name: '实验室 WSL', kind: 'wsl', target: 'Ubuntu-22.04' },
]
const PROFILES: AcpProfile[] = [
  { id: 'writer', name: '写作助手', preset: 'claude-code', cwd: 'C:\\acp\\writer' },
  { id: 'remote-review', name: '远程复核', preset: 'claude-code-remote', hostId: 'dev', cwd: '/home/user/review', model: 'glm-4.7' },
]
const WORKSPACE: AcpWorkspaceView = {
  revision: 'r1',
  status: 'ready',
  agents: [...PROFILES.map(({ id, name }) => ({ id, name })), { id: 'agent', name: '原有助手' }],
  agentRegistryStatus: 'ready',
  offlineAgentIds: ['remote-review', 'agent'],
  hosts: HOSTS,
  profiles: PROFILES,
  presets: [
    { id: 'claude-code', name: 'Claude Code', remote: false, installed: true },
    { id: 'gemini-cli', name: 'Gemini CLI', remote: false, installed: false },
    { id: 'claude-code-remote', name: 'Claude Code 远程', remote: true, installed: false },
  ],
  defaultCwd: 'C:\\acp\\work',
}

describe('ID 生成与校验', () => {
  it('slug：非法字符折叠为连字符，开头非字母去掉，中文等拿不到字母时回落 agent', () => {
    expect(slugifyAcpId('Code Review')).toBe('code-review')
    expect(slugifyAcpId('  GPT4 分析 ')).toBe('gpt4')
    expect(slugifyAcpId('复核助手')).toBe('agent')
    expect(slugifyAcpId('---')).toBe('agent')
  })

  it('slug 超长截断到 48 位且不以下划线 / 连字符结尾，始终匹配后端 ID 规则', () => {
    const long = slugifyAcpId('a'.repeat(80))
    expect(long).toHaveLength(48)
    expect(long).toMatch(ACP_ID_PATTERN)
    expect(slugifyAcpId('a' + '-'.repeat(60))).toMatch(ACP_ID_PATTERN)
  })

  it('suggest：冲突时加 -2 起的确定性后缀，主机与助手共用', () => {
    expect(suggestAcpId('Code Review', ['code-review-x'])).toBe('code-review')
    expect(suggestAcpId('Code Review', ['code-review'])).toBe('code-review-2')
    expect(suggestAcpId('writer', ['writer', 'writer-2'])).toBe('writer-3')
    expect(suggestAcpId('复核', [])).toBe('agent')
  })
})

describe('表单初值与收敛', () => {
  it('hostFormFrom / profileFormFrom：登记项回填表单，端口与可选字段转空串', () => {
    expect(hostFormFrom(HOSTS[0])).toEqual({ id: 'dev', name: '开发机', kind: 'ssh', target: 'dev', port: '2222' })
    expect(hostFormFrom(HOSTS[1])).toEqual({ id: 'lab-wsl', name: '实验室 WSL', kind: 'wsl', target: 'Ubuntu-22.04', port: '' })
    expect(profileFormFrom(PROFILES[1])).toEqual({ id: 'remote-review', name: '远程复核', hostId: 'dev', preset: 'claude-code-remote', cwd: '/home/user/review', model: 'glm-4.7' })
    expect(profileFormFrom(null, 'C:\\acp\\work')).toEqual({ id: '', name: '', hostId: '', preset: '', cwd: 'C:\\acp\\work', model: '' })
  })

  it('sanitize：去空白、去掉空的可选字段（hostId / model / 端口），不引入多余键', () => {
    expect(sanitizeHost({ id: ' build ', name: ' 构建机 ', kind: 'ssh', target: ' build@ci ', port: '' })).toEqual({ id: 'build', name: '构建机', kind: 'ssh', target: 'build@ci' })
    expect(sanitizeHost({ id: 'ci', name: 'CI', kind: 'wsl', target: 'Debian', port: '22' })).toEqual({ id: 'ci', name: 'CI', kind: 'wsl', target: 'Debian' })
    expect(sanitizeProfile({ id: ' x ', name: ' X ', hostId: '', preset: 'claude-code', cwd: ' C:\\w ', model: '  ' })).toEqual({ id: 'x', name: 'X', preset: 'claude-code', cwd: 'C:\\w' })
    expect(sanitizeProfile({ id: 'x', name: 'X', hostId: ' dev ', preset: 'p', cwd: '/w', model: ' m ' })).toEqual({ id: 'x', name: 'X', preset: 'p', cwd: '/w', hostId: 'dev', model: 'm' })
  })
})

describe('主机表单校验', () => {
  const base = { id: 'ci', name: '构建机', kind: 'ssh' as const, target: 'ci', port: '' }

  it('合法的 SSH 别名 / user@host / 可选端口 / WSL 发行版都通过', () => {
    expect(hostFormError(base, HOSTS)).toBeNull()
    expect(hostFormError({ ...base, target: 'user@host.example', port: '2222' }, HOSTS)).toBeNull()
    expect(hostFormError({ ...base, kind: 'wsl', target: 'Ubuntu-22.04' }, HOSTS)).toBeNull()
  })

  it('ID 规则与唯一性；编辑时豁免自身', () => {
    expect(hostFormError({ ...base, id: 'Dev' }, [])).toContain('小写字母开头')
    expect(hostFormError({ ...base, id: 'dev' }, HOSTS)).toContain('已存在')
    expect(hostFormError({ ...base, id: 'dev' }, HOSTS, 'dev')).toBeNull()
  })

  it('名称必填；SSH 目标必填且不含空白；端口需为 1-65535，WSL 不带端口', () => {
    expect(hostFormError({ ...base, name: ' ' }, [])).toContain('主机名称')
    expect(hostFormError({ ...base, target: '' }, [])).toContain('SSH 连接目标')
    expect(hostFormError({ ...base, target: 'user @host' }, [])).toContain('空白')
    expect(hostFormError({ ...base, port: '0' }, [])).toContain('端口')
    expect(hostFormError({ ...base, port: '65536' }, [])).toContain('端口')
    expect(hostFormError({ ...base, kind: 'wsl', target: 'Ubuntu', port: '22' }, [])).toContain('WSL 主机不需要端口')
    expect(hostFormError({ ...base, kind: 'wsl', target: '' }, [])).toContain('WSL 发行版名称')
  })
})

describe('助手表单校验与预设过滤', () => {
  it('本机显示所有预设并标注检测状态，远程主机仅显示 remote=true', () => {
    expect(presetsForHost(WORKSPACE.presets, undefined)).toEqual(WORKSPACE.presets)
    expect(presetsForHost(WORKSPACE.presets, 'dev').map(p => p.id)).toEqual(['claude-code-remote'])
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', 'claude-code-remote')).toBeNull()
    const entry = { id: 'claude-code-remote', name: 'Claude Code', installed: true, command: 'claude', installPackages: [], instructions: '' }
    const inspection = { environments: [entry], defaultCwd: '/home/demo' }
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', entry.id, inspection)).toMatchObject({ id: 'agent-2', hostId: 'dev', cwd: '/home/demo' })
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', entry.id, { environments: [entry] })).toBeNull()
    expect(newAssistantForm(WORKSPACE, '助手', 'dev', entry.id, { ...inspection, environments: [{ ...entry, installed: false }] })).toBeNull()
    expect(newAssistantForm(WORKSPACE, '本机', '', entry.id, inspection)?.cwd).toBe(WORKSPACE.defaultCwd)
  })

  it('完整助手登记通过；名称 / ID / 目录 / 模型按规则拦截', () => {
    const ok = { id: 'builder', name: '构建助手', hostId: '', preset: 'claude-code', cwd: 'C:\\acp\\build', model: '' }
    expect(profileFormError(ok, WORKSPACE)).toBeNull()
    expect(profileFormError({ ...ok, name: '' }, WORKSPACE)).toContain('助手名称')
    expect(profileFormError({ ...ok, id: 'writer' }, WORKSPACE)).toContain('已被使用')
    expect(profileFormError({ ...ok, id: 'writer' }, WORKSPACE, 'writer')).toBeNull()
    expect(profileFormError({ ...ok, cwd: ' ' }, WORKSPACE)).toContain('工作目录')
    expect(profileFormError({ ...ok, model: 'x'.repeat(201) }, WORKSPACE)).toContain('模型 ID')
  })

  it('运行位置约束：主机必须存在，预设必须匹配位置；空预设被拦截', () => {
    const remote = { id: 'builder', name: '构建', hostId: 'dev', preset: 'claude-code-remote', cwd: '/home/u/build', model: '' }
    expect(profileFormError(remote, WORKSPACE)).toBeNull()
    expect(profileFormError({ ...remote, hostId: 'ghost' }, WORKSPACE)).toContain('远程主机不存在')
    expect(profileFormError({ ...remote, preset: '' }, WORKSPACE)).toContain('选择助手预设')
    expect(profileFormError({ ...remote, preset: 'claude-code' }, WORKSPACE)).toContain('运行位置不匹配')
    expect(profileFormError({ ...remote, hostId: '', cwd: 'C:\\work' }, WORKSPACE)).toBeNull()
    // 预设已从工作区消失时明确提示重选。
    expect(profileFormError({ ...ok_of('gone') }, { ...WORKSPACE, presets: WORKSPACE.presets.filter(p => p.id !== 'claude-code') })).toContain('预设已不可用')
  })

  function ok_of(preset: string) {
    return { id: 'builder', name: '构建', hostId: '', preset, cwd: 'C:\\acp\\build', model: '' }
  }
})

describe('引用防护与展示文案', () => {
  it('按 hostId 找出使用中的助手；主机目标与类型文案', () => {
    expect(profilesUsingHost(PROFILES, 'dev').map(p => p.id)).toEqual(['remote-review'])
    expect(profilesUsingHost(PROFILES, 'lab-wsl')).toEqual([])
    expect(hostUsageText(0)).toBe('未被使用')
    expect(hostUsageText(2)).toBe('已被 2 个助手使用')
    expect(hostTargetText(HOSTS[0]!)).toBe('dev:2222')
    expect(hostTargetText(HOSTS[1]!)).toBe('Ubuntu-22.04')
    expect(hostKindLabel('ssh')).toBe('SSH')
    expect(hostKindLabel('wsl')).toBe('WSL')
  })

  it('测试结果文案：有模型报数量，无模型说明用默认', () => {
    expect(testOutcomeText(['glm-4.7', 'glm-4.6'])).toBe('连接成功 · 可用模型 2 个')
    expect(testOutcomeText([])).toBe('连接成功 · 未报告模型列表，使用默认模型')
    expect(testModelsText(['glm-4.7', 'glm-4.6'])).toBe('glm-4.7、glm-4.6')
  })
})

describe('提交口径：PUT /acp/workspace 与 POST /acp/test', () => {
  it('请求体整份替换 hosts 与 profiles 并携带 revision，浅拷贝不共享原对象', () => {
    const body = workspacePutBody(WORKSPACE, [HOSTS[1]!], [PROFILES[0]!])
    expect(body).toEqual({ revision: 'r1', hosts: [HOSTS[1]], profiles: [PROFILES[0]], offlineAgentIds: ['agent'] })
    expect(body.hosts[0]).not.toBe(HOSTS[1])
  })

  it('putWorkspace 调用 PUT /acp/workspace', async () => {
    vi.mocked(botApi).mockResolvedValue({ ok: true })
    await putWorkspace(WORKSPACE, [], [])
    expect(botApi).toHaveBeenCalledWith('PUT', '/acp/workspace', { revision: 'r1', hosts: [], profiles: [], offlineAgentIds: ['agent'] })
  })

  it('新增默认下线，切换一个助手不影响其他助手与机主登记', () => {
    const next = [...PROFILES, { ...PROFILES[0]!, id: 'new' }]
    expect(workspacePutBody(WORKSPACE, HOSTS, next).offlineAgentIds).toEqual(['remote-review', 'agent', 'new'])
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES, 'agent').offlineAgentIds).toEqual(['remote-review'])
    expect(workspacePutBody(WORKSPACE, HOSTS, PROFILES, 'writer').offlineAgentIds).toEqual(['remote-review', 'agent', 'writer'])
    expect(WORKSPACE.offlineAgentIds).toEqual(['remote-review', 'agent'])
  })

  it('按名称、公开 ID、主机、预设、模型、状态筛选', () => {
    for (const query of ['复核', 'REMOTE-', '开发机', 'SSH', 'glm-4', 'CLAUDE']) {
      expect(assistantRows(WORKSPACE, query, 'offline').map(row => row.id)).toEqual(['remote-review'])
    }
    expect(assistantRows(WORKSPACE, '', 'online').map(row => row.id)).toEqual(['writer'])
    expect(assistantRows(WORKSPACE, '原有', 'all')[0]?.preset).toBe('机主登记')
  })

  it('按主机请求检测和安装，仅传版本、主机和预设 ID', async () => {
    vi.mocked(botApi).mockResolvedValue({ environments: [] })
    await hostEnvironments('r1', '')
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/environments', { revision: 'r1' })
    await hostEnvironments('r1', 'dev', 'opencode')
    expect(botApi).toHaveBeenLastCalledWith('POST', '/acp/environments/install', { revision: 'r1', hostId: 'dev', preset: 'opencode' })
    vi.mocked(botApi).mockResolvedValue({})
    await expect(hostEnvironments('r1', 'dev')).rejects.toThrow('重新检测')
  })

  it('testAcpAgent 携带 revision 与 agentId，收敛模型列表', async () => {
    vi.mocked(botApi).mockResolvedValue({ ok: true, models: ['glm-4.7'] })
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: true, models: ['glm-4.7'] })
    expect(botApi).toHaveBeenCalledWith('POST', '/acp/test', { revision: 'r1', agentId: 'writer' })

    vi.mocked(botApi).mockResolvedValue({ ok: true })
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: true, models: [] })
  })

  it('测试失败以非 200 返回中文原因时原样透出，供行内完整展示', async () => {
    vi.mocked(botApi).mockRejectedValue(new Error('助手进程启动失败（acp_spawn_failed）'))
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: false, error: '助手进程启动失败（acp_spawn_failed）' })
    vi.mocked(botApi).mockRejectedValue(new Error('boom'))
    await expect(testAcpAgent(WORKSPACE, 'writer')).resolves.toEqual({ ok: false, error: 'boom' })
  })
})
