import type { Space } from '@/components/personal-assistant'

type Profile = Pick<Space, 'assistantName' | 'model' | 'fallback' | 'memories' | 'skill' | 'indexing' | 'chatSummaries' | 'chatReplies'>
export type Settings = Profile & { readOnly: boolean }

export function settingsFor(space: Profile, readOnly: boolean): Settings {
  const { assistantName, model, fallback, memories, skill, indexing, chatSummaries, chatReplies } = space
  return { assistantName, model, fallback, memories, skill, indexing, chatSummaries, chatReplies, readOnly }
}

// 模型和偏好按编辑时的版本一次提交。临时只读只属于当前窗口。
export function settingsChange(space: Profile & Pick<Space, 'memory' | 'modelRevision' | 'revision'>, settings: Settings) {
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
  const changed = changedModel || memories !== undefined || assistantName !== space.assistantName || settings.skill !== space.skill ||
    chatReplies !== undefined || chatSummaries !== undefined || indexing !== undefined
  const common = { revision: space.revision, assistantName, skill: settings.skill, indexing, chatReplies, chatSummaries, memories }
  const command = !changed || invalid ? null : changedModel
    ? { ...common, action: 'choose', model: settings.model, fallback: settings.fallback, modelRevision: space.modelRevision }
    : { ...common, action: 'memory', memory: memories ? undefined : space.memory }
  return { invalid, memorySize, command }
}
