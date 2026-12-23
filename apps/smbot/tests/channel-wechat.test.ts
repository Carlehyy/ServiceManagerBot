import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginWechat, pollWechat, probeWechat, startWechat, validWechat } from '../src/channels/wechat.js'
import type { IncomingMessage } from '../src/channels/types.js'

const fetcher = vi.fn<typeof fetch>()
const config = { appId: 'bot@im.bot', secret: 'synthetic-value', userId: 'member@im.wechat' }
const origin = 'https://ilinkai.weixin.qq.com'
const code = { qrcode: 'a&b', qrcode_img_content: 'https://example.invalid/test' }
let controller: AbortController

beforeEach(() => {
  controller = new AbortController()
  vi.stubGlobal('fetch', fetcher.mockReset().mockRejectedValue(new Error('unexpected call')))
})
afterEach(() => {
  controller.abort()
  vi.unstubAllGlobals()
})

function json(data: unknown) {
  fetcher.mockResolvedValueOnce(Response.json(data))
}

describe('WeChat personal binding', () => {
  it('keeps the private ticket separate from the displayed code across IDC changes and PIN prompts', async () => {
    const host = 'idc-3.weixin.qq.com'
    json(code)
    json({ status: 'scaned_but_redirect', redirect_host: host })
    json({ status: 'confirmed_but_need_verifycode' })
    json({ status: 'confirmed', ilink_bot_id: config.appId, ilink_user_id: config.userId, bot_token: config.secret })
    const { ticket, url } = await beginWechat()
    expect(url).toBe(code.qrcode_img_content)
    const redirected = await pollWechat(ticket)
    if (redirected.status !== 'scanned' || !redirected.ticket) throw new Error('missing redirect')
    expect(await pollWechat(redirected.ticket)).toEqual({ status: 'pin' })
    expect(await pollWechat(redirected.ticket, '012345')).toEqual({
      ...config, status: 'confirmed', baseUrl: 'https://' + host,
    })
    expect(fetcher.mock.calls[0]).toMatchObject([
      origin + '/ilink/bot/get_bot_qrcode?bot_type=3', { method: 'POST', body: '{"local_token_list":[]}' },
    ])
    expect(fetcher.mock.calls[3]).toMatchObject([
      'https://' + host + '/ilink/bot/get_qrcode_status?qrcode=a%26b&verify_code=012345',
      { method: 'GET', redirect: 'error' },
    ])
    expect(fetcher.mock.calls[3]?.[1]?.headers).not.toHaveProperty('Authorization')
  })

  it('rejects untrusted responses and never uses a PIN as part of diagnostics', async () => {
    json(code)
    json({ status: 'scaned_but_redirect', redirect_host: 'example.invalid' })
    json({ status: 'confirmed', ilink_bot_id: config.appId, bot_token: config.secret, baseurl: origin + '@example.invalid' })
    json({ status: 'verify_code_blocked' })
    const { ticket } = await beginWechat()
    await expect(pollWechat(ticket, '12&x=1')).rejects.toThrow('wechat_unavailable')
    await expect(pollWechat(ticket)).rejects.toThrow('wechat_unavailable')
    await expect(pollWechat(ticket, '123456')).rejects.toThrow('wechat_unavailable')
    expect(await pollWechat(ticket)).toEqual({ status: 'expired' })
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('limits credential destinations and probes without consuming the inbox', async () => {
    for (const baseUrl of ['http://ilinkai.weixin.qq.com', origin + '.evil.invalid', origin + '/x',
      origin + ':7000', 'https://127.0.0.1', 'https://other.weixin.qq.com']) {
      expect(validWechat({ ...config, baseUrl })).toBe(false)
      await expect(probeWechat({ ...config, baseUrl }, controller.signal)).rejects.toThrow()
    }
    json({ ret: 0 })
    await probeWechat(config, controller.signal)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]).toMatchObject([
      origin + '/ilink/bot/getconfig',
      { method: 'POST', headers: { Authorization: 'Bearer ' + config.secret, AuthorizationType: 'ilink_bot_token' } },
    ])
  })

  it('bounds streamed bytes and rejects malformed or unsuccessful responses without disclosing data', async () => {
    fetcher.mockResolvedValueOnce(new Response(' '.repeat(1024 * 1024) + '{"ret":0}'))
    fetcher.mockResolvedValueOnce(new Response('private details'))
    json({ ret: 0, errcode: -1, errmsg: 'private details' })
    for (let i = 0; i < 3; i++) {
      await expect(probeWechat(config, controller.signal)).rejects.toThrow(/^wechat_unavailable$/)
    }
  })
})

