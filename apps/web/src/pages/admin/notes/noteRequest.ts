import { api, ApiError } from '@/lib/api'
import { requestId } from '@/lib/request-id'
import type { NoteAttempt, NoteOperation } from '../../../../../smbot/src/admin/note-contract'

const methods = { catalog: 'GET', archive: 'GET', detail: 'GET', save: 'PUT', metadata: 'PATCH', delete: 'DELETE' }
const traces = new WeakMap<Error, string>()

export function noteTrace(error: unknown) {
  return error instanceof Error ? traces.get(error) : undefined
}

async function report(trace: string, operation: NoteOperation, attempts: NoteAttempt[]) {
  try {
    const event = { trace, operation, online: globalThis.navigator?.onLine !== false, attempts }
    console.warn('[notes]', JSON.stringify(event))
    // 不经过 api()，避免诊断失败触发二次登录跳转或覆盖原错误。
    await fetch('/api/notes/diagnostics', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
      redirect: 'error',
      referrerPolicy: 'origin',
    })
  } catch {
    // 离线时只保留控制台记录，诊断失败不改变原请求的结果。
  }
}

function waitForRetry(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const cancel = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, 400)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function noteRequest<T>(
  operation: NoteOperation,
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  valid?: (value: T) => boolean,
): Promise<T> {
  const trace = requestId().replaceAll('-', '').slice(-16)
  const attempts: NoteAttempt[] = []
  const catalog = operation === 'catalog' || operation === 'archive'
  for (;;) {
    signal?.throwIfAborted()
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    let invalid = false
    try {
      const value = await api<T>(methods[operation], url, body, {
        signal,
        clientTrace: trace + '.' + (attempts.length + 1),
      })
      if (valid && !valid(value)) {
        invalid = true
        throw new Error('无效的笔记响应')
      }
      if (attempts.length && !signal?.aborted)
        void report(trace, operation, [...attempts, { result: 'ok', ms: elapsed() }])
      return value
    } catch (error) {
      if (signal?.aborted) throw error
      const status = error instanceof ApiError ? error.status : undefined
      const result = status
        ? 'http'
        : invalid
          ? 'invalid_response'
          : error instanceof TypeError
            ? 'network'
            : 'unexpected'
      attempts.push({ result, status, ms: elapsed() })
      // 仅目录读取可以重试，任何写操作都不能因诊断而重放。
      if (
        catalog &&
        signal &&
        attempts.length === 1 &&
        (result === 'network' || status === 502 || status === 503 || status === 504)
      ) {
        await waitForRetry(signal)
        continue
      }
      if (error instanceof Error) traces.set(error, trace)
      void report(trace, operation, attempts)
      throw error
    }
  }
}
