export const island = typeof window === 'undefined' ? undefined : (window as Window & {
  smbotIsland?: {
    resize: (open: boolean, animate?: boolean) => void
    hide?: () => void
    quit?: () => void
    drag?: (phase: 'start' | 'move' | 'end', x: number, y: number) => void
    resizeStart?: (edge: string, x: number, y: number) => void
    material?: (skin: string) => void
    onExpand?: (callback: () => void) => () => void
  }
}).smbotIsland

// No writes are replayed. HTTP retries only read the same event cursor.
let socket: WebSocket | undefined
let retryAt = 0
let counter = 0
const pending = new Map<number, (value?: unknown) => void>()

export function closeIslandStream() {
  const old = socket
  socket = undefined
  old?.close()
  for (const finish of pending.values()) finish()
}

export async function readIslandEvents<T>(id: string, after: string, signal?: AbortSignal): Promise<T | undefined> {
  if (!island || signal?.aborted || Date.now() < retryAt) return
  if (!socket) {
    const url = new URL('/api/island/events', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const current = socket = new WebSocket(url)
    current.onclose = () => {
      if (current === socket) {
        retryAt = Date.now() + 30000
        closeIslandStream()
      }
    }
    current.onmessage = event => {
      try {
        const { seq, status, body } = JSON.parse(event.data)
        pending.get(seq)?.(status === 200 && Array.isArray(body?.events) ? body : undefined)
      } catch { current.close() }
    }
  }
  const connection = socket
  const seq = ++counter
  return new Promise(resolve => {
    const send = () => connection.send(JSON.stringify({ seq, id, after }))
    const abort = () => pending.get(seq)?.()
    const timer = setTimeout(() => {
      retryAt = Date.now() + 30000
      closeIslandStream()
    }, 3000)
    pending.set(seq, value => {
      pending.delete(seq)
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      connection.removeEventListener('open', send)
      resolve(value as T | undefined)
    })
    signal?.addEventListener('abort', abort)
    if (connection.readyState === WebSocket.OPEN) send()
    else connection.addEventListener('open', send, { once: true })
  })
}
