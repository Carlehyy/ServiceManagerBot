import { expect, it, vi } from 'vitest'
import { installationCommand } from '@/components/IslandDialog'

it('安装命令固定平台来源、系统和校验值，不执行拼接的脚本', () => {
  const hash = 'f'.repeat(64)
  const origin = 'https://test.example:3111'
  expect(installationCommand('win32-x64', origin, hash)).toContain('Get-FileHash')
  expect(installationCommand('darwin-arm64', origin, hash)).toContain(hash)
  expect(() => installationCommand('linux-x64', origin + "';echo", hash)).toThrow()
  expect(() => installationCommand('linux-x64', origin, 'invalid')).toThrow()
})

it('WebSocket 超时以原游标回退 HTTP，冷却后重连', async () => {
  vi.useFakeTimers()
  const sockets: FakeSocket[] = []
  class FakeSocket extends EventTarget {
    static OPEN = 1
    readyState = 1
    onmessage?: (e: { data: string }) => void
    constructor() { super(); sockets.push(this) }
    send = vi.fn()
    close = vi.fn()
  }
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('location', new URL('https://test.example/'))
  vi.stubGlobal('window', { smbotIsland: {} })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"events":[]}')))
  vi.resetModules()
  try {
    const { pollDigitalEmployeeEvents } = await import('@/pages/admin/digital-employee/digitalEmployeeApi')
    const pending = pollDigitalEmployeeEvents('abc', 23)
    await vi.advanceTimersByTimeAsync(3000)
    await pending
    expect(fetch).toHaveBeenCalledWith('/api/admin/digital-employee/conversations/abc/events?after=23', expect.objectContaining({ method: 'GET' }))
    await pollDigitalEmployeeEvents('abc', 24)
    expect(sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30000)
    const recovered = pollDigitalEmployeeEvents('abc', 25)
    const current = sockets[1]!
    const { seq } = JSON.parse(current.send.mock.calls[0]![0])
    current.onmessage?.({ data: JSON.stringify({ seq, status: 200, body: { events: [26] } }) })
    expect(await recovered).toEqual({ events: [26] })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

it('胶囊按助手汇总工作中的会话，忽略无权查看的助手，不把待回答显示为思考中', async () => {
  const { islandActivity } = await import('./island')
  const agents = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id }))
  const work = ['b', 'a', 'a', 'unknown'].map(agentId => ({agentId, status: 'running'}))
  expect(islandActivity(agents, [...work, {agentId:'c',status:'waiting_input'}])).toEqual([
    { id:'a', name:'a', thinking:true }, { id:'b', name:'b', thinking:true }, { id:'c', name:'c', thinking:false },
  ])
  expect(islandActivity(agents, [{agentId:'a',status:'idle'}])).toEqual([])
})

it('空闲订阅断开后重连补读，丢弃旧连接的迟到提示，退出后不重连', async () => {
  vi.useFakeTimers()
  const sockets: Socket[] = []
  class Socket extends EventTarget {
    static OPEN = 1
    readyState = 1
    onmessage?: (event: { data: string }) => void
    onclose?: () => void
    send = vi.fn()
    close = vi.fn()
    constructor() { super(); sockets.push(this) }
  }
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('location', new URL('https://test.example/'))
  vi.stubGlobal('window', { smbotIsland: {} })
  vi.resetModules()
  try {
    const { watchIsland } = await import('./island')
    const events: string[] = []
    const stop = watchIsland(hint => events.push(hint))
    const old = sockets[0]!
    expect(old.send).toHaveBeenCalledWith('{"watch":true}')
    old.onmessage?.({ data: '{"watch":true}' })
    const { loadDigitalEmployeeConversationSnapshot } = await import('@/pages/admin/digital-employee/digitalEmployeeApi')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"messages":[],"lastEventId":17,"status":"idle"}')))
    expect((await loadDigitalEmployeeConversationSnapshot('c1')).lastEventId).toBe(17)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(old.send).toHaveBeenCalledTimes(1)
    old.onmessage?.({ data: '{"changed":"stream"}' })
    old.onclose?.()
    await vi.advanceTimersByTimeAsync(3000)
    const next = sockets[1]!
    old.onmessage?.({ data: '{"changed":"stream"}' })
    next.onmessage?.({ data: '{"watch":true}' })
    next.onmessage?.({ data: '{"watch":true}' })
    expect(events).toEqual(['workspace', 'stream', 'offline', 'workspace'])
    stop?.()
    next.onclose?.()
    await vi.advanceTimersByTimeAsync(30000)
    expect(sockets).toHaveLength(2)
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})
