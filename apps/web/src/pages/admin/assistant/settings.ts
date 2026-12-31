import type { SectionId } from './SettingsNavigation'
import type { Space } from '@/components/personal-assistant'

type Profile = Pick<Space, 'assistantName' | 'model' | 'fallback' | 'memories' | 'skill' | 'indexing' | 'chatSummaries' | 'chatReplies'>
type Baseline = Profile & Pick<Space, 'memory' | 'modelRevision' | 'revision' | 'folders'>
export type Settings = Profile & { readOnly: boolean }

export function settingsFor(space: Profile, readOnly: boolean): Settings {
  const { assistantName, model, fallback, memories, skill, indexing, chatSummaries, chatReplies } = space
  return { assistantName, model, fallback, memories, skill, indexing, chatSummaries, chatReplies, readOnly }
}

// 与个人空间 assistantName 的校验一致，长度按输入框和后端使用的 UTF-16 计算。
export function invalidAssistantName(value: string) {
  const name = value.trim()
  return name.length > 16 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(name)
}

// 模型和偏好按编辑时的版本一次提交。临时只读只属于当前窗口。
export function settingsChange(space: Baseline, settings: Settings, readOnly = settings.readOnly) {
  const assistantName = settings.assistantName.trim()
  const entries = settings.memories.filter(row => row.text.trim())
  const memorySize = entries.map(row => row.text).join('\n').length
  const invalid = memorySize > 4096 || entries.length !== settings.memories.length
  const memories = JSON.stringify(entries) === JSON.stringify(space.memories) ? undefined
    : entries.map(({ text, paused, scope }) => ({ text, paused, scope: scope?.trim() || undefined }))
  const changedModel = settings.model !== space.model || settings.fallback !== space.fallback
  const chatReplies = settings.chatReplies === space.chatReplies ? undefined : settings.chatReplies
  const chatSummaries = settings.chatSummaries === space.chatSummaries ? undefined : settings.chatSummaries
  const indexing = settings.indexing === space.indexing ? undefined : settings.indexing
  const invalidName = invalidAssistantName(assistantName)
  const missingModel = !settings.model && (chatSummaries === true || chatReplies === true)
  const dirty: SectionId[] = []
  if (changedModel || assistantName !== space.assistantName) dirty.push('general')
  if (chatReplies !== undefined || chatSummaries !== undefined) dirty.push('chat')
  if (memories !== undefined || indexing !== undefined || invalid) dirty.push('memory')
  if (settings.skill !== space.skill) dirty.push('skill')
  const persistent = dirty.length > 0
  if (settings.readOnly !== readOnly && !dirty.includes('general')) dirty.unshift('general')
  const common = { revision: space.revision, assistantName, skill: settings.skill, indexing, chatReplies, chatSummaries, memories }
  // The temporary preference stays local. Retire pending personal-folder writes atomically with any saved settings.
  const cancel = space.folders && !readOnly && settings.readOnly
  const changes = cancel ? { ...common, cancelFolderPlans: true } : common
  const command = invalid || invalidName || missingModel ? null : !persistent
    ? cancel ? { action: 'cancelFolderPlans', revision: space.revision } : null
    : changedModel
      ? { ...changes, action: 'choose', model: settings.model, fallback: settings.fallback, modelRevision: space.modelRevision }
      : { ...changes, action: 'memory', memory: memories ? undefined : space.memory }
  return { invalid, invalidName, missingModel, dirty, memorySize, command }
}

export function settingsDraft(space: Baseline, next: Settings, readOnly: boolean) {
  if (next.assistantName === space.assistantName && !settingsChange(space, next, readOnly).dirty.length) return
  return { ...next, readOnly: next.readOnly === readOnly ? undefined : next.readOnly }
}
