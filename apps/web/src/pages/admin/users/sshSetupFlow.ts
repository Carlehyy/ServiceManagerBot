import { isFingerprintMismatch } from './sshKeyGuide'

/**
 * SSH 设置对话框的阶段流转。这里只决定“下一步停在哪、页脚放哪个按钮”，不发请求、不碰界面，
 * 所以每条流转都能直接用单元测试覆盖；请求由对话框发出，结果作为事件交回来。
 */

/** loading 只在刚打开、请求公钥时出现。 */
export type SshPhase = 'loading' | 'ready' | 'checking' | 'trust' | 'trusting' | 'success'

export interface SshSetupState {
  phase: SshPhase
  /** 平台为这台主机生成的公钥；为空表示还没拿到。 */
  publicKey: string
  /** 等待用户核对的主机指纹。 */
  fingerprint: string
  /** 确认指纹时要带上的工作区版本，取自最近一次检查的结果。 */
  revision: string
  /** 最近一次失败的报错；开始新的请求时清空。 */
  message: string
}

export type SshSetupEvent =
  | { type: 'generateStarted' }
  | { type: 'keyGenerated'; publicKey: string }
  | { type: 'generateFailed'; message: string }
  | { type: 'checkStarted' }
  | { type: 'connectionReady' }
  | { type: 'trustRequired'; fingerprint: string; revision: string }
  | { type: 'checkFailed'; message: string }
  | { type: 'trustStarted' }
  | { type: 'trustFailed'; message: string }

export function initialSshSetupState(revision: string): SshSetupState {
  return { phase: 'loading', publicKey: '', fingerprint: '', revision, message: '' }
}

export function sshSetupReducer(state: SshSetupState, event: SshSetupEvent): SshSetupState {
  switch (event.type) {
    case 'generateStarted': return { ...state, phase: 'loading', message: '' }
    case 'keyGenerated': return { ...state, phase: 'ready', publicKey: event.publicKey }
    // 公钥没拿到：停在 ready，页脚给「重新生成公钥」。
    case 'generateFailed': return { ...state, phase: 'ready', message: event.message }
    case 'checkStarted': return { ...state, phase: 'checking', message: '' }
    case 'connectionReady': return { ...state, phase: 'success' }
    case 'trustRequired': return { ...state, phase: 'trust', fingerprint: event.fingerprint, revision: event.revision }
    case 'checkFailed': return { ...state, phase: 'ready', message: event.message }
    case 'trustStarted': return { ...state, phase: 'trusting', message: '' }
    case 'trustFailed':
      // 指纹对不上时，手里这份指纹已经作废，留着也确认不了：回到带「已执行，检查连接」的两步指引，重新取一次指纹。
      // 其他失败（例如平台正忙）指纹仍然有效，留在原处让用户再试一次。
      return isFingerprintMismatch(event.message)
        ? { ...state, phase: 'ready', fingerprint: '', message: event.message }
        : { ...state, phase: 'trust', message: event.message }
  }
}

export function sshBusy(phase: SshPhase): boolean {
  return phase === 'loading' || phase === 'checking' || phase === 'trusting'
}

/** 两步指引只在“准备执行”和“检查失败”时出现；核对指纹、连接成功时只留当前这一件事。 */
export function showSshSteps(phase: SshPhase, publicKey: string): boolean {
  return Boolean(publicKey) && (phase === 'ready' || phase === 'checking')
}

/** 页脚里「稍后设置」旁边的主按钮；连接成功后只剩「完成」。 */
export function sshPrimaryAction(phase: SshPhase, publicKey: string): 'regenerate' | 'check' | 'trust' | null {
  if (phase === 'success') return null
  if (!publicKey) return 'regenerate'
  if (phase === 'trust' || phase === 'trusting') return 'trust'
  return 'check'
}
