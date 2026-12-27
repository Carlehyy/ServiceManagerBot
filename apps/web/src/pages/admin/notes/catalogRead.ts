import { api, ApiError } from '@/lib/api'
import type { NoteRow } from './templates'

type CatalogPage = { notes: NoteRow[]; more: boolean }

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

// 只对目录 GET 补发一次，同一次翻页的筛选条件和偏移量保持不变。
export async function readCatalogPage(params: URLSearchParams, signal: AbortSignal) {
  const url = '/api/notes?' + params
  const read = async () => {
    const result = await api<CatalogPage>('GET', url, undefined, { signal })
    if (!Array.isArray(result?.notes) || typeof result.more !== 'boolean') throw new Error('无效的笔记目录')
    return result
  }
  try {
    return await read()
  } catch (error) {
    const transient =
      error instanceof TypeError || (error instanceof ApiError && [502, 503, 504].includes(error.status))
    if (!transient || signal.aborted) throw error
    await waitForRetry(signal)
    signal.throwIfAborted()
    return read()
  }
}

export function catalogErrorMessage(error: unknown) {
  if (error instanceof ApiError) return `未能加载笔记（HTTP ${error.status}）`
  if (error instanceof TypeError) return '未能加载笔记，请检查网络连接'
  return '未能加载笔记，请稍后重试'
}
