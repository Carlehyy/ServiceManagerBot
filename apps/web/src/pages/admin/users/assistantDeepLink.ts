export type AssistantDeepLinkAction = 'hosts' | 'channels' | 'create'
export type AssistantTab = 'assistants' | 'hosts' | 'channels'

export function assistantTab(action: AssistantDeepLinkAction | null): AssistantTab {
  return action === 'hosts' || action === 'channels' ? action : 'assistants'
}

export function assistantTabHash(tab: AssistantTab, hostId = ''): string {
  if (tab === 'hosts') return hostId ? `#computers/${hostId}` : '#computers'
  return tab === 'channels' ? '#channels' : ''
}

/** 设备标识与 ACP 工作区的登记格式一致，未知或畸形锚点不参与定位。 */
export function assistantDeepLinkHost(hash: string): string {
  return /^#computers\/([a-z][a-z0-9_-]{0,47})$/.exec(hash)?.[1] ?? ''
}

/** 将助手页明确支持的深链解析成页签或弹窗动作；未知锚点不触发弹窗。 */
export function assistantDeepLinkAction(hash: string): AssistantDeepLinkAction | null {
  if (hash === '#computers' || assistantDeepLinkHost(hash)) return 'hosts'
  if (hash === '#channels') return 'channels'
  if (hash === '#new') return 'create'
  return null
}
