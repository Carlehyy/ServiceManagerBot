import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns'
import { BlockList, connect, isIPv4, type LookupFunction, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as connectTls } from 'node:tls'
import type { AdapterContext } from './types.js'

const bodyLimit = 64 * 1024
const timeout = 10_000
const placeholder = '{client_id}'
const failure = () => new Error('mqtt_unavailable')

// Resolve at socket creation (including every reconnect). Never validate one
// lookup and let the transport make another decision about its destination.
const blocked = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
] as const) blocked.addSubnet(ip, bits)

const publicLookup: LookupFunction = (host, _, done) => {
  lookup(host, { family: 4, all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(a => !isIPv4(a.address) || blocked.check(a.address))) {
      return done(failure(), '')
    }
    done(null, addresses[0]!.address, 4)
  })
}

function endpoint(broker: string) {
  const match = /^(mqtts?):\/\/([a-z0-9.-]{1,253})(?::(\d{1,5}))?\/?$/i.exec(broker)
  if (!match) return
  const secure = match[1]!.toLowerCase() === 'mqtts'
  const host = match[2]!.toLowerCase()
  const port = Number(match[3] ?? (secure ? 8883 : 1883))
  if (port < 1 || port > 65535) return
  const trusted = process.env.SMBOT_MQTT_HOSTS?.split(',').some(entry => entry.trim().toLowerCase() === `${host}:${port}`)
  if (isIPv4(host)) {
    // net.connect skips lookup entirely when given an IP literal.
    if (!trusted && blocked.check(host)) return
  } else {
    if (host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return
    if (!trusted && (!/\.[a-z][a-z0-9-]*$/.test(host) || host.endsWith('.localhost'))) return
  }
  return { secure, host, port, trusted }
}

const validLevel = (s: string) => !!s && !/[+#{}\p{Cc}\p{Cs}\uFFFD]/u.test(s)

export function validMqtt(config: Record<string, string>): boolean {
  const { broker, subscribeTopic, publishTopic, secret, username } = config
  if (!broker || !endpoint(broker) || (secret && !username)) return false
  if (!subscribeTopic || !publishTopic || [subscribeTopic, publishTopic].some(t => t.startsWith('$') || t.length > 256)) return false
  const input = subscribeTopic.split('/')
  const output = publishTopic.split('/')
  if (input.some(s => s && s !== '+' && !validLevel(s)) || output.some(s => s && s !== placeholder && !validLevel(s))) return false
  if (input.indexOf('+') !== input.lastIndexOf('+') || output.indexOf(placeholder) !== output.lastIndexOf(placeholder)) return false
  if (output.includes(placeholder) && !input.includes('+')) return false
  // Disjoint even if a device chooses its own topic segment.
  return input.length !== output.length || input.some((s, i) => s !== '+' && output[i] !== placeholder && s !== output[i])
}

// MQTT.js 3.1.1 buffers an entire packet before emitting "message". Bound
// Remaining Length at the socket, including fragmented headers. QoS 2 is
// outside our subscription and would otherwise accumulate in the QoS 2 store.
function limitPackets(socket: Socket) {
  let remaining = 0
  let multiplier = 0
  let length = 0
  socket.on('data', (chunk: Buffer) => {
    for (let i = 0; i < chunk.length;) {
      if (remaining) {
        const skip = Math.min(remaining, chunk.length - i)
        remaining -= skip
        i += skip
      } else if (!multiplier) {
        if ((chunk[i++]! & 0xf4) === 0x34) return socket.destroy()
        multiplier = 1
        length = 0
      } else {
        const byte = chunk[i++]!
        length += (byte & 127) * multiplier
        if (length > bodyLimit + 1024 || (multiplier >= 16384 && byte >= 128)) return socket.destroy()
        if (byte >= 128) multiplier *= 128
        else {
          remaining = length
          multiplier = 0
        }
      }
    }
  })
  return socket
}

function decode(payload: Buffer, fallbackSender: string) {
  if (payload.length > bodyLimit || !isUtf8(payload)) return
  const content = payload.toString().trim()
  if (!content || content.includes('\0')) return
  if (!content.startsWith('{')) return { text: content, id: undefined, sender: fallbackSender }
  try {
    const { id, sender, text, replyTo } = JSON.parse(content)
    if (replyTo !== undefined || typeof text !== 'string' || !text.trim() || text.includes('\0')) return
    if (![id, sender].every(s => typeof s === 'string' && s.trim() && s.length <= 128 && !/\p{Cc}/u.test(s))) return
    return { text: text.trim(), id: String(id), sender: String(sender) }
  } catch { return }
}

async function session(config: Record<string, string>, signal: AbortSignal, ctx?: AdapterContext): Promise<void> {
  const { MqttClient } = await import('mqtt')
  return new Promise((resolve, reject) => {
    const address = endpoint(config.broker!)
    if (!address || signal.aborted || !validMqtt(config)) return reject(failure())
    const { secure, host, port, trusted } = address
    const input = config.subscribeTopic!.split('/')
    const client = new MqttClient(() => {
      const options = { host, port, family: 4, lookup: trusted ? undefined : publicLookup }
      return limitPackets(secure
        ? connectTls({ ...options, servername: isIPv4(host) ? undefined : host, rejectUnauthorized: true, minVersion: 'TLSv1.2' })
        : connect(options))
    }, {
      manualConnect: true, reconnectPeriod: 0, connectTimeout: timeout, queueQoSZero: false,
      username: config.username || undefined, password: config.secret || undefined, log: () => {},
    })

    let closed = false
    let ready = false
    const fail = () => finish(false)
    const timer = setTimeout(fail, timeout)
    function finish(ok: boolean) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      client.end(true)
      if (ok) resolve()
      else reject(failure())
    }

    signal.addEventListener('abort', fail, { once: true })
    client.on('error', fail)
    client.once('close', fail)
    client.once('connect', () => {
      if (closed) return
      client.subscribe(config.subscribeTopic!, { qos: 1 }, (error, grants) => {
        if (closed) return
        if (error || grants?.length !== 1 || ![0, 1].includes(grants[0]!.qos)) return fail()
        if (!ctx) return finish(true)
        clearTimeout(timer)
        ready = true
        ctx.status('connected')
      })
    })

    // Plain text has no application id. QoS 1 retransmissions of the same
    // packet within this clean session share one gateway deduplication key.
    const ids = new Map<number, string>()
    client.on('message', (topic, bytes, packet) => {
      if (!ctx || !ready || closed || packet.retain || topic.length > 256) return
      const levels = topic.split('/')
      if (input.length !== levels.length || input.some((s, i) => s === '+' ? !validLevel(levels[i]!) : s !== levels[i])) return
      const device = levels[input.indexOf('+')]
      const data = decode(bytes, device ?? topic)
      if (!data) return
      const packetId = packet.messageId
      let id = data.id ?? randomUUID()
      if (packetId !== undefined) {
        if (!data.id && packet.dup) id = ids.get(packetId) ?? id
        ids.delete(packetId)
        if (!data.id) ids.set(packetId, id)
        if (ids.size > 1024) ids.delete(ids.keys().next().value!)
      }
      const output = config.publishTopic!.replaceAll(placeholder, () => device!)
      void ctx.receive({
        ...data, id,
        chat: topic,
        async reply(text, deadline?: AbortSignal) {
          const body = JSON.stringify({ replyTo: id, sender: data.sender, text })
          if (closed || signal.aborted || deadline?.aborted || !client.connected || Buffer.byteLength(body) > bodyLimit) throw failure()
          const pending = setTimeout(fail, timeout)
          deadline?.addEventListener('abort', fail, { once: true })
          try {
            await client.publishAsync(output, body, { qos: 1, retain: false })
          } finally {
            clearTimeout(pending)
            deadline?.removeEventListener('abort', fail)
          }
        },
      }).catch(() => {})
    })
    try { client.connect() } catch { fail() }
  })
}

export function probeMqtt(config: Record<string, string>, signal: AbortSignal): Promise<void> {
  return session(config, signal)
}

export function startMqtt(ctx: AdapterContext): void {
  void (async () => {
    let backoff = 1_000
    while (!ctx.signal.aborted) {
      ctx.status('connecting')
      const started = Date.now()
      await session(ctx.config, ctx.signal, ctx).catch(() => {})
      if (ctx.signal.aborted) return
      ctx.status('error')
      if (Date.now() - started > 60_000) backoff = 1_000
      await delay(backoff + Math.random() * 500, undefined, { signal: ctx.signal, ref: false }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  })()
}
