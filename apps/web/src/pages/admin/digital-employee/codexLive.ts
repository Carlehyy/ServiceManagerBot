import type { DigitalEmployeeMessage } from './digitalEmployeeApi'

export interface CodexLiveTurn {
  turn: string
  replyId?: string
  inputs: { key: string; text: string }[]
  pending?: { key: string; text: string }[]
  preview?: string
  steer: boolean
  paused?: true
}

// Overlay only the native turn being observed. Once the durable reply is
// present, never project a late live snapshot on top of it.
export function withCodexTurn(
  messages: DigitalEmployeeMessage[],
  conversationId: string,
  live: CodexLiveTurn,
  since: number,
) {
  if (live.paused) return messages
  const tail = messages.at(-1)
  if (live.replyId ? tail?.id !== live.replyId || tail.status !== 'running' : tail?.status === 'running')
    return messages
  const base = { conversationId, createdAt: since / 1000, desktop: true as const }
  const inputs: DigitalEmployeeMessage[] = live.inputs.map((input) => ({
    ...base,
    id: 'live-' + input.key,
    role: 'user',
    status: 'complete',
    text: input.text,
  }))
  const reply: DigitalEmployeeMessage =
    live.replyId && tail
      ? { ...tail, livePreview: true, text: live.preview ?? '' }
      : {
          ...base,
          livePreview: true,
          id: 'live-' + live.turn,
          role: 'assistant',
          status: 'running',
          text: live.preview ?? '',
        }
  return [...(live.replyId ? messages.slice(0, -1) : messages), ...inputs, reply]
}
