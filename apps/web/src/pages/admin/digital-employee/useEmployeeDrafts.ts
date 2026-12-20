import { useCallback, useRef, useState } from 'react'
import { employeeDraftsKey, parseEmployeeDrafts, serializeEmployeeDrafts } from './digitalEmployeeController'

/**
 * 输入框草稿与排队消息：键见 employeeDraftKey / employeeQueueKey。
 * 页面按用户名各自挂载，所以这里只在挂载时读一次、之后每次改动写回 sessionStorage。
 */
export function useEmployeeDrafts(username: string) {
  const storageKey = employeeDraftsKey(username)
  const [drafts, setDraftsState] = useState<Record<string, string>>(() => readDrafts(storageKey))
  const draftsRef = useRef(drafts)
  const updateDrafts = useCallback((update: (current: Record<string, string>) => Record<string, string>) => {
    const next = update(draftsRef.current)
    draftsRef.current = next
    setDraftsState(next)
    writeDrafts(storageKey, next)
    return next
  }, [storageKey])
  const updateDraft = useCallback((key: string, value: string) => {
    updateDrafts(current => (current[key] === value ? current : { ...current, [key]: value }))
  }, [updateDrafts])
  return { drafts, draftsRef, updateDrafts, updateDraft }
}

function readDrafts(storageKey: string): Record<string, string> {
  try { return parseEmployeeDrafts(window.sessionStorage.getItem(storageKey)) } catch { return {} }
}

function writeDrafts(storageKey: string, drafts: Record<string, string>): void {
  try {
    const serialized = serializeEmployeeDrafts(drafts)
    if (serialized === null) window.sessionStorage.removeItem(storageKey)
    else window.sessionStorage.setItem(storageKey, serialized)
  } catch { /* 隐私模式或配额不足：草稿只在本次页面里保留 */ }
}
