import { describe, expect, it } from 'vitest'
import { activityReducer, initialActivityState, type ActivityState } from './overview-activity-state'

function state<T>(overrides: Partial<ActivityState<T>> = {}): ActivityState<T> {
  return { phase: 'ready', items: [] as T[], note: '', error: '', seq: 1, ...overrides }
}

describe('运行总览活动卡片：请求状态（node 环境，不渲染组件）', () => {
  it('首次加载从空闲进入加载中', () => {
    const started = activityReducer(initialActivityState, { type: 'start', seq: 1 })
    expect(started).toEqual({ phase: 'loading', items: [], note: '', error: '', seq: 1 })
    const ready = activityReducer(started, { type: 'success', seq: 1, items: ['a', 'b'], note: '可能不完整' })
    expect(ready).toEqual({ phase: 'ready', items: ['a', 'b'], note: '可能不完整', error: '', seq: 1 })
  })

  it('成功时没有附带说明则记为空串，非数组的条目按空处理', () => {
    const ready = activityReducer(state<string>(), { type: 'success', seq: 1, items: ['a'] })
    expect(ready.note).toBe('')
    const malformed = activityReducer(state<string>(), { type: 'success', seq: 1, items: undefined as unknown as string[], note: 7 as unknown as string })
    expect(malformed).toEqual({ phase: 'ready', items: [], note: '', error: '', seq: 1 })
  })

  it('首次加载失败进入失败态，错误文案保留', () => {
    const started = activityReducer(initialActivityState, { type: 'start', seq: 1 })
    const failed = activityReducer(started, { type: 'failure', seq: 1, error: '无法连接管理服务' })
    expect(failed).toEqual({ phase: 'error', items: [], note: '', error: '无法连接管理服务', seq: 1 })
  })

  it('刷新期间保留上次结果，刷新失败后仍保留上次结果与说明', () => {
    const ready = state<string>({ items: ['a'], note: '说明' })
    const refreshing = activityReducer(ready, { type: 'start', seq: 2 })
    expect(refreshing).toEqual({ phase: 'loading', items: ['a'], note: '说明', error: '', seq: 2 })
    const failed = activityReducer(refreshing, { type: 'failure', seq: 2, error: '网络失败' })
    expect(failed).toEqual({ phase: 'error', items: ['a'], note: '说明', error: '网络失败', seq: 2 })
    const recovered = activityReducer(failed, { type: 'success', seq: 2, items: ['b'] })
    expect(recovered).toEqual({ phase: 'ready', items: ['b'], note: '', error: '', seq: 2 })
  })

  it('刷新失败后再次刷新会先清掉旧错误', () => {
    const failed = state<string>({ phase: 'error', error: '网络失败' })
    expect(activityReducer(failed, { type: 'start', seq: 3 })).toMatchObject({ phase: 'loading', error: '', seq: 3 })
  })

  it('过期的成功与失败响应不得覆盖新请求的状态', () => {
    const started = activityReducer(initialActivityState, { type: 'start', seq: 2 })
    expect(activityReducer(started, { type: 'success', seq: 1, items: ['旧结果'] })).toBe(started)
    expect(activityReducer(started, { type: 'failure', seq: 1, error: '旧请求失败' })).toBe(started)
  })
})
