import { useEffect, useState } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import { api, ApiError } from '@/lib/api'
export type {
  Article,
  Settings,
  Source,
  Dashboard,
  Content,
  PreviewMedia,
  NewsPage,
  Details,
  Analysis,
} from '../../../../../../smbot/src/topics/types'

export function time(at: number) {
  return at
    ? new Date(at).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '暂无更新'
}
export function reason(e: unknown) {
  return e instanceof ApiError ? e.message : '暂时无法连接，请稍后重试'
}
export function useNews<T>(url: string, keep = false) {
  const [version, refresh] = useState(0)
  const [state, set] = useState<{ url: string; data?: T; error?: string }>({ url })
  useEffect(() => {
    const ctl = new AbortController()
    api<T>('GET', url, undefined, { signal: ctl.signal })
      .then((data) => {
        if (!ctl.signal.aborted) set({ url, data })
      })
      .catch((e) => {
        if (!ctl.signal.aborted) set({ url, error: reason(e) })
      })
    return () => ctl.abort()
  }, [url, version])
  return { ...(url === state.url || keep ? state : {}), refresh: () => refresh((n) => n + 1) }
}
export function Choice({
  label,
  value,
  options,
  change,
  position,
}: {
  label: string
  value: string
  options: [string, string][]
  change: (v: string) => void
  position?: 'item-aligned' | 'popper'
}) {
  return (
    <Select value={value || ' '} onValueChange={(v) => change(v === ' ' ? '' : v)}>
      <SelectTrigger aria-label={label} className="w-full min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position={position} align={position === 'popper' ? 'end' : undefined}>
        {options.map(([id, name]) => (
          <SelectItem key={id} value={id || ' '}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
export function Paging({
  page,
  size,
  total,
  change,
}: {
  page: number
  size: number
  total: number
  change: (v: number) => void
}) {
  if (total <= size && page === 1) return null
  return (
    <div className="flex items-center justify-end gap-2">
      <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => change(page - 1)}>
        上一页
      </Button>
      <span className="text-sm tabular-nums">
        {page} / {Math.max(1, Math.ceil(total / size))}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={page * size >= total}
        onClick={() => change(page + 1)}
      >
        下一页
      </Button>
    </div>
  )
}
