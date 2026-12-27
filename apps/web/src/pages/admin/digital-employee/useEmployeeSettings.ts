import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import {
  profileFormError, profileFormFrom, putWelinkIdentity, putWorkspace, sanitizeProfile,
  welinkCredentialsError, welinkCredentialsValue, type AcpProfile, type AcpWorkspaceView, type ProfileFormState,
} from '../users/acpWorkspace'
import { useDraftExit } from '../users/DraftExit'
import { updateAvatar, type AvatarDraft } from './EmployeeAvatar'
import type { DigitalEmployeeAgent } from './digitalEmployeeApi'

export interface SettingsDraft {
  form: ProfileFormState
  avatar?: AvatarDraft
  ak: string
  sk: string
}

function initialDraft(profile: AcpProfile): SettingsDraft {
  return { form: profileFormFrom(profile), ak: '', sk: '' }
}

type AgentRef = Pick<DigitalEmployeeAgent, 'id' | 'shared' | 'description'>

export function ownedProfile(agent: AgentRef, workspace: AcpWorkspaceView) {
  const profile = workspace.profiles.find(item => item.id === agent.id)
  if (agent.shared !== false || !profile || agent.description === 'OpenBot' || profile.preset !== agent.description ||
      workspace.sharedProfiles?.some(item => item.id === agent.id)) throw Error('助手配置已变更，请刷新名册后重试')
  return profile
}

export async function readSettings(agent: AgentRef) {
  if (agent.shared !== false || agent.description === 'OpenBot') throw Error('仅助手所有者可编辑配置')
  const workspace = await botApi<AcpWorkspaceView>('GET', '/acp/workspace')
  if (workspace.status !== 'ready' || workspace.agentRegistryStatus === 'invalid' || !workspace.revision ||
      !workspace.agents.some(item => item.id === agent.id)) throw Error('无法读取助手配置，请刷新后重试')
  const profile = ownedProfile(agent, workspace)
  return { workspace, profile, draft: initialDraft(profile) }
}

function changed(profile: AcpProfile, form: ProfileFormState) {
  const original = profileFormFrom(profile)
  return (Object.keys(original) as (keyof ProfileFormState)[]).some(key => original[key] !== form[key])
}

type Editor = Awaited<ReturnType<typeof readSettings>>

export async function persistSettings(agent: DigitalEmployeeAgent, { workspace, draft }: Editor) {
  const profile = ownedProfile(agent, workspace)
  const { form, ak, sk, avatar } = draft
  const credentials = welinkCredentialsValue(ak, sk)
  const updateProfile = changed(profile, form) || !!credentials
  if (form.id !== agent.id) throw Error('助手已切换，请刷新后重试')
  if (updateProfile) {
    const error = profileFormError(form, workspace, agent.id) || welinkCredentialsError(ak, sk)
    if (error) throw Error(error)
    const next = sanitizeProfile(form)
    if (credentials) {
      if (profile.welinkConfigured === null) throw Error('无法读取 WeLink 身份，请稍后重试')
      await putWelinkIdentity(workspace, agent.id, next, credentials.ak, credentials.sk)
    } else {
      await putWorkspace(workspace, workspace.hosts, workspace.profiles.map(item => item.id === agent.id ? next : item))
    }
  }
  if (avatar) {
    try { await updateAvatar(agent.id, avatar) }
    catch {
      if (!updateProfile) throw Error('头像未更新，请重试')
      return 'partial'
    }
  }
  return 'success'
}

// 编辑状态归页面所有，跨桌面侧栏和窄屏抽屉切换时保留，凭据不写入浏览器存储。
export function useEmployeeSettings(agent: DigitalEmployeeAgent | undefined, active: boolean, reload: () => void) {
  const [editor, setEditor] = useState<Editor>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const lock = useRef(false)
  const id = active ? agent?.id : undefined
  const preset = agent?.description
  const shared = agent?.shared
  useEffect(() => {
    setEditor(undefined)
    setError('')
    if (!id) return
    let current = true
    void readSettings({ id, description: preset, shared }).then(
      result => { if (current) setEditor(result) },
      reason => { if (current) setError(reason instanceof Error ? reason.message : '读取助手配置失败') },
    )
    return () => { current = false }
  }, [id, preset, shared, attempt])
  const current = editor && editor.profile.id === id && editor.profile.preset === preset ? editor : undefined
  const draft = current?.draft
  const dirty = !!(current && draft && (draft.avatar || draft.ak || draft.sk || changed(current.profile, draft.form)))
  const pending = useRef<() => void>(() => {})
  const exit = useDraftExit(() => pending.current(), dirty)
  const leave = (action: () => void) => {
    if (lock.current) return
    pending.current = action
    exit.requestClose()
  }
  const retry = () => setAttempt(value => value + 1)
  const cancel = () => {
    if (!current || lock.current) return
    setError('')
    setEditor({ ...current, draft: initialDraft(current.profile) })
  }
  const edit = (patch: Partial<SettingsDraft>) => {
    if (!current || lock.current) return
    setError('')
    setEditor(old => old && old.workspace === current.workspace ? { ...old, draft: { ...old.draft, ...patch } } : old)
  }
  const save = async () => {
    if (!agent || !current || !dirty || lock.current) return
    lock.current = true
    setSaving(true)
    try {
      const result = await persistSettings(agent, current)
      if (result === 'partial') toast.warning('助手配置已保存，头像未更新，请重新选择头像')
      else toast.success('助手配置已保存')
      setEditor(undefined)
      reload()
      retry()
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        toast.error('配置已在其他地方更新，已重新读取，请核对后再修改')
        setEditor(undefined)
        reload()
        retry()
      } else setError(reason instanceof Error ? reason.message : '保存配置失败，请重试')
    } finally {
      lock.current = false
      setSaving(false)
    }
  }
  return { current, dirty, saving, error, edit, save, retry, cancel, leave, confirmation: exit.confirmation }
}
