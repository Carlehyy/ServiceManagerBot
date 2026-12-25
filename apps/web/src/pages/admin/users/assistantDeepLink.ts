export type AssistantDeepLinkAction = 'hosts' | 'channels' | 'create'

/** 将助手页明确支持的深链解析成页签或弹窗动作；未知锚点不触发弹窗。 */
export function assistantDeepLinkAction(hash: string): AssistantDeepLinkAction | null {
  if (hash === '#computers') return 'hosts'
  if (hash === '#channels') return 'channels'
  if (hash === '#new') return 'create'
  return null
}
