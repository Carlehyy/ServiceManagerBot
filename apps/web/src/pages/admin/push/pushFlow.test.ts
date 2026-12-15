import { describe, expect, it } from 'vitest'
import { plainTextToPushDoc } from './pushDoc'
import type { PushEmployee, PushPreview } from './pushApi'
import {
  canConfirmSend, canPreview, describePreviewMode, describeSendError, describeSendResult,
  expiryText, isPreviewExpired, previewIntegrityError, previewMatches, PUSH_KEY_NAME_MAX, pushKeyDraftError,
} from './pushFlow'

// 仅合成测试数据（不含任何真实工号/账号样式）。
const employee: PushEmployee = { name: '测试员工甲', employeeNo: '80000001', account: 'synthetic01', department: '测试部门' }
const otherEmployee: PushEmployee = { name: '测试员工乙', employeeNo: '80000002', account: 'synthetic02', department: '测试部门' }
const doc = plainTextToPushDoc('通知内容')
const CONFIRMATION = 'abcdefghij0123456789abcdefghij01' // 32 位 base64url 形态

function preview(overrides: Partial<PushPreview> = {}): PushPreview {
  return {
    confirmation: CONFIRMATION,
    expiresAt: 2_000_000_000_000,
    recipient: employee,
    text: '通知内容',
    parts: ['通知内容'],
    mode: 'gateway',
    totalChunks: 1,
    ...overrides,
  }
}

describe('预览前置与凭据匹配', () => {
  it('未选收件人或文档无内容时不能生成预览', () => {
    expect(canPreview(null, doc)).toBe(false)
    expect(canPreview(employee, plainTextToPushDoc('  \n'))).toBe(false)
    expect(canPreview(employee, doc)).toBe(true)
  })

  it('草稿或收件人变化即作废预览凭据', () => {
    const lease = { docKey: 'k1', account: 'synthetic01' }
    expect(previewMatches(lease, 'k1', 'synthetic01')).toBe(true)
    expect(previewMatches(lease, 'k2', 'synthetic01')).toBe(false)
    expect(previewMatches(lease, 'k1', 'synthetic02')).toBe(false)
    expect(previewMatches(null, 'k1', 'synthetic01')).toBe(false)
  })
})

describe('有效期', () => {
  it('剩余时间格式为 m:ss（向上取整秒）', () => {
    expect(expiryText(0, 90_500)).toBe('1:31')
    expect(expiryText(0, 30_000)).toBe('0:30')
    expect(expiryText(0, 0)).toBe('0:00')
  })

  it('过期判定以 expiresAt 为界', () => {
    expect(isPreviewExpired(99, 100)).toBe(false)
    expect(isPreviewExpired(100, 100)).toBe(true)
    expect(isPreviewExpired(101, 100)).toBe(true)
  })

  it('确认发送需要勾选 + 凭据匹配 + 载荷完整 + 未过期 + 不在发送/预览中', () => {
    const base = {
      preview: preview(),
      lease: { docKey: 'k1', account: 'synthetic01' },
      docKey: 'k1',
      recipient: employee,
      now: 1_000,
      confirmed: true,
      busy: false,
    }
    expect(canConfirmSend(base)).toBe(true)
    expect(canConfirmSend({ ...base, confirmed: false })).toBe(false)
    expect(canConfirmSend({ ...base, busy: true })).toBe(false)
    expect(canConfirmSend({ ...base, docKey: 'k2' })).toBe(false)
    expect(canConfirmSend({ ...base, recipient: otherEmployee })).toBe(false)
    expect(canConfirmSend({ ...base, recipient: { ...employee, name: otherEmployee.name } })).toBe(false)
    expect(canConfirmSend({ ...base, recipient: { ...employee, employeeNo: otherEmployee.employeeNo } })).toBe(false)
    expect(canConfirmSend({ ...base, now: base.preview.expiresAt })).toBe(false)
    expect(canConfirmSend({ ...base, preview: null })).toBe(false)
  })

  it('预览载荷不完整 / 不一致 / 与选择不匹配时一律禁止发送', () => {
    const base = {
      preview: preview(),
      lease: { docKey: 'k1', account: 'synthetic01' },
      docKey: 'k1',
      recipient: employee,
      now: 1_000,
      confirmed: true,
      busy: false,
    }
    expect(canConfirmSend({ ...base, preview: preview({ parts: [] }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ parts: ['通知内容', '(2/2)\n多余'] }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ mode: 'unknown' }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ totalChunks: 0 }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ recipient: otherEmployee }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ confirmation: 'short' }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ expiresAt: 0 }) })).toBe(false)
    expect(canConfirmSend({ ...base, preview: preview({ text: '' }) })).toBe(false)
  })
})

