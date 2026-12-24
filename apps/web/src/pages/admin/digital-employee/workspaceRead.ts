import { ApiError } from '@/lib/api'

function pause(signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const cancel = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel)
      resolve()
    }, 400)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

// 只用于工作空间 GET。上传、发送消息和权限错误均不重放。
export async function workspaceRead(url: string, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await pause(signal)
    signal?.throwIfAborted()
    let response: Response
    try {
      response = await fetch(url, { signal })
    } catch (error) {
      if (signal?.aborted || !(error instanceof TypeError)) throw error
      continue
    }
    if (response.ok) return response
    if ([502, 503, 504].includes(response.status)) {
      await response.body?.cancel().catch(() => {})
      continue
    }
    if (response.status === 401) window.dispatchEvent(new Event('smbot:unauthorized'))
    const data = await response.json().catch(() => null)
    throw new ApiError(data?.error ?? '工作空间读取失败', response.status)
  }
  throw Error('工作空间连接暂时不可用，请稍后重试')
}

/** One outstanding read per expanded directory. The caller handles failures in its own row. */
export function pollDirectory(read: (signal: AbortSignal) => Promise<void>, failed: (error: unknown) => void) {
  const controller = new AbortController()
  const { signal } = controller
  let timer: ReturnType<typeof setTimeout> | undefined
  const poll = async () => {
    if (document.hidden || signal.aborted) return
    try { await read(signal) }
    catch (error) { if (!signal.aborted) failed(error) }
    if (!signal.aborted) timer = setTimeout(poll, 15000)
  }
  void poll()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}
