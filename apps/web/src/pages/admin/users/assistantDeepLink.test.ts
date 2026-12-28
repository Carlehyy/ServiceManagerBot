import { describe, expect, it } from 'vitest'
import { assistantDeepLinkAction, assistantDeepLinkHost, assistantTab, assistantTabHash } from './assistantDeepLink'

describe('助手管理深链', () => {
  it('三个页签写入的地址可在刷新时还原，新增深链落在我的助手', () => {
    for (const tab of ['assistants', 'hosts', 'channels'] as const) {
      expect(assistantTab(assistantDeepLinkAction(assistantTabHash(tab)))).toBe(tab)
    }
    expect(assistantDeepLinkHost(assistantTabHash('hosts', 'my-pc'))).toBe('my-pc')
    expect(assistantTab(assistantDeepLinkAction('#new'))).toBe('assistants')
  })

  it('识别电脑、通道和新增助手，忽略未知锚点', () => {
    expect(assistantDeepLinkAction('#computers')).toBe('hosts')
    expect(assistantDeepLinkAction('#channels')).toBe('channels')
    expect(assistantDeepLinkAction('#new')).toBe('create')
    expect(assistantDeepLinkAction('')).toBeNull()
    expect(assistantDeepLinkAction('#unknown')).toBeNull()
  })

  it('只接受电脑标签页下合法的设备标识', () => {
    expect(assistantDeepLinkAction('#computers/my-computer')).toBe('hosts')
    expect(assistantDeepLinkHost('#computers/my-computer')).toBe('my-computer')
    for (const hash of ['#computers', '#computers/', '#computers/../new', '#computers/%E0', '#computers/a/b', '#new/my-computer']) {
      expect(assistantDeepLinkHost(hash)).toBe('')
    }
    expect(assistantDeepLinkAction('#computers/a/b')).toBeNull()
  })
})
