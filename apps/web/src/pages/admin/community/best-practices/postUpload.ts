/**
 * 媒体上传：类型与大小的前置检查、带进度的流式上传、音视频可播放性预检。
 *
 * - 上传把文件原样作为请求体发给服务端（一次一个文件），服务端边读边写盘；
 *   进度来自 XHR 的 upload 事件，可随时中止。
 * - 上限与服务端默认值一致（服务端可用环境变量调高，这里只用来提前给出提示，最终以服务端为准）。
 * - 音视频上传前先让浏览器读一下元数据：浏览器放不了的编码（比如手机拍的 HEVC）就不浪费时间上传，
 *   直接提示换成 MP4（H.264）或 WebM。预检超时不拦截，交给上传后的播放器处理。
 */
import { ApiError } from '@/lib/api'
import { MEDIA_PATH } from './postsApi'
import type { MediaKind } from './postDoc'

const MiB = 1024 * 1024

/** 各类媒体的默认单文件上限（与服务端 COMMUNITY_DEFAULT_LIMITS 一致）。 */
export const POST_MEDIA_LIMITS: Record<MediaKind, number> = {
  image: 10 * MiB,
  audio: 50 * MiB,
  video: 200 * MiB,
}

/** 文件选择框的 accept：按类型与扩展名两路放行，没有 MIME 类型的文件也能按扩展名选中。 */
export const POST_MEDIA_ACCEPT: Record<MediaKind, string> = {
  image: 'image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif',
  audio: 'audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,audio/x-wav,audio/ogg,.mp3,.m4a,.wav,.ogg',
  video: 'video/mp4,video/webm,.mp4,.webm,.m4v',
}

const MIME_KIND: Record<string, MediaKind> = {
  'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'audio/mpeg': 'audio', 'audio/mp3': 'audio', 'audio/mp4': 'audio', 'audio/x-m4a': 'audio', 'audio/wav': 'audio', 'audio/x-wav': 'audio', 'audio/ogg': 'audio',
  'video/mp4': 'video', 'video/webm': 'video', 'video/x-m4v': 'video',
}

const EXTENSION_KIND: Record<string, MediaKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
  mp3: 'audio', m4a: 'audio', wav: 'audio', ogg: 'audio',
  mp4: 'video', webm: 'video', m4v: 'video',
}

/** 按文件类型判断媒体种类：先看 MIME，类型为空或很泛（如 application/octet-stream）时看扩展名。 */
export function kindOfMedia(file: { type: string, name: string }): MediaKind | null {
  const byMime = MIME_KIND[file.type.toLowerCase()]
  if (byMime) return byMime
  const dot = file.name.lastIndexOf('.')
  const extension = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : ''
  return EXTENSION_KIND[extension] ?? null
}

export type MediaFileProblem = 'empty' | 'too_large' | 'unsupported'

export interface MediaFileLike { type: string, name: string, size: number }

/** 上传前的本地检查：空文件、超过上限。文件内容的真实类型由服务端按文件头判定。 */
export function checkMediaFile(file: MediaFileLike, kind: MediaKind): { ok: true } | { ok: false, problem: MediaFileProblem } {
  if (file.size <= 0) return { ok: false, problem: 'empty' }
  if (file.size > POST_MEDIA_LIMITS[kind]) return { ok: false, problem: 'too_large' }
  return { ok: true }
}

const KIND_LABEL: Record<MediaKind, string> = { image: '图片', audio: '音频', video: '视频' }
const KIND_ACCEPT: Record<MediaKind, string> = {
  image: 'PNG、JPEG、WebP、GIF',
  audio: 'MP3、M4A、WAV、OGG',
  video: 'MP4 和 WebM',
}

/** 文件大小的 MB 文本：不足 100 MB 保留一位小数，再大取整。 */
export function formatMB(bytes: number): string {
  return (bytes / MiB).toFixed(bytes >= 100 * MiB ? 0 : 1)
}

