import { noteRequest } from './noteRequest'
import { ApiError } from '@/lib/api'
import type { NoteRow } from './templates'

type CatalogPage = { notes: NoteRow[]; more: boolean }

export function readCatalogPage(params: URLSearchParams, signal: AbortSignal) {
  return noteRequest<CatalogPage>(
    params.get('archived') === 'true' ? 'archive' : 'catalog',
    '/api/notes?' + params,
    undefined,
    signal,
    (result) => Array.isArray(result?.notes) && typeof result.more === 'boolean',
  )
}

export function catalogErrorMessage(error: unknown) {
  if (error instanceof ApiError) return `未能加载笔记（HTTP ${error.status}）`
  if (error instanceof TypeError) return '未能加载笔记，请检查网络连接'
  return '未能加载笔记，请稍后重试'
}
