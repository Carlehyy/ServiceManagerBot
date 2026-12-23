export interface IncomingMessage {
  id: string
  sender: string
  chat: string
  text: string
  reply(text: string, deadline?: AbortSignal): Promise<void>
}

export interface AdapterContext {
  config: Record<string, string>
  signal: AbortSignal
  status(state: 'connecting' | 'connected' | 'error' | 'expired'): void
  receive(message: IncomingMessage): Promise<void>
}
