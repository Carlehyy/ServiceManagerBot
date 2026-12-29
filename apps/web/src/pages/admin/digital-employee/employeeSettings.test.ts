import { beforeEach, expect, it, vi } from 'vitest'
import { botApi } from '@/lib/botApi'
import { ApiError } from '@/lib/api'
import { updateAvatar } from './EmployeeAvatar'
import { persistSettings, readSettings } from './useEmployeeSettings'

vi.mock('@/lib/botApi', () => ({ botApi: vi.fn() }))
vi.mock('./EmployeeAvatar', () => ({ updateAvatar: vi.fn() }))

const agent = { id: 'writer', name: '写作助手', description: 'codex', shared: false }
const profile = { id: 'writer', name: agent.name, preset: 'codex', hostId: 'pc', cwd: 'C:\\work', ownerId: 1, welinkConfigured: false }
const other = { ...profile, id: 'other', name: '另一个助手' }
const workspace = {
  revision: 'r1', status: 'ready', agentRegistryStatus: 'ready', secretsStatus: 'ready',
  agents: [agent], profiles: [profile, other], hosts: [{ id: 'pc', ownerId: 1, os: 'windows' }],
  presets: [{ id: 'codex', remote: true }], offlineAgentIds: ['other'],
}
const avatar = { tone: 'leaf', shape: 'cat' }
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(botApi).mockResolvedValue(workspace)
})

it('Codex 也能修改默认配置，保存使用读取时的版本，保留其它助手与启停状态', async () => {
  const editor = await readSettings(agent)
  Object.assign(editor.draft.form, { name: ' 新名称 ', cwd: 'D:\\docs', model: 'new-model' })
  await persistSettings(agent, editor)
  expect(botApi).toHaveBeenLastCalledWith('PUT', '/acp/workspace', expect.objectContaining({
    revision: 'r1', offlineAgentIds: ['other'],
    profiles: [
      { id: 'writer', name: '新名称', cwd: 'D:\\docs', model: 'new-model', preset: 'codex', hostId: 'pc' },
      expect.objectContaining({ id: 'other', name: other.name }),
    ],
  }))
  expect(updateAvatar).not.toHaveBeenCalled()
})

it('非本人或名册过期时拒绝读取或写入，不能以另一助手的草稿提交', async () => {
  for (const patch of [{ shared: true }, { shared: undefined }, { description: 'OpenBot' }])
    await expect(readSettings({ ...agent, ...patch })).rejects.toThrow()
  expect(botApi).not.toHaveBeenCalled()
  vi.mocked(botApi).mockResolvedValueOnce({ ...workspace, sharedProfiles: [profile] })
  await expect(readSettings(agent)).rejects.toThrow()
  const editor = await readSettings(agent)
  editor.draft.form.id = 'other'
  editor.draft.avatar = avatar
  await expect(persistSettings(agent, editor)).rejects.toThrow()
  expect(updateAvatar).not.toHaveBeenCalled()
  expect(botApi).toHaveBeenCalledTimes(2)
})

it('只改头像时不重写工作区，配置保存冲突时不继续写头像', async () => {
  const editor = await readSettings(agent)
  editor.draft.avatar = avatar
  await persistSettings(agent, editor)
  expect(updateAvatar).toHaveBeenCalledWith(agent.id, avatar)
  expect(botApi).toHaveBeenCalledTimes(1)
  editor.draft.form.name = '新名字'
  vi.mocked(botApi).mockRejectedValueOnce(new ApiError('conflict', 409))
  await expect(persistSettings(agent, editor)).rejects.toMatchObject({ status: 409 })
  expect(updateAvatar).toHaveBeenCalledTimes(1)
  vi.mocked(updateAvatar).mockRejectedValueOnce(Error())
  await expect(persistSettings(agent, editor)).resolves.toBe('partial')
})

it('无效工作目录不发保存请求', async () => {
  const editor = await readSettings(agent)
  editor.draft.form.cwd = 'relative'
  await expect(persistSettings(agent, editor)).rejects.toThrow('工作目录')
  expect(botApi).toHaveBeenCalledTimes(1)
})

it('仅修改默认思考深度也会保存，保留其它助手的模型和档位', async () => {
  const otherProfile = { ...other, model: 'other-model', thought: 'low' }
  vi.mocked(botApi).mockResolvedValueOnce({ ...workspace, profiles: [{ ...profile, model: 'fast' }, otherProfile] })
  const editor = await readSettings(agent)
  editor.draft.form.thought = 'high'
  await persistSettings(agent, editor)
  expect(botApi).toHaveBeenLastCalledWith('PUT', '/acp/workspace', expect.objectContaining({
    revision: 'r1', profiles: [
      expect.objectContaining({ id: 'writer', model: 'fast', thought: 'high' }),
      expect.objectContaining({ id: 'other', model: 'other-model', thought: 'low' }),
    ],
  }))
})
