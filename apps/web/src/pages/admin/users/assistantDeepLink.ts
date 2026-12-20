export type AssistantDeepLinkAction = 'hosts' | 'create'

/** 将助手页明确支持的深链解析成一次性动作；未知锚点不触发弹窗。 */
export function assistantDeepLinkAction(hash: string): AssistantDeepLinkAction | null {
  if (hash === '#computers') return 'hosts'
  if (hash === '#new') return 'create'
  return null
}
