import { beforeEach, expect, it, vi } from 'vitest'
import { botApi } from '@/lib/botApi'
import { hostAgentConfig } from '../users/acpWorkspace'
import { canViewConfig, readEmployeeConfig } from './EmployeeConfig'

vi.mock('@/lib/botApi', () => ({ botApi: vi.fn() }))
vi.mock('../users/acpWorkspace', () => ({ hostAgentConfig: vi.fn() }))
const agent = { id: 'a', name: '助手', shared: false, description: 'zcode' }
const profile = { id: 'a', preset: 'zcode', hostId: 'pc' }
beforeEach(() => vi.resetAllMocks())

it('只使用本人工作区里的电脑、预设和当前版本', async () => {
  vi.mocked(botApi).mockResolvedValue({ profiles: [profile], revision: 'r1' })
  await readEmployeeConfig(agent)
  expect(hostAgentConfig).toHaveBeenCalledWith('r1', 'pc', 'zcode')
})

it('共享、未知归属或 OpenBot 不展示入口也不发起读取', async () => {
  for (const patch of [{ shared: true }, { shared: undefined }, { description: 'OpenBot' }]) {
    const other = { ...agent, ...patch }
    expect(canViewConfig(other)).toBe(false)
    await expect(readEmployeeConfig(other)).rejects.toThrow()
  }
  expect(botApi).not.toHaveBeenCalled()
  expect(hostAgentConfig).not.toHaveBeenCalled()
})

it('名册过期，归属或预设改变时停止读取', async () => {
  for (const result of [{ profiles: [] }, { profiles: [profile], sharedProfiles: [profile] }, { profiles: [{ ...profile, preset: 'other' }] }]) {
    vi.mocked(botApi).mockResolvedValue(result)
    await expect(readEmployeeConfig(agent)).rejects.toThrow('配置已变更')
  }
  expect(hostAgentConfig).not.toHaveBeenCalled()
})
