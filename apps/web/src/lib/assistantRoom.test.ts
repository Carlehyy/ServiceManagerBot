import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rememberAssistantRoom, restoreAssistantRoom } from './assistantRoom'

describe('重新打开超级助理', () => {
  const space = { main: 'main', rooms: [{ id: 'latest' }, { id: 'main' }, { id: 'older' }] }
  beforeEach(() => {
    const data = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('按账号恢复最后查看的会话，即使它排在列表最后，也能主动切回主会话', () => {
    rememberAssistantRoom('alice', 'older')
    expect(restoreAssistantRoom('alice', space)).toBe('older')
    expect(restoreAssistantRoom('bob', space)).toBe('main')
    rememberAssistantRoom('bob', 'latest')
    rememberAssistantRoom('alice', 'main')
    expect(restoreAssistantRoom('bob', space)).toBe('latest')
    expect(restoreAssistantRoom('alice', space)).toBe('main')
  })
  it('会话已删除时退回主会话，空空间不选择任何会话', () => {
    rememberAssistantRoom('alice', 'deleted')
    expect(restoreAssistantRoom('alice', space)).toBe('main')
    expect(restoreAssistantRoom('alice', { rooms: [] })).toBeUndefined()
  })
  it('优先显示运行中的任务，其次是指定的关联会话', () => {
    rememberAssistantRoom('alice', 'older')
    expect(restoreAssistantRoom('alice', space, 'latest')).toBe('latest')
    expect(restoreAssistantRoom('alice', { ...space, run: { room: 'new' } }, 'latest')).toBe('new')
    expect(restoreAssistantRoom('alice', { ...space, run: {} })).toBeUndefined()
  })
  it('浏览器阻止本地存储时仍可打开对话', () => {
    const denied = () => { throw new Error('blocked') }
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied })
    rememberAssistantRoom('alice', 'older')
    expect(restoreAssistantRoom('alice', space)).toBe('main')
  })
})
