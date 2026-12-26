import { api, ApiError } from '@/lib/api'
import { validHistory, type HistoryData, type HistoryKind } from './operationsHistory'

const endpoints = { hosts: '/api/admin/acp/host-history', channels: '/api/admin/channels/history' }

function retryDelay(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    signal.addEventListener('abort', finish)
  })
}

// 每次轮询独立计时，兼容没有 AbortSignal.any 的浏览器。切换资源或退出后取消请求和补试。
export async function readHistory(kind: HistoryKind, signal: AbortSignal) {
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort)
    const timer = setTimeout(abort, 15_000)
    try {
      const data = await api<HistoryData>('GET', endpoints[kind], undefined, { signal: controller.signal })
      if (signal.aborted) return
      if (!validHistory(kind, data)) return { error: '历史统计数据异常', transient: false }
      return { data, updated: new Date().toLocaleTimeString('zh-CN', { hour12: false }) }
    } catch (err) {
      if (signal.aborted) return
      const status = err instanceof ApiError ? err.status : 0
      if (status && status < 500 && status !== 408) {
        const error = status === 403 ? '无权查看历史统计' : status === 401 ? '登录已失效'
          : status === 409 ? '工作区已变化，请刷新页面' : '历史统计请求失败'
        return { error, transient: false }
      }
      if (attempt) {
        const error = controller.signal.aborted || status === 408 ? '历史统计请求超时'
          : status ? '统计服务暂不可用' : '无法连接统计服务'
        return { error, transient: true }
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    await retryDelay(signal)
  }
}
