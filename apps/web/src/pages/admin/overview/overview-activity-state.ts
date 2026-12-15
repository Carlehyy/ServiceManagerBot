/**
 * 运行总览活动卡片（最近会话 / 最近执行）的请求状态。
 * 两张卡片各自持有独立状态：一张加载或刷新失败不影响另一张，也不影响总览请求。
 */
export type ActivityPhase = 'idle' | 'loading' | 'ready' | 'error'

export interface ActivityState<T> {
  phase: ActivityPhase
  items: T[]
  /** 接口附带的降级说明（如「当前结果可能不完整」）；没有则为空串。 */
  note: string
  error: string
  seq: number
}

export type ActivityAction<T> =
  | { type: 'start'; seq: number }
  | { type: 'success'; seq: number; items: T[]; note?: string }
  | { type: 'failure'; seq: number; error: string }

export const initialActivityState: ActivityState<never> = {
  phase: 'idle', items: [], note: '', error: '', seq: 0,
}

export function activityReducer<T>(state: ActivityState<T>, action: ActivityAction<T>): ActivityState<T> {
  if (action.type === 'start') {
    // 刷新期间保留上次结果，避免列表闪烁。
    return { ...state, phase: 'loading', error: '', seq: action.seq }
  }
  // 刷新或切页返回时，旧请求不得覆盖新结果。
  if (action.seq !== state.seq) return state
  if (action.type === 'success') {
    return {
      phase: 'ready',
      items: Array.isArray(action.items) ? action.items : [],
      note: typeof action.note === 'string' ? action.note : '',
      error: '',
      seq: action.seq,
    }
  }
  // 失败时保留上次成功的结果，由界面提示「当前显示上次结果」。
  return { ...state, phase: 'error', error: action.error, seq: action.seq }
}
