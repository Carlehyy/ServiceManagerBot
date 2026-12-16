import { describe, expect, it } from 'vitest'
import { allowsPasswordDialogDismiss } from './ChangePasswordDialog'

describe('修改密码弹窗门禁', () => {
  it('首次强制改密统一拒绝受控关闭、Esc 与遮罩关闭', () => {
    // 三种关闭来源都经过同一个 forced 判定，不能用“暂不修改”绕过。
    expect(allowsPasswordDialogDismiss(true)).toBe(false)
  })

  it('普通改密仍允许取消与关闭', () => {
    expect(allowsPasswordDialogDismiss(false)).toBe(true)
  })
})
