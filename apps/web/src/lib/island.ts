export interface IslandUpdate {
  current: number
  latest?: number
  notes: string
  progress?: number
  message?: string
  phase: 'idle' | 'checking' | 'current' | 'downloading' | 'installing' | 'ready' | 'error'
}

export const island = typeof window === 'undefined' ? undefined : (window as Window & {
  smbotIsland?: {
    resize: (open: boolean, animate?: boolean) => void
    assistants?: (section: string) => Promise<boolean>
    update?: (action: 'check' | 'restart' | 'busy' | 'idle') => void
    onUpdate?: (callback: (state: IslandUpdate, view?: 'check' | 'about') => void) => () => void
    onExport?: (callback: (state: string) => void) => () => void
    onDock?: (callback: (edges: string) => void) => () => void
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

type Hint = 'workspace' | 'stream' | 'offline'
const watchers = new Set<(hint: Hint) => void>()
let reconnect: ReturnType<typeof setTimeout> | undefined
let heartbeat: ReturnType<typeof setTimeout> | undefined
let deadline: ReturnType<typeof setTimeout> | undefined
let watching = false
export const islandConnected = () => watching

function notify(hint: Hint) {
  for (const listener of watchers) listener(hint)
}

export function closeIslandStream() {
  clearTimeout(reconnect)
  clearTimeout(heartbeat)
  clearTimeout(deadline)
  watching = false
  const old = socket
  socket = undefined
  old?.close()
  for (const finish of pending.values()) finish()
}

function disconnected() {
  closeIslandStream()
  retryAt = Date.now() + (watchers.size ? 3000 : 30000)
  if (watchers.size) {
    notify('offline')
    reconnect = setTimeout(connect, 3000)
  }
}

function subscribe(current: WebSocket) {
  if (current !== socket || !watchers.size) return
  clearTimeout(heartbeat)
  clearTimeout(deadline)
  deadline = setTimeout(disconnected, 3000)
  if (current.readyState === WebSocket.OPEN) current.send('{"watch":true}')
}

function connect() {
  if (socket) return socket
  clearTimeout(reconnect)
  const url = new URL('/api/island/events', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  let current: WebSocket
  try { current = new WebSocket(url) } catch { disconnected(); return }
  socket = current
  current.onclose = () => { if (current === socket) disconnected() }
  current.onopen = () => subscribe(current)
  current.onmessage = event => {
    if (current !== socket) return
    try {
      const { seq, status, body, watch, changed } = JSON.parse(event.data)
      if (watch === true && watchers.size) {
        clearTimeout(deadline)
        clearTimeout(heartbeat)
        heartbeat = setTimeout(() => subscribe(current), 20000)
        if (!watching) {
          watching = true
          notify('workspace') // covers changes between the initial read and subscription, including reconnects
        }
      } else if (changed === 'workspace' || changed === 'stream') notify(changed)
      else pending.get(seq)?.(status === 200 && Array.isArray(body?.events) ? body : undefined)
    } catch { current.close() }
  }
  return current
}

export function watchIsland(listener: (hint: Hint) => void) {
  if (!island) return
  watchers.add(listener)
  if (watchers.size === 1) {
    const current = connect()
    if (current) subscribe(current)
  }
  return () => {
    watchers.delete(listener)
    if (!watchers.size) closeIslandStream()
  }
}

export async function readIslandEvents<T>(id: string, after: string, signal?: AbortSignal): Promise<T | undefined> {
  if (!island || signal?.aborted || Date.now() < retryAt) return
  const connection = connect()
  if (!connection) return
  const seq = ++counter
  return new Promise(resolve => {
    const send = () => connection.send(JSON.stringify({ seq, id, after }))
    const abort = () => pending.get(seq)?.()
    const timer = setTimeout(disconnected, 3000)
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

export type IslandActivity = { id: string; name: string; thinking: boolean }[]

export function islandActivity(agents: { id: string; name: string }[], conversations: { agentId: string; status: string }[]): IslandActivity {
  const running = new Set<string>()
  const waiting = new Set<string>()
  for (const entry of conversations) {
    if (entry.status === 'running') running.add(entry.agentId)
    if (entry.status === 'waiting_input') waiting.add(entry.agentId)
  }
  return agents.filter(a => running.has(a.id) || waiting.has(a.id))
    .map(({ id, name }) => ({ id, name, thinking: running.has(id) }))
}
