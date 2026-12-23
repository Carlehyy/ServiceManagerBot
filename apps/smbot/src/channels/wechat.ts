import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { AdapterContext } from './types.js'

// https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md
const origin = 'https://ilinkai.weixin.qq.com'
const ilinkOrigin = z.string().regex(/^https:\/\/(?:ilinkai\.wechat\.com|(?:ilinkai|idc-[0-9]+)\.weixin\.qq\.com)\/?$/)
const identifier = z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/)
const settings = z.object({
  appId: identifier,
  secret: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
  baseUrl: ilinkOrigin.optional(),
  userId: identifier.optional(),
})

export function validWechat(config: Record<string, string>): boolean {
  return settings.safeParse(config).success
}

type LoginResult =
  | { status: 'waiting' | 'scanned' | 'expired' | 'pin'; ticket?: string }
  | { status: 'confirmed'; appId: string; secret: string; baseUrl: string; userId?: string }

export class WechatTokenExpired extends Error {}
class PollTimeout extends Error {}
function failed(): never { throw new Error('wechat_unavailable') }

type Fields = Record<string, unknown>
const responseLimit = 1024 * 1024

async function readResponse(response: Response): Promise<Fields> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > responseLimit) {
    await response.body?.cancel()
    failed()
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > responseLimit) failed()
    chunks.push(chunk)
  }
  // iLink uses 64-bit numeric message IDs. Node 22 exposes the original token to the reviver.
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'), (key, value, context?: { source?: string }) =>
    key === 'message_id' && typeof value === 'number' ? context?.source : value)
  if (!data || typeof data !== 'object' || Array.isArray(data)) failed()
  return data
}