describe('WeChat long polling', () => {
  it('accepts only fresh personal text, preserves 64-bit IDs, and routes each reply with its own context', async () => {
    json({ ret: 0 })
    fetcher.mockImplementationOnce(async () => {
      const msg = {
        message_type: 1, message_state: 2, message_id: 'large-id', from_user_id: config.userId,
        to_user_id: config.appId, context_token: 'context-A', create_time_ms: Date.now(),
        item_list: [{ type: 1, text_item: { text: 'hello' } }],
      }
      const invalid = [
        { message_type: 2 }, { group_id: 'group' }, { message_state: 1 }, { from_user_id: 'another' },
        { create_time_ms: 1 }, { item_list: [{ type: 2 }] }, { context_token: '' }, { to_user_id: 'another' },
      ]
      const msgs = [...invalid.map(fields => ({ ...msg, ...fields })), msg,
        { ...msg, message_id: 'second', context_token: 'context-B' }]
      return new Response(JSON.stringify({ ret: 0, msgs }).replaceAll('"large-id"', '9123456789012345678'))
    })
    json({ ret: 0 })
    json({ ret: 0 })
    json({ ret: 0 })
    json({ ret: 1 })
    const deadline = new AbortController()
    fetcher.mockImplementationOnce(async () => {
      deadline.abort()
      return Response.json({ ret: 0 })
    })
    const messages: IncomingMessage[] = []
    await new Promise<void>(resolve => {
      startWechat({
        signal: controller.signal, config, status: vi.fn(),
        receive: async msg => { messages.push(msg); resolve() },
      })
    })
    expect(messages).toHaveLength(2)
    const [first, second] = messages
    expect(first).toMatchObject({ id: '9123456789012345678', text: 'hello', sender: config.userId, chat: config.userId })
    await second!.reply('ok')
    await first!.reply('🙂'.repeat(4001))
    await expect(second!.reply('failed')).rejects.toThrow()
    await expect(first!.reply('x'.repeat(4001), deadline.signal)).rejects.toThrow()
    controller.abort()
    await expect(first!.reply('late')).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(7)
    const replies = fetcher.mock.calls.slice(2).map(([url, init]) => {
      expect(url).toEqual(origin + '/ilink/bot/sendmessage')
      return JSON.parse(String(init?.body)).msg
    })
    expect(replies.map(msg => msg.context_token)).toEqual(['context-B', 'context-A', 'context-A', 'context-B', 'context-A'])
    expect(replies[2]).toMatchObject({
      message_type: 2, to_user_id: config.userId, item_list: [{ type: 1, text_item: { text: '🙂' } }],
    })
  })

  it('retries transient failures with the last cursor and stops on an expired token', async () => {
    json({ ret: 0 })
    json({ ret: 0, get_updates_buf: 'cursor' })
    json({ ret: 1 })
    json({ ret: 0, get_updates_buf: '' })
    json({ ret: -14 })
    const status = vi.fn()
    startWechat({ signal: controller.signal, config, status, receive: vi.fn() })
    await vi.waitFor(() => expect(status.mock.calls.flat()).toEqual(
      ['connecting', 'connected', 'error', 'connected', 'expired'],
    ), { timeout: 4000 })
    const cursors = fetcher.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)).get_updates_buf)
    expect(cursors).toEqual(['', 'cursor', 'cursor', 'cursor'])
  })

  it('aborts an in-flight poll without restarting or changing status', async () => {
    json({ ret: 0 })
    fetcher.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    const status = vi.fn()
    startWechat({ signal: controller.signal, config, status, receive: vi.fn() })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    controller.abort()
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect(status.mock.calls.flat()).toEqual(['connecting'])
  })
})
