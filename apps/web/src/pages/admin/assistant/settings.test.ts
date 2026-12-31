import { describe, expect, it } from 'vitest'
import { settingsChange, settingsFor } from './settings'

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