describe('预览载荷完整性校验', () => {
  it('合法单分片：parts[0] 与正文完全一致', () => {
    expect(previewIntegrityError(preview(), employee)).toBeNull()
  })

  it('合法多分片：数量与计数一致且逐片带 (i/n) 前缀', () => {
    const multi = preview({ text: '前半后半', totalChunks: 2, parts: ['(1/2)\n前半', '(2/2)\n后半'] })
    expect(previewIntegrityError(multi, employee)).toBeNull()
  })

  it('收件人三要素缺一即拦截；与当前选择不一致即拦截', () => {
    expect(previewIntegrityError(preview({ recipient: { name: '', employeeNo: '80000001', account: 'synthetic01', department: '测试部门' } }), employee)).toContain('收件人信息不完整')
    expect(previewIntegrityError(preview({ recipient: { name: '测试员工甲', employeeNo: '', account: 'synthetic01', department: '测试部门' } }), employee)).toContain('收件人信息不完整')
    expect(previewIntegrityError(preview({ recipient: { name: '测试员工甲', employeeNo: '80000001', account: '', department: '测试部门' } }), employee)).toContain('收件人信息不完整')
    expect(previewIntegrityError(preview(), otherEmployee)).toContain('不一致')
  })

  it('部门只用于展示：预览与选择的部门不同不拦截（人员调动不算身份变化）', () => {
    expect(previewIntegrityError(preview({ recipient: { ...employee, department: '调动后的部门' } }), employee)).toBeNull()
  })

  it('凭据格式、有效期、正文、模式、分片计数逐项拦截', () => {
    expect(previewIntegrityError(preview({ confirmation: 'x'.repeat(31) }), employee)).toContain('凭据')
    expect(previewIntegrityError(preview({ confirmation: 'x'.repeat(33) }), employee)).toContain('凭据')
    expect(previewIntegrityError(preview({ expiresAt: 0 }), employee)).toContain('有效期')
    expect(previewIntegrityError(preview({ text: '' }), employee)).toContain('正文')
    expect(previewIntegrityError(preview({ mode: 'unknown' }), employee)).toContain('模式')
    expect(previewIntegrityError(preview({ totalChunks: 0 }), employee)).toContain('计数')
    expect(previewIntegrityError(preview({ parts: [] }), employee)).toContain('分片原文')
  })

  it('单分片原文与正文不一致、多分片数量不一致或缺前缀均拦截', () => {
    expect(previewIntegrityError(preview({ parts: ['通知内容 '] }), employee)).toContain('单分片')
    expect(previewIntegrityError(preview({ text: '前半后半', totalChunks: 2, parts: ['(1/2)\n前半'] }), employee)).toContain('不一致')
    expect(previewIntegrityError(preview({ text: '前半后半', totalChunks: 2, parts: ['前半', '(2/2)\n后半'] }), employee)).toContain('前缀')
  })
})

