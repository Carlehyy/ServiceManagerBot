import { MessageCircle, MessagesSquare, Send, RadioTower, Webhook, Zap } from 'lucide-react'
import { api, ApiError } from '@/lib/api'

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
  last?: number; outcome?: 'processing' | 'sent' | 'failed' | 'busy' | 'unconfirmed'; duplicates: number
}
export type View = { agents: Agent[]; channels: Channel[] }

export function errorText(error: unknown) {
  return error instanceof ApiError && error.code ? error.message : '操作未完成，请检查网络后重试'
}

type ProbeDraft = Pick<Channel, 'agentId' | 'model' | 'enabled' | 'config'> & {
  revision: string | null
  loginId?: string
  rotate?: boolean
}

export async function probeChannel(kind: Kind, draft: ProbeDraft, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(35_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    await api<{ ok: true }>('POST', path + '/' + kind + '/probe', draft, { signal: requestSignal })
    return kind === 'webhook' ? '助手握手成功，未发送消息'
      : draft.loginId ? '扫码授权和助手握手通过' : '通道检测和助手握手通过'
  } catch (error) {
    if (timeout.aborted) throw new ApiError('测试超时，请稍后再试', 408, 'timeout')
    throw error
  }
}

export function endpoint(channel: Channel) {
  return window.location.origin + '/api/channel-hooks/' + channel.id
}
