import { describe, expect, it } from 'vitest'
import { recoverAssistantTurn } from './assistantTurn'

describe('停止后恢复超级助理对话', () => {
  const main = { id: 'main', messages: [{ role: 'assistant', requestId: 'previous' }] }
  const stopped = { id: 'other', messages: [{ role: 'assistant', requestId: 'turn' }] }
  const space = { rooms: [main, stopped] }
  it('新会话首轮停止后按请求编号定位，不依赖列表顺序或主会话', () => {
    expect(recoverAssistantTurn(space, { id: 'turn', stopping: true })).toEqual({ room: 'other', clearComposer: true })
  })
  it('在已有会话中停止，后续消息不影响本轮的定位', () => {
    const rooms = [main, { ...stopped, messages: [...stopped.messages, { role: 'assistant', requestId: 'later' }] }]
    expect(recoverAssistantTurn({ rooms }, { id: 'turn', room: 'other', stopping: true }))
      .toEqual({ room: 'other', clearComposer: true })
  })
  it('未落库、会话不符或普通发送失败时保留原草稿，不误选其他对话', () => {
    expect(recoverAssistantTurn(space, { id: 'lost', stopping: true })).toEqual({ room: undefined, clearComposer: false })
    expect(recoverAssistantTurn(space, { id: 'previous', room: 'other', stopping: true }))
      .toEqual({ room: 'other', clearComposer: false })
    expect(recoverAssistantTurn(space, { id: 'turn', stopping: false })).toEqual({ room: 'other', clearComposer: false })
  })
  it('任务仍在运行时沿用服务器分配的会话，不清空输入', () => {
    expect(recoverAssistantTurn({ ...space, run: { room: 'running' } }, { id: 'turn', stopping: true }))
      .toEqual({ room: 'running', clearComposer: false })
  })
})