async function request(
  endpoint: string, body?: Fields, config: Record<string, string> = {}, signal?: AbortSignal, timeout = 15_000,
): Promise<Fields> {
  const deadline = AbortSignal.timeout(timeout)
  try {
    if (signal?.aborted || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') failed()
    const host = ilinkOrigin.parse(config.baseUrl ?? origin).replace(/\/$/, '')
    const headers: Record<string, string> = {
      'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x02040a),
    }
    if (body) {
      headers['Content-Type'] = 'application/json'
      headers.AuthorizationType = 'ilink_bot_token'
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')
    }
    if (config.secret) {
      headers.Authorization = 'Bearer ' + config.secret
      body = { ...body, base_info: { channel_version: '2.4.10/smbot', bot_agent: 'ServiceManagerBot/1' } }
    }
    const response = await fetch(host + '/ilink/bot/' + endpoint, {
      method: body ? 'POST' : 'GET', redirect: 'error', headers, body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
    const data = await readResponse(response)
    if (data.ret === -14 || data.errcode === -14) throw new WechatTokenExpired()
    if ((data.ret !== undefined && data.ret !== 0) || (data.errcode !== undefined && data.errcode !== 0)) failed()
    return data
  } catch (error) {
    if (error instanceof WechatTokenExpired) throw error
    if (deadline.aborted) throw new PollTimeout()
    // Neither the response nor the URL (possibly containing a QR ticket and PIN) is diagnostic output.
    failed()
  }
}

const qrCode = z.string().min(1).max(2048)
export async function beginWechat(): Promise<{ ticket: string; url: string }> {
  const data = await request('get_bot_qrcode?bot_type=3', { local_token_list: [] })
  const { qrcode, qrcode_img_content } = data
  if (!qrCode.safeParse(qrcode).success || typeof qrcode_img_content !== 'string'
    || !qrcode_img_content.trim() || Buffer.byteLength(qrcode_img_content) > 2048) failed()
  return { ticket: JSON.stringify([origin, qrcode]), url: qrcode_img_content }
}

export async function pollWechat(ticket: string, pin?: string): Promise<LoginResult> {
  let value: unknown
  try { value = JSON.parse(ticket) } catch { failed() }
  const parsed = z.tuple([ilinkOrigin, qrCode]).safeParse(value)
  if (!parsed.success || (pin !== undefined && !/^\d{4,10}$/.test(pin))) failed()
  const [baseUrl, code] = parsed.data
  const params = new URLSearchParams({ qrcode: code })
  if (pin) params.set('verify_code', pin)
  const data = await request('get_qrcode_status?' + params, undefined, { baseUrl }, undefined, 35_000)
    .catch((e): Fields => {
      if (e instanceof PollTimeout) return { status: 'wait' }
      throw e
    })
  switch (data.status) {
    case 'wait': return { status: 'waiting' }
    case 'scaned': return { status: 'scanned' }
    case 'scaned_but_redirect': {
      if (typeof data.redirect_host !== 'string') failed()
      const host = 'https://' + data.redirect_host
      if (!ilinkOrigin.safeParse(host).success) failed()
      return { status: 'scanned', ticket: JSON.stringify([host, code]) }
    }
    case 'need_verifycode':
    case 'confirmed_but_need_verifycode': return { status: 'pin' }
    case 'expired':
    case 'verify_code_blocked': return { status: 'expired' }
    case 'confirmed': {
      const result = settings.required({ baseUrl: true }).safeParse({
        appId: data.ilink_bot_id, secret: data.bot_token, baseUrl: data.baseurl ?? baseUrl,
        ...(data.ilink_user_id === undefined ? {} : { userId: data.ilink_user_id }),
      })
      if (!result.success) failed()
      return { status: 'confirmed', ...result.data }
    }
    default: failed()
  }
}

// Never probe via getupdates: that would compete with the active reader.
export async function probeWechat(config: Record<string, string>, signal: AbortSignal): Promise<void> {
  if (!validWechat(config)) failed()
  const data = config.userId
    ? await request('getconfig', { ilink_user_id: config.userId }, config, signal, 10_000)
    : await request('msg/notifystart', {}, config, signal, 10_000)
  if (data.ret !== 0) failed()
}

const inbound = z.object({
  message_type: z.literal(1),
  message_state: z.literal(2),
  message_id: identifier,
  from_user_id: identifier,
  to_user_id: z.string().optional(),
  session_id: z.string().max(256).optional(),
  group_id: z.literal('').optional(),
  create_time_ms: z.number().int().positive(),
  context_token: z.string().min(1).max(8192),
  item_list: z.array(z.object({ type: z.number(), text_item: z.object({ text: z.string() }).optional() })).max(64),
})

function accept(ctx: AdapterContext, value: unknown, since: number): void {
  const result = inbound.safeParse(value)
  if (!result.success) return
  const msg = result.data
  const { config, signal } = ctx
  const sender = msg.from_user_id
  if (sender === config.appId || (config.userId && sender !== config.userId)
    || (msg.to_user_id && msg.to_user_id !== config.appId)
    || msg.create_time_ms < since || Math.abs(Date.now() - msg.create_time_ms) > 5 * 60_000) return
  const text = msg.item_list.filter(item => item.type === 1).map(item => item.text_item?.text).join('\n').trim()
  if (!text) return
  const context = msg.context_token
  void ctx.receive({
    id: msg.message_id, sender, chat: msg.session_id || sender, text,
    async reply(answer, deadline?: AbortSignal) {
      const active = deadline ? AbortSignal.any([signal, deadline]) : signal
      if (!answer.trim() || Buffer.byteLength(answer) > 65536) failed()
      const chars = Array.from(answer)
      for (let i = 0; i < chars.length; i += 4000) {
        const msg = {
          from_user_id: '', to_user_id: sender, context_token: context, client_id: randomUUID(),
          message_type: 2, message_state: 2,
          item_list: [{ type: 1, text_item: { text: chars.slice(i, i + 4000).join('') } }],
        }
        const data = await request('sendmessage', { msg }, config, active)
        if (data.ret !== 0 && !data.message_id) failed()
      }
    },
  }).catch(() => {}) // Processing outcomes belong to the channel dispatcher, not the long poll.
}

async function monitor(ctx: AdapterContext): Promise<void> {
  const { signal, config } = ctx
  if (signal.aborted) return
  if (!validWechat(config)) return ctx.status('error')
  const since = Date.now()
  let cursor = ''
  let timeout = 40_000
  let backoff = 1_000
  ctx.status('connecting')
  await request('msg/notifystart', {}, config, signal, 10_000).catch(() => {})
  while (!signal.aborted) {
    const start = Date.now()
    try {
      const data = await request('getupdates', { get_updates_buf: cursor }, config, signal, timeout)
      if (signal.aborted) return
      if (data.ret !== 0 && !Array.isArray(data.msgs)) failed()
      if (data.msgs !== undefined && (!Array.isArray(data.msgs) || data.msgs.length > 512)) failed()
      if (typeof data.get_updates_buf === 'string' && data.get_updates_buf) {
        if (data.get_updates_buf.length > 64 * 1024) failed()
        cursor = data.get_updates_buf
      }
      if (typeof data.longpolling_timeout_ms === 'number') {
        timeout = Math.max(40_000, Math.min(90_000, data.longpolling_timeout_ms + 5_000))
      }
      ctx.status('connected')
      backoff = 1_000
      for (const msg of data.msgs ?? []) {
        if (signal.aborted) return
        accept(ctx, msg, since)
      }
      // An empty response from a misconfigured upstream must not spin the worker.
      if (Date.now() - start < 200) await delay(200, undefined, { signal })
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof WechatTokenExpired) return ctx.status('expired')
      ctx.status('error')
      await delay(backoff, undefined, { signal })
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
}

export function startWechat(ctx: AdapterContext): void {
  void monitor(ctx).catch(() => { if (!ctx.signal.aborted) ctx.status('error') })
}