export function mediaProblemMessage(problem: MediaFileProblem, kind: MediaKind, file?: MediaFileLike): string {
  if (problem === 'empty') return '文件是空的，换一个文件试试'
  if (problem === 'too_large') {
    const size = file ? `，这个文件有 ${formatMB(file.size)} MB` : ''
    return `${KIND_LABEL[kind]}最大 ${Math.round(POST_MEDIA_LIMITS[kind] / MiB)} MB${size}`
  }
  return `不支持的${KIND_LABEL[kind]}格式，支持 ${KIND_ACCEPT[kind]}`
}

/** 浏览器读不出元数据时给作者的话：换格式比排查编码更可行。 */
export const UNPLAYABLE_MESSAGE: Record<'audio' | 'video', string> = {
  audio: '浏览器放不了这段音频，请换成 MP3、M4A、WAV 或 OGG',
  video: '浏览器放不了这个视频，请换成 MP4（H.264）或 WebM',
}

export const UNSUPPORTED_FILE_MESSAGE = '不支持这个文件类型：可以插入图片、音频或视频'
const PROBE_TIMEOUT_MS = 15_000

/**
 * 音视频可播放性预检：让浏览器读一下元数据。读得到是 ok，明确报错是 unsupported，
 * 15 秒内没有结论是 unknown（不拦截，交给播放器）。
 */
export function probePlayable(file: Blob, kind: 'audio' | 'video'): Promise<'ok' | 'unsupported' | 'unknown'> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file)
    const element = document.createElement(kind)
    let settled = false
    const finish = (result: 'ok' | 'unsupported' | 'unknown') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      element.removeAttribute('src')
      element.load()
      URL.revokeObjectURL(url)
      resolve(result)
    }
    const timer = setTimeout(() => finish('unknown'), PROBE_TIMEOUT_MS)
    element.preload = 'metadata'
    element.onloadedmetadata = () => finish('ok')
    element.onerror = () => finish('unsupported')
    element.src = url
  })
}

export interface UploadProgress { loaded: number, total: number }

export interface UploadHandle {
  promise: Promise<{ src: string, id: string, mime: string, size: number }>
  abort: () => void
}

/** 把 XHR 的失败换成统一的 ApiError：状态码与业务 code 都保留，界面按 code 分流。 */
export function uploadErrorOf(status: number, body: unknown): ApiError {
  const data = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
  const code = typeof data.code === 'string' ? data.code : undefined
  return new ApiError(typeof data.error === 'string' && data.error ? data.error : `上传失败（HTTP ${status}）`, status, code)
}

/**
 * 上传一个媒体文件。请求体就是文件字节，进度按字节回调。
 * 只能用在浏览器里；中止后 promise 以 code=aborted 拒绝，调用方不必提示。
 */
export function uploadMedia(file: Blob, kind: MediaKind | 'attachment', onProgress: (progress: UploadProgress) => void): UploadHandle {
  const xhr = new XMLHttpRequest()
  const promise = new Promise<{ src: string, id: string, mime: string, size: number }>((resolve, reject) => {
    xhr.open('POST', `${MEDIA_PATH}?kind=${kind}`)
    // 固定声明为二进制流：真实类型由服务端按文件头判定，这里说什么都不算数。
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    if (kind === 'attachment' && file instanceof File) xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name))
    xhr.responseType = 'json'
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) onProgress({ loaded: event.loaded, total: event.total })
    }
    xhr.onerror = () => reject(new ApiError('网络连接中断，请重试', 0, 'network_error'))
    xhr.onabort = () => reject(new ApiError('已取消', 0, 'aborted'))
    xhr.onload = () => {
      const data = xhr.response as Record<string, unknown> | null
      if (xhr.status >= 200 && xhr.status < 300 && data && data.ok === true && typeof data.media === 'object' && data.media !== null) {
        const media = data.media as Record<string, unknown>
        if (typeof media.src === 'string' && typeof media.id === 'string') {
          resolve({ src: media.src, id: media.id, mime: String(media.mime ?? ''), size: Number(media.size ?? file.size) })
          return
        }
      }
      reject(uploadErrorOf(xhr.status, data))
    }
    xhr.send(file)
  })
  return { promise, abort: () => xhr.abort() }
}
