import { botApi } from '../../../lib/botApi'
import type { OverviewResponse } from './overview-model'

export const OVERVIEW_TIMEOUT_MS = 8000

export function overviewErrorText(error: unknown): string {
  if (error instanceof Error && error.name === 'OverviewTimeoutError') return '检查请求超时，请重试。'
  if (error instanceof TypeError) return '无法连接管理服务，请检查服务状态后重试。'
  return error instanceof Error && error.message ? error.message : '检查请求失败，请稍后重试。'
}

export async function readOverview(timeoutMs = OVERVIEW_TIMEOUT_MS): Promise<OverviewResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('检查请求超时')
      error.name = 'OverviewTimeoutError'
      reject(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      botApi<OverviewResponse>('GET', '/overview'),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
