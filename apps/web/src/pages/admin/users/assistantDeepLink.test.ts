import { describe, expect, it } from 'vitest'
import { assistantDeepLinkAction } from './assistantDeepLink'

describe('助手管理深链', () => {
  it('只把电脑与新增助手锚点映射成弹窗动作', () => {
    expect(assistantDeepLinkAction('#computers')).toBe('hosts')
    expect(assistantDeepLinkAction('#new')).toBe('create')
    expect(assistantDeepLinkAction('')).toBeNull()
    expect(assistantDeepLinkAction('#unknown')).toBeNull()
  })
})
