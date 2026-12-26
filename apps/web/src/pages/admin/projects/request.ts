import { api } from '@/lib/api'

// A lost response may follow a committed write. Reuse its receipt for one network retry.
export async function projectRequest<T = unknown>(method: string, url: string, body: unknown) {
  const requestId = crypto.randomUUID?.()
  const send = () => api<T>(method, url, body, { requestId })
  try {
    return await send()
  } catch (error) {
    if (!requestId || !(error instanceof TypeError)) throw error
    return send()
  }
}
