import { describe, expect, it } from 'vitest'
import {
  initialSshSetupState, showSshSteps, sshBusy, sshPrimaryAction, sshSetupReducer,
  type SshSetupEvent, type SshSetupState,
} from './sshSetupFlow'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleExmp smbot-7-lab'
const FINGERPRINT = 'ssh-ed25519 SHA256:ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFG'

function run(state: SshSetupState, ...events: SshSetupEvent[]): SshSetupState {
  return events.reduce(sshSetupReducer, state)
}
const opened = () => initialSshSetupState('r1')
const ready = () => run(opened(), { type: 'generateStarted' }, { type: 'keyGenerated', publicKey: KEY })
const trust = () => run(ready(), { type: 'checkStarted' }, { type: 'trustRequired', fingerprint: FINGERPRINT, revision: 'r2' })

describe('SSH 设置对话框的阶段流转', () => {
  it('打开后请求公钥：拿到公钥进入两步指引，报错为空', () => {
    expect(opened()).toEqual({ phase: 'loading', publicKey: '', fingerprint: '', revision: 'r1', message: '' })
    expect(run(opened(), { type: 'generateStarted' })).toMatchObject({ phase: 'loading' })
    expect(ready()).toEqual({ phase: 'ready', publicKey: KEY, fingerprint: '', revision: 'r1', message: '' })
  })

  it('公钥没拿到：停在指引的位置只显示报错，页脚是「重新生成公钥」', () => {
    const state = run(opened(), { type: 'generateStarted' }, { type: 'generateFailed', message: '生成失败' })
    expect(state).toEqual({ phase: 'ready', publicKey: '', fingerprint: '', revision: 'r1', message: '生成失败' })
    expect(showSshSteps(state.phase, state.publicKey)).toBe(false)
    expect(sshPrimaryAction(state.phase, state.publicKey)).toBe('regenerate')
  })

  it('检查连接：进行中清掉上一次的报错；通过直接完成', () => {
    const failed = run(ready(), { type: 'checkStarted' }, { type: 'checkFailed', message: '连不上' })
    expect(failed).toMatchObject({ phase: 'ready', message: '连不上' })
    const checking = run(failed, { type: 'checkStarted' })
    expect(checking).toMatchObject({ phase: 'checking', message: '' })
    expect(run(checking, { type: 'connectionReady' })).toMatchObject({ phase: 'success', message: '' })
  })

  it('需要核对指纹：记住这次检查给出的指纹与版本，页脚换成「确认指纹并信任」', () => {
    const state = trust()
    expect(state).toEqual({ phase: 'trust', publicKey: KEY, fingerprint: FINGERPRINT, revision: 'r2', message: '' })
    expect(sshPrimaryAction(state.phase, state.publicKey)).toBe('trust')
    expect(showSshSteps(state.phase, state.publicKey)).toBe(false)
  })

  it('检查失败：回到指引并带上报错，页脚仍是「已执行，检查连接」', () => {
    const state = run(ready(), { type: 'checkStarted' }, { type: 'checkFailed', message: '无法取得主机指纹' })
    expect(state).toMatchObject({ phase: 'ready', message: '无法取得主机指纹' })
    expect(showSshSteps(state.phase, state.publicKey)).toBe(true)
    expect(sshPrimaryAction(state.phase, state.publicKey)).toBe('check')
  })

  it('信任成功后自动重新检查，以检查的结果为准', () => {
    expect(run(trust(), { type: 'trustStarted' })).toMatchObject({ phase: 'trusting', message: '' })
    expect(run(trust(), { type: 'trustStarted' }, { type: 'checkStarted' })).toMatchObject({ phase: 'checking', message: '' })
    expect(run(trust(), { type: 'trustStarted' }, { type: 'checkStarted' }, { type: 'connectionReady' })).toMatchObject({ phase: 'success' })
    expect(run(trust(), { type: 'trustStarted' }, { type: 'checkStarted' }, { type: 'checkFailed', message: '连不上' })).toMatchObject({
      phase: 'ready', message: '连不上',
    })
  })

  it('信任失败是指纹对不上：手里的指纹已作废，回到指引重新检查，不留在核对指纹这一步', () => {
    for (const message of ['主机指纹校验失败，请重新检测并核对指纹', '主机指纹已变化，请重新检测并核对']) {
      const state = run(trust(), { type: 'trustStarted' }, { type: 'trustFailed', message })
      expect(state, message).toEqual({ phase: 'ready', publicKey: KEY, fingerprint: '', revision: 'r2', message })
      expect(showSshSteps(state.phase, state.publicKey)).toBe(true)
      expect(sshPrimaryAction(state.phase, state.publicKey)).toBe('check')
    }
  })

  it('信任失败是别的原因：指纹仍然有效，留在核对指纹这一步让用户再试一次', () => {
    const message = '这台主机正在执行 SSH 操作，请稍后重试'
    const state = run(trust(), { type: 'trustStarted' }, { type: 'trustFailed', message })
    expect(state).toEqual({ phase: 'trust', publicKey: KEY, fingerprint: FINGERPRINT, revision: 'r2', message })
    expect(sshPrimaryAction(state.phase, state.publicKey)).toBe('trust')
  })

  it('新的请求开始时清掉上一次的报错；重新请求公钥不会丢掉已有的公钥', () => {
    const failed = run(ready(), { type: 'checkStarted' }, { type: 'checkFailed', message: '连不上' })
    const again = run(failed, { type: 'generateStarted' })
    expect(again).toMatchObject({ phase: 'loading', message: '', publicKey: KEY })
    const trustFailed = run(trust(), { type: 'trustStarted' }, { type: 'trustFailed', message: '正在执行 SSH 操作' })
    expect(run(trustFailed, { type: 'trustStarted' })).toMatchObject({ phase: 'trusting', message: '' })
  })
})

describe('由阶段决定的界面', () => {
  it('两步指引只在准备执行和检查中显示，且必须先拿到公钥', () => {
    for (const phase of ['ready', 'checking', 'trust', 'trusting', 'success', 'loading'] as const) {
      expect(showSshSteps(phase, KEY), phase).toBe(phase === 'ready' || phase === 'checking')
      expect(showSshSteps(phase, ''), phase).toBe(false)
    }
  })

  it('页脚主按钮随阶段变化：没有公钥只能重新生成，核对指纹时是确认，其余是检查连接，成功后只剩完成', () => {
    expect(sshPrimaryAction('loading', '')).toBe('regenerate')
    expect(sshPrimaryAction('ready', '')).toBe('regenerate')
    expect(sshPrimaryAction('ready', KEY)).toBe('check')
    expect(sshPrimaryAction('checking', KEY)).toBe('check')
    expect(sshPrimaryAction('trust', KEY)).toBe('trust')
    expect(sshPrimaryAction('trusting', KEY)).toBe('trust')
    expect(sshPrimaryAction('success', KEY)).toBeNull()
  })

  it('进行中的阶段按钮不可重复点：生成、检查、确认期间都是忙', () => {
    for (const phase of ['loading', 'checking', 'trusting'] as const) expect(sshBusy(phase), phase).toBe(true)
    for (const phase of ['ready', 'trust', 'success'] as const) expect(sshBusy(phase), phase).toBe(false)
  })
})
