import { createContext, useCallback, useEffect, useState } from 'react'
import { ApiError } from '@/lib/api'
import { employeeCatalog, type DigitalEmployeeAgent, type ModelChoice } from './digitalEmployeeApi'

type CatalogState = {
  key: string
  started: number
  ids?: string[]
  choices?: ModelChoice[]
  fetchedAt?: number
  refreshError?: string
  defaultModel?: string
  skills?: string[]
  thought?: { values: string[]; current: string }
  refreshing?: boolean
  waiting?: boolean
  requiresControlUpdate?: boolean
  compact?: boolean
  error?: string
}

export function catalogKey(agent?: DigitalEmployeeAgent | null, model?: string) {
  if (!agent || agent.shared !== false || agent.description === 'OpenBot' || agent.enabled === false ||
      agent.offline || agent.online === false) return ''
  return JSON.stringify([agent.id, agent.description, agent.defaultModel, agent.defaultThought, model])
}

// 绑定到登录成员的页面，切换同一助手的会话不重新探测，离开页面即丢弃。
export function useEmployeeCatalog(agent?: DigitalEmployeeAgent | null, model?: string, detail = false) {
  const key = catalogKey(agent, model)
  const id = key ? agent?.id : undefined
  const [state, setState] = useState<CatalogState>()
  const [attempt, setAttempt] = useState<{ key: string; force: boolean }>()
  const refresh = useCallback(() => setAttempt({ key, force: true }), [key])
  const directory = ['codex', 'zcode', 'deepseek'].includes(agent?.description ?? '')
  useEffect(() => {
    if (!id) { setState(undefined); return }
    const controller = new AbortController()
    // Time is captured in the effect for the cold-read progress indicator.
    const started = Date.now()
    const force = attempt?.key === key && attempt.force
    let timer: number | undefined
    setState(previous => previous?.key === key && previous.ids?.length
      ? { ...previous, started, refreshing: true, refreshError: undefined }
      : { key, started })
    void employeeCatalog(id, controller.signal, model, ids => {
      if (!controller.signal.aborted) setState(previous => previous?.key === key && previous.choices
        ? { ...previous, waiting: true } : { key, started, ids, waiting: true, refreshing: true })
    }, directory ? { detail, refresh: !!force } : undefined).then(
      data => {
        if (controller.signal.aborted) return
        setState({ key, started, ...data })
        if (directory && !detail) timer = window.setInterval(() => {
          if (!document.hidden) setAttempt({ key, force: false })
        }, 30_000)
      },
      reason => {
        if (controller.signal.aborted) return
        const error = reason instanceof Error ? reason.message : '读取失败'
        const forbidden = reason instanceof ApiError && [401, 403, 404].includes(reason.status)
        setState(previous => !forbidden && previous?.key === key && previous.choices
          ? { ...previous, refreshing: false, waiting: false, refreshError: error }
          : { key, started, error })
      },
    )
    return () => { window.clearInterval(timer); controller.abort() }
  }, [key, id, attempt, model, directory, detail])
  return { state: state?.key === key ? state : undefined, refresh }
}

export const EmployeeCatalogContext = createContext<ReturnType<typeof useEmployeeCatalog> | null>(null)
