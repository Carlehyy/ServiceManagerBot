import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { MEDIA_PATH } from './postsApi'
import {
  checkMediaFile, formatMB, kindOfMedia, mediaProblemMessage, POST_MEDIA_ACCEPT, POST_MEDIA_LIMITS, probePlayable, UNPLAYABLE_MESSAGE,
  UNSUPPORTED_FILE_MESSAGE, uploadErrorOf, uploadMedia,
} from './postUpload'

const MiB = 1024 * 1024
const fileOf = (name: string, type: string, size = 10) => ({ name, type, size })

afterEach(() => vi.unstubAllGlobals())

describe('上传前的本地检查', () => {
  it('按 MIME 判断媒体种类；类型为空或很泛时看扩展名；不认识的不收', () => {
    expect(kindOfMedia(fileOf('a.png', 'image/png'))).toBe('image')
    expect(kindOfMedia(fileOf('a.mp3', 'audio/mpeg'))).toBe('audio')
    expect(kindOfMedia(fileOf('a.mp4', 'video/mp4'))).toBe('video')
    expect(kindOfMedia(fileOf('a.JPG', 'application/octet-stream'))).toBe('image')
    expect(kindOfMedia(fileOf('录音.M4A', ''))).toBe('audio')
    expect(kindOfMedia(fileOf('a.webm', ''))).toBe('video')
    expect(kindOfMedia(fileOf('a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'))).toBeNull()
    expect(kindOfMedia(fileOf('a.exe', 'application/x-msdownload'))).toBeNull()
    expect(kindOfMedia(fileOf('a.svg', 'image/svg+xml'))).toBeNull()
    expect(kindOfMedia(fileOf('a.mov', 'video/quicktime'))).toBeNull()
    expect(kindOfMedia(fileOf('noext', ''))).toBeNull()
  })

  it('空文件、超过上限的在本地就拦下，正好到上限放行；上限与服务端默认值一致', () => {
    expect(POST_MEDIA_LIMITS).toEqual({ image: 10 * MiB, audio: 50 * MiB, video: 200 * MiB })
    expect(checkMediaFile(fileOf('a.png', 'image/png', 0), 'image')).toEqual({ ok: false, problem: 'empty' })
    expect(checkMediaFile(fileOf('a.png', 'image/png', 10 * MiB), 'image')).toEqual({ ok: true })
    expect(checkMediaFile(fileOf('a.png', 'image/png', 10 * MiB + 1), 'image')).toEqual({ ok: false, problem: 'too_large' })
    expect(checkMediaFile(fileOf('a.mp4', 'video/mp4', 200 * MiB), 'video')).toEqual({ ok: true })
    expect(checkMediaFile(fileOf('a.mp3', 'audio/mpeg', 50 * MiB + 1), 'audio')).toEqual({ ok: false, problem: 'too_large' })
  })

  it('提示说清楚差什么、上限多少、这个文件多大', () => {
    expect(mediaProblemMessage('empty', 'image')).toBe('文件是空的，换一个文件试试')
    expect(mediaProblemMessage('too_large', 'video', fileOf('a.mp4', 'video/mp4', 234.5 * MiB))).toBe('视频最大 200 MB，这个文件有 235 MB')
    expect(mediaProblemMessage('too_large', 'audio', fileOf('a.mp3', 'audio/mpeg', 52.34 * MiB))).toBe('音频最大 50 MB，这个文件有 52.3 MB')
    expect(mediaProblemMessage('too_large', 'image')).toBe('图片最大 10 MB')
    expect(mediaProblemMessage('unsupported', 'audio')).toBe('不支持的音频格式，支持 MP3、M4A、WAV、OGG')
    expect(UNSUPPORTED_FILE_MESSAGE).toBe('不支持这个文件类型：可以插入图片、音频或视频')
    expect(UNPLAYABLE_MESSAGE.video).toContain('MP4')
  })

  it('文件大小文本：不足 100 MB 保留一位小数，再大取整', () => {
    expect(formatMB(1.5 * MiB)).toBe('1.5')
    expect(formatMB(10 * MiB)).toBe('10.0')
    expect(formatMB(100 * MiB)).toBe('100')
    expect(formatMB(2048 * MiB)).toBe('2048')
  })

  it('文件选择框的 accept 同时写了 MIME 与扩展名', () => {
    for (const kind of ['image', 'audio', 'video'] as const) {
      expect(POST_MEDIA_ACCEPT[kind]).toMatch(/[\w/]+[\w+.-]+,/)
      expect(POST_MEDIA_ACCEPT[kind]).toContain('.')
    }
    expect(POST_MEDIA_ACCEPT.video).not.toContain('mov')
  })
})

