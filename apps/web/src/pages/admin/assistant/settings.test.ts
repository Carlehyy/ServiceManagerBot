import { describe, expect, it } from 'vitest'
import { settingsChange, settingsDraft, settingsFor } from './settings'

const space = {
  revision: 12, modelRevision: 3, assistantName: '小金', model: 'model-a', fallback: 'model-b',
  memory: '先写结论', memories: [{ text: '先写结论', source: 'assistant' as const, paused: false }],
  chatSummaries: true, chatReplies: true, skill: '', indexing: false,
}

describe('个人助理设置保存', () => {
  it('临时只读和没有实质变化的名称不写入个人空间', () => {
    const draft = { ...settingsFor(space, true), assistantName: ' 小金 ' }
    expect(settingsChange(space, draft)).toMatchObject({ invalid: false, command: null })
  })

  it('还原所有改动后清除草稿，正在输入的首尾空格仍可取消', () => {
    const draft = settingsFor(space, false)
    expect(settingsDraft(space, draft, false)).toBeUndefined()
    expect(settingsDraft(space, draft, true)?.readOnly).toBe(false)
    expect(settingsDraft(space, { ...draft, assistantName: '小金 ' }, false)?.assistantName).toBe('小金 ')
    expect(settingsDraft(space, { ...draft, skill: '偏好' }, false)?.readOnly).toBeUndefined()
  })

  it('标记所有有变化的分区，只读变化不生成持久化指令', () => {
    const draft = settingsFor(space, true)
    expect(settingsChange(space, draft, false)).toMatchObject({ dirty: ['general'], command: null })
    expect(settingsChange(space, { ...draft, chatReplies: false, indexing: true, skill: '周报' }, false).dirty)
      .toEqual(['general', 'chat', 'memory', 'skill'])
    expect(settingsChange(space, { ...draft, assistantName: ' 小金 ' }, true).dirty).toEqual([])
  })

  it('启用目录后打开只读时取消待确认的目录操作，联合保存只提交一次，关闭只读不重做', () => {
    const enabled = { ...space, folders: true }
    const draft = settingsFor(enabled, true)
    expect(settingsChange(enabled, draft, false).command).toEqual({ action: 'cancelFolderPlans', revision: 12 })
    expect(settingsChange(enabled, { ...draft, assistantName: '小橙' }, false).command)
      .toMatchObject({ action: 'memory', revision: 12, assistantName: '小橙', cancelFolderPlans: true })
    expect(settingsChange(enabled, { ...draft, model: 'other' }, false).command)
      .toMatchObject({ action: 'choose', revision: 12, modelRevision: 3, cancelFolderPlans: true })
    expect(settingsChange(enabled, { ...draft, readOnly: false }, true).command).toBeNull()
  })

  it.each(['小\u202e金', '小\u2069金', '小\u0001金', '小\u2028金', '名'.repeat(17)])('无效名称 %j 会拦截整份草稿', assistantName => {
    const draft = { ...settingsFor(space, false), assistantName, skill: '周报' }
    expect(settingsChange(space, draft)).toMatchObject({ invalidName: true, command: null, dirty: ['general', 'skill'] })
  })

  it('主模型失效时允许改名，但不允许新开后台私聊处理', () => {
    const profile = { ...space, model: '', fallback: undefined, chatReplies: false, chatSummaries: false }
    const draft = { ...settingsFor(profile, false), assistantName: '小橙' }
    expect(settingsChange(profile, draft).command).toMatchObject({ action: 'memory', assistantName: '小橙' })
    expect(settingsChange(profile, { ...draft, chatSummaries: true })).toMatchObject({ command: null, missingModel: true })
  })

  it('更换模型时合并偏好和记忆，携带编辑时的两个版本，不提交来源或只读状态', () => {
    const draft = { ...settingsFor(space, true), model: 'model-b', fallback: undefined,
      assistantName: ' 小橙 ', memories: [{ ...space.memories[0], scope: ' 周报 ', paused: true }] }
    const { command } = settingsChange(space, draft)
    expect(JSON.parse(JSON.stringify(command))).toEqual({
      action: 'choose', revision: 12, modelRevision: 3, model: 'model-b', assistantName: '小橙', skill: '',
      memories: [{ text: '先写结论', paused: true, scope: '周报' }],
    })
  })

  it('只改私聊偏好时保留原记忆，删除最后一条时显式发送空列表', () => {
    const draft = { ...settingsFor(space, false), chatSummaries: false, chatReplies: false }
    expect(settingsChange(space, draft).command).toMatchObject({
      action: 'memory', memory: space.memory, revision: 12, chatSummaries: false, chatReplies: false,
    })
    expect(settingsChange(space, { ...draft, memories: [] }).command).toMatchObject({ memories: [], memory: undefined })
  })

  it('拒绝空白记忆，换行计入总长度，刚好 4096 字可以保存', () => {
    const change = (text: string) => settingsChange(space, { ...settingsFor(space, false), assistantName: '小橙',
      memories: [...space.memories, { text, source: 'member', paused: false }] })
    expect(change('  ')).toMatchObject({ invalid: true, command: null })
    expect(change('a'.repeat(4091))).toMatchObject({ invalid: false, memorySize: 4096 })
    expect(change('a'.repeat(4092))).toMatchObject({ invalid: true, command: null })
  })
})
