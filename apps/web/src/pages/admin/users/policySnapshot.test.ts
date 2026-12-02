import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../lib/api'
import { policyReadErrorText, readPolicySnapshot } from './policySnapshot'

const firstRunResponse = {
  ok: true,
  revision: 'initial-revision',
  policy: { version: 1, people: {}, blocked: [], roles: {}, adminBindings: {} },
  configured: false,
  invalid: false,
  candidates: [],
}

afterEach(() => { vi.useRealTimers() })

describe('读取权限策略快照', () => {
  it('区分尚未配置和加载失败', async () => {
    const read = vi.fn().mockResolvedValue(firstRunResponse)
    const snapshot = await readPolicySnapshot(read)
    expect(snapshot).toMatchObject({ revision: 'initial-revision', configured: false, invalid: false, policy: { people: {} } })
    expect(Object.keys(snapshot.policy.roles).sort()).toEqual(['admin', 'guest'])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([new TypeError('Failed to fetch'), new ApiError('暂时不可用', 503)])('临时失败后只重试一次并使用成功响应', async error => {
    vi.useFakeTimers()
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(firstRunResponse)
    const result = expect(readPolicySnapshot(read)).resolves.toMatchObject({ revision: 'initial-revision' })
    await vi.runAllTimersAsync()
    await result
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('连续失败时停止重试并保留最后一次的状态码', async () => {
    vi.useFakeTimers()
    const error = new ApiError('暂时不可用', 503)
    const read = vi.fn().mockRejectedValue(error)
    const result = expect(readPolicySnapshot(read)).rejects.toBe(error)
    await vi.runAllTimersAsync()
    await result
    expect(read).toHaveBeenCalledTimes(2)
    expect(policyReadErrorText(error)).toContain('HTTP 503')
  })

  it.each([401, 403, 404])('HTTP %i 不重试', async status => {
    const error = new ApiError('请求被拒绝', status)
    const read = vi.fn().mockRejectedValue(error)
    await expect(readPolicySnapshot(read)).rejects.toBe(error)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([null, '<!doctype html>', { ok: true, policy: {}, revision: '' }])('拒绝无法识别的成功响应', async response => {
    const read = vi.fn().mockResolvedValue(response)
    await expect(readPolicySnapshot(read)).rejects.toThrow('权限策略接口返回了无法识别的响应')
    expect(read).toHaveBeenCalledTimes(1)
  })
})
