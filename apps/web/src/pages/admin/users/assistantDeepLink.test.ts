import { describe, expect, it } from 'vitest'
import { assistantDeepLinkAction } from './assistantDeepLink'

describe('助手管理深链', () => {
  it('识别电脑、通道和新增助手，忽略未知锚点', () => {
    expect(assistantDeepLinkAction('#computers')).toBe('hosts')
    expect(assistantDeepLinkAction('#channels')).toBe('channels')
    expect(assistantDeepLinkAction('#new')).toBe('create')
    expect(assistantDeepLinkAction('')).toBeNull()
    expect(assistantDeepLinkAction('#unknown')).toBeNull()
  })
})
