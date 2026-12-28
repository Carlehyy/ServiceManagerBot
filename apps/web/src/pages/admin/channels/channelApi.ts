import { MessageCircle, MessagesSquare, Send, RadioTower, Webhook, Zap } from 'lucide-react'
import { ApiError } from '@/lib/api'

export const path = '/api/admin/channels'
export const sources = {
  wechat: { logo: '/channel-logos/weixin.svg', name: '微信', icon: MessagesSquare, description: '用个人微信扫码，在微信里直接与助手对话。' },
  feishu: { logo: '/channel-logos/feishu.svg', name: '飞书', icon: Send, description: '用飞书机器人接收私聊和群内 @ 消息。' },
  dingtalk: { logo: '/channel-logos/dingtalk.svg', name: '钉钉', icon: Zap, description: '用 Stream 接收单聊和群内 @ 消息。' },
  mqtt: { logo: '/channel-logos/mqtt.png', name: 'MQTT', icon: RadioTower, description: '订阅设备消息，将回复发到指定主题。' },
  webhook: { logo: '/channel-logos/webhook.svg', name: 'Webhook', icon: Webhook, description: '通过 HTTP POST 发送消息并获取回复。' },
  discord: { logo: '/channel-logos/discord.svg', name: 'Discord', icon: MessageCircle, description: '接收授权私聊和频道内 @ 机器人的消息。' },
}
export type Kind = keyof typeof sources
export type Agent = { id: string; name: string; online: boolean; cwd: string; model?: string; hostId?: string }
export type Channel = {
  id: string; kind: Kind; revision: string; agentId: string; model?: string; enabled: boolean
  config: Record<string, string>; hasSecret: boolean
  state: 'connecting' | 'connected' | 'disabled' | 'error' | 'expired'
  last?: number; outcome?: 'processing' | 'sent' | 'failed' | 'busy'; duplicates: number
}
export type View = { agents: Agent[]; channels: Channel[] }

export function errorText(error: unknown) {
  return error instanceof ApiError && error.code ? error.message : '操作未完成，请检查网络后重试'
}

export function status(channel?: Channel, agent?: Agent) {
  if (!channel) return '未配置'
  if (!channel.enabled) return '已停用'
  if (channel.state === 'expired') return '需重新授权'
  if (!agent) return '助手不可用'
  if (!agent.online) return '电脑离线'
  if (channel.state === 'connected') return channel.kind === 'webhook' ? '已启用' : '已连接'
  return channel.state === 'connecting' ? '连接中' : '连接异常'
}

export function endpoint(channel: Channel) {
  return window.location.origin + '/api/channel-hooks/' + channel.id
}
