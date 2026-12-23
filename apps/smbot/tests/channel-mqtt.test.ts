import type { LookupAddress } from 'node:dns'
import { createServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeMqtt, startMqtt, validMqtt } from '../src/channels/mqtt.js'
import type { IncomingMessage } from '../src/channels/types.js'

const lookup = vi.hoisted(() => vi.fn<(host: string, options: object, done: (error: null, result: LookupAddress[]) => void) => void>())
vi.mock('node:dns', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns')>(),
  lookup,
}))

const base = {
  broker: 'mqtts://broker.example.org',
  subscribeTopic: 'devices/+/in',
  publishTopic: 'devices/{client_id}/out',
}

const teardown: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of teardown.splice(0)) await cleanup()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

// Small MQTT 3.1.1 peer on an ephemeral loopback port. Test frames are all
// shorter than 128 bytes, so the Remaining Length field fits in one byte.
async function broker(grant = 1) {
  const sessions = new Set<Socket>()
  const ctrl = new AbortController()
  const subscriptions: string[] = []
  const responses: Array<{ topic: string; body: unknown }> = []
  let connected = 0
  const server = createServer(socket => {
    sessions.add(socket)
    socket.on('close', () => sessions.delete(socket))
    socket.on('error', () => socket.destroy())
    let queue = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      queue = Buffer.concat([queue, chunk])
      while (queue.length >= 2 && queue.length >= 2 + queue[1]!) {
        const type = queue[0]
        const body = queue.subarray(2, 2 + queue[1]!)
        queue = queue.subarray(2 + queue[1]!)
        if (type === 0x10) {
          connected++
          socket.write(Buffer.from([0x20, 2, 0, 0]))
        } else if (type === 0x82) {
          subscriptions.push(body.subarray(4, -1).toString())
          socket.write(Buffer.from([0x90, 3, body[0]!, body[1]!, grant]))
        } else if (type === 0x32) {
          const end = 2 + body.readUInt16BE()
          responses.push({ topic: body.subarray(2, end).toString(), body: JSON.parse(body.subarray(end + 2).toString()) })
          socket.write(Buffer.from([0x40, 2, body[end]!, body[end + 1]!]))
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  teardown.push(async () => {
    ctrl.abort()
    for (const socket of sessions) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('test_listener')
  const host = `127.0.0.1:${addr.port}`
  vi.stubEnv('SMBOT_MQTT_HOSTS', host)
  const config = { ...base, broker: 'mqtt://' + host }
  function send(topic: string, text: string, options: { retain?: boolean; qos1?: boolean; dup?: boolean } = {}) {
    const data = Buffer.concat([Buffer.from([0, Buffer.byteLength(topic)]), Buffer.from(topic),
      Buffer.from(options.qos1 ? [0, 7] : []), Buffer.from(text)])
    const flags = 0x30 | (options.retain ? 1 : 0) | (options.qos1 ? 2 : 0) | (options.dup ? 8 : 0)
    for (const socket of sessions) socket.write(Buffer.concat([Buffer.from([flags, data.length]), data]))
  }
  return { config, ctrl, subscriptions, responses, send, sessions, connections: () => connected, port: addr.port }
}

describe('MQTT channel', () => {
  it('requires valid nonoverlapping topic filters and restricted broker destinations', () => {
    vi.stubEnv('SMBOT_MQTT_HOSTS', '127.0.0.1:1884')
    expect(validMqtt(base)).toBe(true)
    expect(validMqtt({ ...base, subscribeTopic: '/in', publishTopic: '/out' })).toBe(true)
    expect(validMqtt({ ...base, broker: 'mqtt://127.0.0.1:1884' })).toBe(true)
    for (const broker of [
      'http://broker.example.org', 'mqtt://user@broker.example.org', 'mqtt://h.local?port=443',
      'mqtt://127.0.0.1', 'mqtt://localhost', 'mqtt://[::1]', 'mqtt://2130706433',
      'mqtt://169.254.169.254', 'mqtt://192.168.0.7', 'mqtts://10.0.0.2:8883', 'mqtt://a.example.org:65536',
    ]) expect(validMqtt({ ...base, broker }), broker).toBe(false)
    for (const subscribeTopic of ['devices/#', 'devices/+x/in', 'devices/+/+', 'devices/+/out', 'devices/device/in']) {
      expect(validMqtt({ ...base, subscribeTopic }), subscribeTopic).toBe(false)
    }
    for (const publishTopic of ['devices/+/out', 'devices/alice/in', 'devices/{client_id}/in', 'devices/#']) {
      expect(validMqtt({ ...base, publishTopic }), publishTopic).toBe(false)
    }
  })

  it('rejects private DNS answers at connect time even when mixed with public IPs', async () => {
    const peer = await broker()
    lookup.mockImplementationOnce((_host, _options, done) => {
      process.nextTick(done, null, [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }])
    })
    const config = { ...base, broker: `mqtt://broker.example.org:${peer.port}` }
    await expect(probeMqtt(config, peer.ctrl.signal)).rejects.toThrow('mqtt_unavailable')
    expect(lookup).toHaveBeenCalledOnce()
    expect(peer.connections()).toBe(0)
  })

  it('probes the subscription without dispatching and closes the connection', async () => {
    const peer = await broker()
    await probeMqtt(peer.config, peer.ctrl.signal)
    expect(peer.subscriptions).toEqual([base.subscribeTopic])
    await vi.waitFor(() => expect(peer.sessions.size).toBe(0))
    expect(peer.responses).toEqual([])
    const denied = await broker(128)
    await expect(probeMqtt(denied.config, denied.ctrl.signal)).rejects.toThrow('mqtt_unavailable')
  })

  it('routes JSON and text messages, filters stale, mismatched and echoed packets, stops late replies', async () => {
    const peer = await broker()
    const messages: IncomingMessage[] = []
    const status = vi.fn()
    startMqtt({ config: peer.config, signal: peer.ctrl.signal, status, receive: async m => { messages.push(m) } })
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith('connected'))
    const topic = 'devices/pump/in'
    peer.send(topic, 'stale', { retain: true })
    peer.send('devices/pump/out', 'wrong topic')
    peer.send(topic, '{"text": "broken"}')
    peer.send(topic, '{"replyTo":"q1","text":"echo","sender":"operator","id":"echo"}')
    peer.send(topic, '{"text":"温度","sender":"operator","id":"q1"}')
    peer.send('devices/fan/in', 'speed')
    await vi.waitFor(() => expect(messages).toHaveLength(2))
    expect(messages[0]).toMatchObject({ text: '温度', id: 'q1', sender: 'operator', chat: topic })
    expect(messages[1]).toMatchObject({ text: 'speed', sender: 'fan', chat: 'devices/fan/in' })
    await expect(messages[0]!.reply('expired', AbortSignal.abort())).rejects.toThrow('mqtt_unavailable')
    await messages[0]!.reply('正常')
    expect(peer.responses).toEqual([{ topic: 'devices/pump/out', body: { replyTo: 'q1', sender: 'operator', text: '正常' } }])
    peer.ctrl.abort()
    await expect(messages[1]!.reply('late')).rejects.toThrow('mqtt_unavailable')
    await vi.waitFor(() => expect(peer.sessions.size).toBe(0))
    expect(peer.responses).toHaveLength(1)
  })

  it('distinguishes duplicate QoS 1 packets from later reuse of the packet id', async () => {
    const peer = await broker()
    const ids: string[] = []
    const status = vi.fn()
    startMqtt({ config: peer.config, signal: peer.ctrl.signal, status, receive: async m => { ids.push(m.id) } })
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith('connected'))
    for (const dup of [false, true, false]) peer.send('devices/pump/in', 'temperature', { qos1: true, dup })
    await vi.waitFor(() => expect(ids).toHaveLength(3))
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[1])
  })

  it('drops a broker declaring an oversized packet before buffering the body', async () => {
    const peer = await broker()
    const status = vi.fn()
    const receive = vi.fn()
    startMqtt({ config: peer.config, signal: peer.ctrl.signal, status, receive })
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith('connected'))
    for (const socket of peer.sessions) socket.write(Buffer.from([0x30, 0x80, 0x80, 0x08]))
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith('error'))
    expect(receive).not.toHaveBeenCalled()
  })
})
