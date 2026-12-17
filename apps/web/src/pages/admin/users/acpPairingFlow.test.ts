import { describe, expect, it } from 'vitest'
import {
  PAIRING_EXPIRED_MESSAGE, PAIRING_UNKNOWN_MESSAGE, initialPairingState, pairingBusy, pairingNameError,
  pairingPrimaryAction, pairingReducer, pairingStatusText, type PairingState,
} from './acpPairingFlow'

const PAIRING = {
  ok: true as const,
  pairingCode: 'ABCDEF-234567',
  expiresAt: 1_700_000_900_000,
  hostId: 'dev',
  installCommand: 'powershell -c "iwr https://platform/daemon/install.ps1 | iex"',
  serverUrl: 'wss://platform:8443',
  pin: '123456',
  releaseVersion: '1.3.0',
}

const waiting: PairingState = { ...initialPairingState('我的工作电脑'), ...pairingReducer(initialPairingState('我的工作电脑'), { type: 'generated', pairing: PAIRING }) }

describe('配对对话框状态流转', () => {
  it('初始停在第一步，可以输入电脑名称', () => {
    expect(initialPairingState()).toEqual({ phase: 'idle', name: '', pairingCode: '', expiresAt: 0, installCommand: '', message: '' })
    const named = pairingReducer(initialPairingState(), { type: 'nameChanged', name: '我的工作电脑' })
    expect(named.name).toBe('我的工作电脑')
    expect(named.phase).toBe('idle')
  })

  it('生成中 → 等待：保存配对码、安装命令与到期时间', () => {
    const generating = pairingReducer(initialPairingState('我的工作电脑'), { type: 'generateStarted' })
    expect(generating.phase).toBe('generating')
    const next = pairingReducer(generating, { type: 'generated', pairing: PAIRING })
    expect(next).toMatchObject({ phase: 'waiting', pairingCode: PAIRING.pairingCode, expiresAt: PAIRING.expiresAt, installCommand: PAIRING.installCommand, message: '' })
  })

  it('生成失败停在失败态并保留原因，重试从生成中重新开始', () => {
    const failed = pairingReducer(initialPairingState('电脑'), { type: 'generateFailed', message: '平台未启用 Daemon 接入' })
    expect(failed.phase).toBe('failed')
    expect(failed.message).toBe('平台未启用 Daemon 接入')
    expect(pairingReducer(failed, { type: 'generateStarted' }).message).toBe('')
  })

  it('pending 继续等待，paired 成功', () => {
    expect(pairingReducer(waiting, { type: 'status', state: 'pending', now: waiting.expiresAt - 1 }).phase).toBe('waiting')
    expect(pairingReducer(waiting, { type: 'status', state: 'paired', now: waiting.expiresAt - 1 })).toMatchObject({ phase: 'paired', message: '' })
  })

  it('expired 与 unknown 都要求重新生成，文案区分', () => {
    expect(pairingReducer(waiting, { type: 'status', state: 'expired', now: 0 })).toMatchObject({ phase: 'expired', message: PAIRING_EXPIRED_MESSAGE })
    expect(pairingReducer(waiting, { type: 'status', state: 'unknown', now: 0 })).toMatchObject({ phase: 'expired', message: PAIRING_UNKNOWN_MESSAGE })
  })

  it('迟到的轮询不会把已成功的对话框踢回等待', () => {
    const paired = pairingReducer(waiting, { type: 'status', state: 'paired', now: 0 })
    expect(pairingReducer(paired, { type: 'status', state: 'pending', now: 0 })).toBe(paired)
    expect(pairingReducer(paired, { type: 'tick', now: waiting.expiresAt + 1 })).toBe(paired)
  })

  it('本地到期与平台状态一致地推进到过期', () => {
    expect(pairingReducer(waiting, { type: 'tick', now: waiting.expiresAt - 1 })).toBe(waiting)
    expect(pairingReducer(waiting, { type: 'tick', now: waiting.expiresAt })).toMatchObject({ phase: 'expired', message: PAIRING_EXPIRED_MESSAGE })
    expect(pairingReducer(waiting, { type: 'status', state: 'pending', now: waiting.expiresAt })).toMatchObject({ phase: 'expired' })
  })

  it('重新生成时清空上一轮配对码，但保留电脑名称', () => {
    const reset = pairingReducer({ ...waiting, phase: 'expired' }, { type: 'reset' })
    expect(reset).toEqual(initialPairingState('我的工作电脑'))
  })
})

describe('配对对话框文案与按钮', () => {
  it('生成中与等待中禁止重复提交', () => {
    expect(pairingBusy('generating')).toBe(true)
    expect(pairingBusy('waiting')).toBe(true)
    for (const phase of ['idle', 'paired', 'expired', 'failed'] as const) expect(pairingBusy(phase)).toBe(false)
  })

  it('页脚主操作随阶段变化，等待阶段只有关闭', () => {
    expect(pairingPrimaryAction('idle')).toBe('generate')
    expect(pairingPrimaryAction('generating')).toBeNull()
    expect(pairingPrimaryAction('waiting')).toBeNull()
    expect(pairingPrimaryAction('paired')).toBe('done')
    expect(pairingPrimaryAction('expired')).toBe('regenerate')
    expect(pairingPrimaryAction('failed')).toBe('retry')
  })

  it('状态区文案说明正在等待还是已经连接', () => {
    expect(pairingStatusText('generating', '电脑')).toBe('正在生成安装命令…')
    expect(pairingStatusText('waiting', '电脑')).toBe('等待电脑上线…')
    expect(pairingStatusText('paired', ' 我的工作电脑 ')).toBe('已连接：我的工作电脑')
    expect(pairingStatusText('expired', '电脑')).toBe('配对码已过期')
    expect(pairingStatusText('failed', '电脑')).toBe('')
    expect(pairingStatusText('idle', '电脑')).toBe('')
  })

  it('电脑名称 1–40 个字符', () => {
    expect(pairingNameError('')).toContain('请填写')
    expect(pairingNameError('   ')).toContain('请填写')
    expect(pairingNameError('我的工作电脑')).toBeNull()
    expect(pairingNameError('电'.repeat(40))).toBeNull()
    expect(pairingNameError('电'.repeat(41))).toContain('40 个字符')
  })
})
