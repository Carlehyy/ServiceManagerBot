import { ACP_HOST_NAME_MAX, type AcpPairing, type AcpPairingState as AcpPairingStatusValue } from './acpWorkspace'

/**
 * 添加电脑对话框的阶段流转。这里只决定“下一步停在哪、页脚放哪个按钮”，不发请求、不碰界面，
 * 所以每条流转都能直接用单元测试覆盖；请求由对话框发出，结果作为事件交回来。
 *
 * 第一步输入电脑名称，第二步展示安装命令并轮询配对状态：
 * pending 继续等待，paired 成功，expired / unknown 需要重新生成。
 */
export type PairingPhase = 'idle' | 'generating' | 'waiting' | 'paired' | 'expired' | 'failed'

export interface PairingState {
  phase: PairingPhase
  /** 新建电脑时填写的名称；重新配对时是主机现有名称。 */
  name: string
  pairingCode: string
  /** 配对码到期时间（毫秒时间戳）；0 表示还没生成。 */
  expiresAt: number
  installCommand: string
  posixCommand?: string
  /** 失败原因或过期说明。 */
  message: string
}

export type PairingEvent =
  | { type: 'nameChanged'; name: string }
  | { type: 'generateStarted' }
  | { type: 'generated'; pairing: AcpPairing }
  | { type: 'generateFailed'; message: string }
  | { type: 'status'; state: AcpPairingStatusValue; now: number }
  | { type: 'tick'; now: number }
  | { type: 'reset' }

export const PAIRING_EXPIRED_MESSAGE = '配对码已过期，请重新生成。'
export const PAIRING_UNKNOWN_MESSAGE = '配对码已失效，请重新生成。'

export function initialPairingState(name = ''): PairingState {
  return { phase: 'idle', name, pairingCode: '', expiresAt: 0, installCommand: '', message: '' }
}

export function pairingReducer(state: PairingState, event: PairingEvent): PairingState {
  switch (event.type) {
    case 'nameChanged':
      return { ...state, name: event.name }
    case 'generateStarted':
      return { ...state, phase: 'generating', message: '' }
    case 'generated':
      return {
        ...state,
        phase: 'waiting',
        pairingCode: event.pairing.pairingCode,
        expiresAt: event.pairing.expiresAt,
        installCommand: event.pairing.installCommand,
        posixCommand: event.pairing.posixCommand,
        message: '',
      }
    case 'generateFailed':
      return { ...state, phase: 'failed', message: event.message }
    case 'status':
      // 只有等待中的配对会被状态推进：已经成功或过期的对话框不会因为一次迟到的轮询跳回去。
      if (state.phase !== 'waiting' && state.phase !== 'generating') return state
      if (event.state === 'paired') return { ...state, phase: 'paired', message: '' }
      if (event.state === 'expired') return { ...state, phase: 'expired', message: PAIRING_EXPIRED_MESSAGE }
      if (event.state === 'unknown') return { ...state, phase: 'expired', message: PAIRING_UNKNOWN_MESSAGE }
      return state.expiresAt > 0 && event.now >= state.expiresAt
        ? { ...state, phase: 'expired', message: PAIRING_EXPIRED_MESSAGE }
        : state
    case 'tick':
      return state.phase === 'waiting' && state.expiresAt > 0 && event.now >= state.expiresAt
        ? { ...state, phase: 'expired', message: PAIRING_EXPIRED_MESSAGE }
        : state
    case 'reset':
      return initialPairingState(state.name)
  }
}

/** 生成中与等待中都不允许重复提交；关闭对话框不做确认。 */
export function pairingBusy(phase: PairingPhase): boolean {
  return phase === 'generating' || phase === 'waiting'
}

/** 页脚主按钮：等待阶段没有主操作，只有一个「关闭」。 */
export function pairingPrimaryAction(phase: PairingPhase): 'generate' | 'regenerate' | 'retry' | 'done' | null {
  if (phase === 'idle') return 'generate'
  if (phase === 'expired') return 'regenerate'
  if (phase === 'failed') return 'retry'
  if (phase === 'paired') return 'done'
  return null
}

/** 状态区文案；失败时留给错误提示，不重复一句空话。 */
export function pairingStatusText(phase: PairingPhase, name: string): string {
  if (phase === 'generating') return '正在生成安装命令…'
  if (phase === 'waiting') return '等待电脑上线…'
  if (phase === 'paired') return `已连接：${name.trim()}`
  if (phase === 'expired') return '配对码已过期'
  return ''
}

export function pairingNameError(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return '请填写电脑名称。'
  if ([...trimmed].length > ACP_HOST_NAME_MAX) return `电脑名称最多 ${ACP_HOST_NAME_MAX} 个字符。`
  return null
}
