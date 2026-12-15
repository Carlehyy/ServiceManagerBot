import type { OverviewResponse } from './overview-model'

export type OverviewPhase = 'idle' | 'loading' | 'refreshing' | 'ready' | 'stale' | 'error'

export interface OverviewState {
  phase: OverviewPhase
  response: OverviewResponse | null
  updatedAt: number | null
  error: string
  seq: number
}

export type OverviewAction =
  | { type: 'start'; seq: number }
  | { type: 'success'; seq: number; response: OverviewResponse; updatedAt: number }
  | { type: 'failure'; seq: number; error: string }

export const initialOverviewState: OverviewState = {
  phase: 'idle', response: null, updatedAt: null, error: '', seq: 0,
}

export function overviewReducer(state: OverviewState, action: OverviewAction): OverviewState {
  if (action.type === 'start') {
    return {
      ...state,
      phase: state.response ? 'refreshing' : 'loading',
      error: '',
      seq: action.seq,
    }
  }
  // 超时后重试或切页返回时，旧请求不得覆盖新结果。
  if (action.seq !== state.seq) return state
  if (action.type === 'success') {
    return {
      phase: 'ready', response: action.response, updatedAt: action.updatedAt, error: '', seq: action.seq,
    }
  }
  if (state.response) {
    return { ...state, phase: 'stale', error: action.error, seq: action.seq }
  }
  return { ...state, phase: 'error', error: action.error, seq: action.seq }
}
