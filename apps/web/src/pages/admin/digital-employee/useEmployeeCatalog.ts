import { createContext, useCallback, useEffect, useState } from 'react'
import { employeeCatalog, type DigitalEmployeeAgent } from './digitalEmployeeApi'

type CatalogState = {
  key: string
  started: number
  ids?: string[]
  defaultModel?: string
  skills?: string[]
  thought?: { values: string[]; current: string }
  refreshing?: boolean
  requiresControlUpdate?: boolean
  compact?: boolean
  error?: string
}

export function catalogKey(agent?: DigitalEmployeeAgent | null, model?: string) {
  if (!agent || agent.shared !== false || agent.description === 'OpenBot' || agent.enabled === false ||
      agent.offline || agent.online === false) return ''
  return JSON.stringify([agent.id, agent.description, agent.defaultModel, model])
}

// 绑定到登录成员的页面，切换同一助手的会话不重新探测，离开页面即丢弃。
export function useEmployeeCatalog(agent?: DigitalEmployeeAgent | null, model?: string) {
  const key = catalogKey(agent, model)
  const id = key ? agent?.id : undefined
  const [state, setState] = useState<CatalogState>()
  const [attempt, setAttempt] = useState(0)
  const refresh = useCallback(() => setAttempt(value => value + 1), [])
  useEffect(() => {
    if (!id) { setState(undefined); return }
    let current = true
    const controller = new AbortController()
    // 与菜单显示的等待时间和缓存过期时间使用同一个时钟。
    const started = Date.now()
    const timeout = window.setTimeout(() => controller.abort(), 30000)
    // 到期后只保留模型清单，档位等待本次探测结果。
    setState(previous => previous?.key === key && previous.ids?.length
      ? { ...previous, started, thought: undefined, refreshing: true }
      : { key, started })
    void employeeCatalog(id, controller.signal, model).then(
      data => { if (current) setState({ key, started, ...data }) },
      reason => {
        if (!current) return
        const error = controller.signal.aborted ? '读取超时' : reason instanceof Error ? reason.message : '读取失败'
        setState({ key, started, error })
      },
    ).finally(() => clearTimeout(timeout))
    return () => { current = false; clearTimeout(timeout); controller.abort() }
  }, [key, id, attempt, model])
  return { state: state?.key === key ? state : undefined, refresh }
}

export const EmployeeCatalogContext = createContext<ReturnType<typeof useEmployeeCatalog> | null>(null)