describe('发送结果四态文案（模拟 / 已提交给网关 / 部分 / 未提交）', () => {
  it('模拟：outbox + submitted 明确只写模拟收件箱、不外发', () => {
    const view = describeSendResult({ mode: 'outbox', status: 'submitted', sentChunks: 2, totalChunks: 2 })
    expect(view.tone).toBe('ok')
    expect(view.title).toContain('模拟')
    expect(view.detail).toContain('模拟收件箱')
    expect(view.detail).toContain('不会外发')
  })

  it('已提交给网关：只声明提交到网关连接，不声称受理/送达/已读', () => {
    const view = describeSendResult({ mode: 'gateway', status: 'submitted', sentChunks: 3, totalChunks: 3 })
    expect(view.tone).toBe('ok')
    expect(view.title).toBe('已提交给网关')
    expect(view.detail).toContain('3/3')
    expect(view.detail).toContain('无法确认')
    expect(view.detail).toContain('对方已读')
    expect(view.detail).not.toContain('受理')
  })

  it('部分：给出成功提交的分片计数且声明不自动重发', () => {
    const view = describeSendResult({ mode: 'gateway', status: 'partial', sentChunks: 1, totalChunks: 3 })
    expect(view.tone).toBe('warning')
    expect(view.title).toContain('部分')
    expect(view.detail).toContain('1/3')
    expect(view.detail).toContain('未确认提交')
    expect(view.detail).toContain('不会自动重发')
    const outboxPartial = describeSendResult({ mode: 'outbox', status: 'partial', sentChunks: 1, totalChunks: 2 })
    expect(outboxPartial.title).toContain('模拟')
    expect(outboxPartial.detail).toContain('模拟收件箱')
  })

  it('未提交：展示错误码与 0 提交计数，要求重新预览后手动确认', () => {
    const view = describeSendResult({ mode: 'gateway', status: 'not_submitted', sentChunks: 0, totalChunks: 1, code: 'send_failed' })
    expect(view.tone).toBe('error')
    expect(view.title).toBe('未提交')
    expect(view.detail).toContain('send_failed')
    expect(view.detail).toContain('0/1')
    expect(view.detail).toContain('未确认')
    expect(view.detail).toContain('结果不明时请先核实')
    expect(view.detail).toContain('不会自动重发')
  })

  it('未知模式 / 状态或不一致计数：要求先核实，不猜测成功', () => {
    const unknownMode = describeSendResult({ mode: 'unknown', status: 'submitted', sentChunks: 1, totalChunks: 1 })
    const unknownStatus = describeSendResult({ mode: 'outbox', status: 'unknown', sentChunks: 1, totalChunks: 1 })
    const mismatchedCounts = describeSendResult({ mode: 'gateway', status: 'submitted', sentChunks: 0, totalChunks: 1 })
    for (const view of [unknownMode, unknownStatus, mismatchedCounts]) {
      expect(view.tone).toBe('warning')
      expect(view.title).toContain('无法核验')
      expect(view.detail).toContain('不要直接重发')
    }
    expect(unknownMode.detail).not.toContain('模拟收件箱')
  })

  it('发送异常文案保留原始错误信息且不自动重发', () => {
    const view = describeSendError(new Error('网关超时'))
    expect(view.tone).toBe('error')
    expect(view.detail).toContain('网关超时')
    expect(view.detail).toContain('不会自动重发')
  })
})

describe('预览模式说明', () => {
  it('outbox：预览本身不写收件箱，仅确认发送后写模拟收件箱', () => {
    expect(describePreviewMode('outbox').label).toContain('模拟')
    expect(describePreviewMode('outbox').detail).toContain('不写入')
    expect(describePreviewMode('outbox').detail).toContain('确认发送后')
    expect(describePreviewMode('outbox').detail).not.toContain('预览与发送都只写入')
  })

  it('gateway：只声明提交动作，无法确认处理/送达/已读', () => {
    expect(describePreviewMode('gateway').detail).toContain('无法确认')
    expect(describePreviewMode('gateway').detail).not.toContain('受理')
  })

  it('unknown：明确禁止发送', () => {
    const view = describePreviewMode('unknown')
    expect(view.badge).toBe('destructive')
    expect(view.label).toContain('未知')
    expect(view.detail).toContain('禁止发送')
  })
})

describe('密钥草稿校验', () => {
  const base = { name: '值班脚本', scope: 'whitelist' as const, recipients: [employee], confirmAll: false }

  it('名称必填且不超过后端上限', () => {
    expect(pushKeyDraftError({ ...base, name: ' ' })).toContain('名称')
    expect(pushKeyDraftError({ ...base, name: '名'.repeat(PUSH_KEY_NAME_MAX + 1) })).toContain(String(PUSH_KEY_NAME_MAX))
    expect(pushKeyDraftError({ ...base, name: '名'.repeat(PUSH_KEY_NAME_MAX) })).toBeNull()
  })

  it('全员范围每次保存都必须显式确认（含原本就是全员的编辑），白名单至少一人', () => {
    expect(pushKeyDraftError({ ...base, scope: 'all', confirmAll: false })).toContain('确认')
    expect(pushKeyDraftError({ ...base, scope: 'all', confirmAll: true })).toBeNull()
    expect(pushKeyDraftError({ ...base, recipients: [] })).toContain('白名单')
    expect(pushKeyDraftError(base)).toBeNull()
  })
})