describe('可播放性预检', () => {
  it('读到元数据是 ok；明确报错是 unsupported；都收成结果后不再重复结算并释放对象地址', async () => {
    const elements: Array<{ onloadedmetadata: null | (() => void), onerror: null | (() => void), src: string, preload: string, load: () => void, removeAttribute: (name: string) => void }> = []
    const created: string[] = []
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        created.push(tag)
        const element = { onloadedmetadata: null, onerror: null, src: '', preload: '', load: vi.fn(), removeAttribute: vi.fn() }
        elements.push(element)
        return element
      },
    })
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() })

    const first = probePlayable(new Blob(['x']), 'video')
    elements[0]?.onloadedmetadata?.()
    expect(await first).toBe('ok')

    const second = probePlayable(new Blob(['x']), 'audio')
    elements[1]?.onerror?.()
    elements[1]?.onloadedmetadata?.()
    expect(await second).toBe('unsupported')
    expect(created).toEqual(['video', 'audio'])
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
  })
})

describe('上传请求', () => {
  class FakeXHR {
    static last: FakeXHR
    upload = { onprogress: null as null | ((event: { lengthComputable: boolean, loaded: number, total: number }) => void) }
    onerror: null | (() => void) = null
    onabort: null | (() => void) = null
    onload: null | (() => void) = null
    status = 0
    response: unknown = null
    open = vi.fn()
    setRequestHeader = vi.fn()
    send = vi.fn()
    abort = vi.fn(() => { this.onabort?.() })
    constructor() { FakeXHR.last = this }
  }
  const install = () => { vi.stubGlobal('XMLHttpRequest', FakeXHR); return FakeXHR }

  it('把文件原样作为请求体发给上传接口，类型固定声明为二进制流；进度按字节回调', async () => {
    const XHR = install()
    const onProgress = vi.fn()
    const file = new Blob(['hello'], { type: 'image/png' })
    const handle = uploadMedia(file, 'image', onProgress)
    const xhr = XHR.last
    expect(xhr.open).toHaveBeenCalledWith('POST', `${MEDIA_PATH}?kind=image`)
    expect(xhr.setRequestHeader).toHaveBeenCalledWith('content-type', 'application/octet-stream')
    expect(xhr.send).toHaveBeenCalledWith(file)

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 200 })
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 99, total: 0 })
    expect(onProgress).toHaveBeenCalledTimes(1)
    expect(onProgress).toHaveBeenCalledWith({ loaded: 50, total: 200 })

    xhr.status = 200
    xhr.response = { ok: true, media: { id: '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e', src: '/api/community/media/3f/3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e.png', mime: 'image/png', size: 5 } }
    xhr.onload?.()
    await expect(handle.promise).resolves.toEqual({ id: '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e', src: '/api/community/media/3f/3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e.png', mime: 'image/png', size: 5 })
  })

  it('服务端拒绝时保留状态码与业务 code，文案用服务端给的', async () => {
    const XHR = install()
    const handle = uploadMedia(new Blob(['x']), 'video', vi.fn())
    XHR.last.status = 413
    XHR.last.response = { ok: false, code: 'media_too_large', error: '视频超过 200 MB 上限' }
    XHR.last.onload?.()
    const failure = await handle.promise.catch((reason: unknown) => reason)
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({ status: 413, code: 'media_too_large', message: '视频超过 200 MB 上限' })
  })

  it('网络中断与主动中止各有自己的 code', async () => {
    const XHR = install()
    const network = uploadMedia(new Blob(['x']), 'image', vi.fn())
    XHR.last.onerror?.()
    await expect(network.promise).rejects.toMatchObject({ code: 'network_error', status: 0 })

    const aborted = uploadMedia(new Blob(['x']), 'image', vi.fn())
    aborted.abort()
    expect(XHR.last.send).toHaveBeenCalledTimes(1)
    await expect(aborted.promise).rejects.toMatchObject({ code: 'aborted' })
  })

  it('响应不是 JSON 或缺字段时给出带状态码的兜底文案', () => {
    expect(uploadErrorOf(503, null)).toMatchObject({ status: 503, message: '上传失败（HTTP 503）' })
    expect(uploadErrorOf(500, 'plain text')).toMatchObject({ status: 500, message: '上传失败（HTTP 500）' })
    expect(uploadErrorOf(429, { error: '上传过于频繁，请稍后再试', code: 'rate_limited' })).toMatchObject({ status: 429, code: 'rate_limited', message: '上传过于频繁，请稍后再试' })
    expect(uploadErrorOf(401, { code: 'x' })).toMatchObject({ message: '上传失败（HTTP 401）' })
  })
})
