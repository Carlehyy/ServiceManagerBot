import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import {
  hasPolicyChanges,
  normalizeAccessPolicyResp,
  sanitizePolicyForSave,
  validatePolicyDraft,
  withAgentRegistry,
  type AccessPolicy,
  type AccessPolicyResp,
  type AgentRegistryView,
} from './policyFlow'
import { policyReadErrorText, readPolicySnapshot } from './policySnapshot'

/**
 * 权限策略草稿的共享 store：用户配置 / 角色配置 / 助手配置三个页面编辑同一份
 * GET/PUT /api/admin/access-policy 快照。Provider 挂在后台壳子里，页面间切换不丢草稿；
 * 首个策略页被打开时才发起首次读取，退出登录（Provider 卸载）即丢弃。
 * 本文件只含状态机与上下文，不引 UI 组件，避免被主包拖进页面级代码。
 */

export interface PolicyDraftState {
  view: AccessPolicyResp | null
  draft: AccessPolicy | null
  loading: boolean
  loadError: string | null
  saving: boolean
  stale: boolean
  auditKey: number
  update: (fn: (policy: AccessPolicy) => AccessPolicy) => void
  load: () => Promise<void>
  save: () => Promise<void>
  refreshAudit: () => void
  syncRegistry: (registry: AgentRegistryView) => void
}

const PolicyDraftContext = createContext<PolicyDraftState | null>(null)

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function PolicyDraftProvider({ active, children }: { active: boolean; children: ReactNode }) {
  const [view, setView] = useState<AccessPolicyResp | null>(null)
  const [draft, setDraft] = useState<AccessPolicy | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [stale, setStale] = useState(false)
  const [auditKey, setAuditKey] = useState(0)
  const loadStarted = useRef(false)
  const refreshAudit = useCallback(() => setAuditKey(key => key + 1), [])

  const acceptSnapshot = useCallback((next: AccessPolicyResp) => {
    setView(next)
    setDraft(next.policy)
    setStale(false)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      acceptSnapshot(await readPolicySnapshot(() => botApi('GET', '/access-policy')))
    } catch (error) {
      setLoadError(policyReadErrorText(error))
    } finally {
      setLoading(false)
    }
  }, [acceptSnapshot])

  // 首个策略页被打开时才读取；未打开策略页不请求。
  useEffect(() => {
    if (!active || loadStarted.current) return
    loadStarted.current = true
    void load()
  }, [active, load])

  const update = useCallback((fn: (policy: AccessPolicy) => AccessPolicy) => {
    setDraft(previous => previous ? fn(previous) : previous)
  }, [])

  const save = useCallback(async () => {
    if (!view || !draft) return
    const dirty = hasPolicyChanges(draft, view.policy)
    const errors = validatePolicyDraft(draft, view)
    if (!dirty || loading || saving || stale || loadError || errors.length > 0) return
    const policy = sanitizePolicyForSave(draft)
    setSaving(true)
    try {
      acceptSnapshot(normalizeAccessPolicyResp(await botApi('PUT', '/access-policy', { policy, revision: view.revision })))
      toast.success('权限策略已保存')
      refreshAudit()
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setStale(true)
        // 保留原草稿，仅刷新用于展示已保存权限的视图。
        try {
          setView(normalizeAccessPolicyResp(await botApi('GET', '/access-policy')))
        } catch { /* 保持冲突状态，待显式重新加载。 */ }
        toast.error('权限策略已被其他会话更新，当前草稿已停止保存')
      } else {
        toast.error(errorText(error, '权限策略保存失败'))
        // ACP 登记文件独立于策略，可能在编辑期间变化。保存被拒且草稿里有助手绑定时只刷新登记表
        // （已保存策略、版本、候选人与草稿都不动），让已绑定但未登记的助手就地显示为可解除的问题，不必放弃草稿重载。
        if (error instanceof ApiError && error.status === 400 && Object.values(draft.roles).some(role => role.agentId)) {
          try {
            const fresh = await readPolicySnapshot(() => botApi('GET', '/access-policy'))
            setView(current => (current ? withAgentRegistry(current, fresh) : current))
          } catch { /* 登记表刷新失败时保持原快照，服务端返回的拒绝原因已在提示里。 */ }
        }
      }
    } finally {
      setSaving(false)
    }
  }, [view, draft, loading, saving, stale, loadError, acceptSnapshot, refreshAudit])

  // 助手和主机独立保存。仅合入新的登记列表，不替换权限策略版本和跨页草稿。
  const syncRegistry = useCallback((registry: AgentRegistryView) => {
    setView(current => current ? withAgentRegistry(current, registry) : current)
  }, [])

  const value = useMemo<PolicyDraftState>(() => ({
    view, draft, loading, loadError, saving, stale, auditKey, update, load, save, refreshAudit, syncRegistry,
  }), [view, draft, loading, loadError, saving, stale, auditKey, update, load, save, refreshAudit, syncRegistry])

  return <PolicyDraftContext.Provider value={value}>{children}</PolicyDraftContext.Provider>
}

export function usePolicyDraft(): PolicyDraftState {
  const value = useContext(PolicyDraftContext)
  if (!value) throw new Error('usePolicyDraft 必须在 PolicyDraftProvider 内使用')
  return value
}
