import { describe, expect, it } from 'vitest'
import {
  describeUnknownTestError, describeXiaolubanTestResult, failTestRequest, finishTestRequest,
  formatIntegrationTime, IDLE_TEST_REQUEST, mcpKeyNameError, normalizeMcpKeyName,
  normalizeXiaolubanToken, resolveTestRequest, startTestRequest, XIAOLUBAN_KEY_NAME_MAX, XIAOLUBAN_TOKEN_MAX,
  xiaolubanTokenError,
} from './integrationsFlow'

describe('外部集成输入校验', () => {
  it('Token 去首尾空白、必填且最长 4096；名称去首尾空白、必填且最长 40', () => {
    expect(normalizeXiaolubanToken('  synthetic-token  ')).toBe('synthetic-token')
    expect(xiaolubanTokenError('  ')).toContain('请输入')
    expect(xiaolubanTokenError('x'.repeat(XIAOLUBAN_TOKEN_MAX))).toBe('')
    expect(xiaolubanTokenError('x'.repeat(XIAOLUBAN_TOKEN_MAX + 1))).toContain('4096')

    expect(normalizeMcpKeyName('  值班电脑  ')).toBe('值班电脑')
    expect(mcpKeyNameError(' ')).toContain('请输入')
    expect(mcpKeyNameError('名'.repeat(XIAOLUBAN_KEY_NAME_MAX))).toBe('')
    expect(mcpKeyNameError('名'.repeat(XIAOLUBAN_KEY_NAME_MAX + 1))).toContain('40')
    expect(mcpKeyNameError('😀'.repeat(XIAOLUBAN_KEY_NAME_MAX))).toBe('')
    expect(mcpKeyNameError('😀'.repeat(XIAOLUBAN_KEY_NAME_MAX + 1))).toContain('40')
  })
})

describe('测试请求 request_id 生命周期', () => {
  it('sending 中双击不生成新 ID；unknown 后人工查询复用原 ID，明确受理后才允许下一周期换 ID', () => {
    let created = 0
    const createId = () => `request-${++created}`
    const first = startTestRequest(IDLE_TEST_REQUEST, createId)
    expect(first).toEqual({ cycle: { status: 'sending', requestId: 'request-1' }, started: true })

    const doubleClick = startTestRequest(first.cycle, createId)
    expect(doubleClick.started).toBe(false)
    expect(doubleClick.cycle).toBe(first.cycle)
    expect(created).toBe(1)

    const unknown = finishTestRequest(first.cycle, 'unknown')
    expect(unknown).toEqual({ status: 'unknown', requestId: 'request-1' })
    const query = startTestRequest(unknown, createId)
    expect(query).toEqual({ cycle: { status: 'sending', requestId: 'request-1' }, started: true })
    expect(created).toBe(1)

    expect(finishTestRequest(query.cycle, 'accepted')).toBe(IDLE_TEST_REQUEST)
    const next = startTestRequest(IDLE_TEST_REQUEST, createId)
    expect(next.cycle.requestId).toBe('request-2')
    expect(created).toBe(2)
  })

  it('网络异常保留同一 ID；rejected 是明确结论并结束周期', () => {
    const started = startTestRequest(IDLE_TEST_REQUEST, () => 'request-network')
    const failed = failTestRequest(started.cycle)
    expect(failed).toEqual({ status: 'unknown', requestId: 'request-network' })
    const query = startTestRequest(failed, () => 'must-not-be-used')
    expect(query.cycle.requestId).toBe('request-network')
    expect(finishTestRequest(query.cycle, 'rejected')).toBe(IDLE_TEST_REQUEST)
    expect(failTestRequest(IDLE_TEST_REQUEST)).toBe(IDLE_TEST_REQUEST)
  })

  it('明确结果返回后，迟到的旧完成事件不能把已重置周期改回未知', () => {
    expect(finishTestRequest(IDLE_TEST_REQUEST, 'unknown')).toBe(IDLE_TEST_REQUEST)
  })
})

describe('测试请求异步结算', () => {
  const sending = { status: 'sending', requestId: 'request-async' } as const

  it('正常网络失败进入 unknown 并生成可人工查询的提示，请求只执行一次', async () => {
    let calls = 0
    const resolution = await resolveTestRequest(sending, async requestId => {
      calls += 1
      expect(requestId).toBe('request-async')
      throw new TypeError('Failed to fetch')
    }, () => true)
    expect(calls).toBe(1)
    expect(resolution.ignored).toBe(false)
    expect(resolution.result).toBeNull()
    expect(resolution.cycle).toEqual({ status: 'unknown', requestId: 'request-async' })
    expect(resolution.notice?.variant).toBe('warning')
    expect(resolution.notice?.detail).toContain('相同 request_id')
    expect(resolution.notice?.detail).toContain('不会自动重试')
  })

  it('服务端 unknown 保留 ID；已失效代次的网络失败不写回也不产生提示', async () => {
    const unknown = await resolveTestRequest(sending, async () => ({ outcome: 'unknown', replayed: false }), () => true)
    expect(unknown.cycle).toEqual({ status: 'unknown', requestId: 'request-async' })
    expect(unknown.result?.outcome).toBe('unknown')

    const stale = await resolveTestRequest(sending, async () => { throw new TypeError('Failed to fetch') }, () => false)
    expect(stale).toEqual({ ignored: true, cycle: sending, notice: null, result: null })
  })

  it('已失效代次的迟到成功同样忽略，避免切换身份后污染新状态', async () => {
    const stale = await resolveTestRequest(sending, async () => ({ outcome: 'accepted', replayed: false }), () => false)
    expect(stale.ignored).toBe(true)
    expect(stale.notice).toBeNull()
    expect(stale.result).toBeNull()
  })
})

describe('测试结论文案', () => {
  it('accepted 只说已受理，明确不代表送达或已读', () => {
    const view = describeXiaolubanTestResult({ outcome: 'accepted', replayed: false })
    expect(view.variant).toBe('success')
    expect(view.title).toContain('已受理')
    expect(view.detail).toContain('不代表消息已送达')
    expect(view.detail).toContain('已读')
  })

  it('replayed 明示返回已记录结果，没有再次提交', () => {
    const view = describeXiaolubanTestResult({ outcome: 'accepted', replayed: true })
    expect(view.detail).toContain('已记录')
    expect(view.detail).toContain('没有再次提交')
  })

  it('unknown 与网络异常要求人工查询同一 request_id，且不自动重试或直接重发', () => {
    for (const view of [
      describeXiaolubanTestResult({ outcome: 'unknown', replayed: false }),
      describeUnknownTestError('网络异常或超时'),
    ]) {
      expect(view.variant).toBe('warning')
      expect(view.detail).toContain('查询结果')
      expect(view.detail).toContain('相同 request_id')
      expect(view.detail).toContain('不会自动重试')
      expect(view.detail).toContain('不要直接重新发送')
    }
  })

  it('时间无效或为空时不伪造时间', () => {
    expect(formatIntegrationTime(null)).toBe('—')
    expect(formatIntegrationTime('not-a-date')).toBe('—')
    expect(formatIntegrationTime('2026-12-17T08:00:00Z')).not.toBe('—')
  })
})
