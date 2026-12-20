import { describe, expect, it } from 'vitest'
import { normalizePlatformUserInput, normalizePlatformUsername, validatePlatformUser } from './platformUsersValidation'

describe('平台账号表单校验', () => {
  it.each(['h00914276', 't00990001', 'ew31234567', '61234567', 'wx123456'])('沿用现有人员工号语法：%s', username => {
    expect(normalizePlatformUsername(username)).toBe(username)
  })

  it('工号去空白并归一小写，姓名与邮箱去首尾空白', () => {
    expect(normalizePlatformUsername('  WX123456  ')).toBe('wx123456')
    expect(normalizePlatformUserInput({ username: ' WX123456 ', name: '  张三  ', email: ' zhangsan@example.com ', role: 'user' })).toEqual({
      username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'user',
    })
  })

  it.each(['', 'admin', 'abc', 'wx12345', 'h0091427', 'wx1234567'])('拒绝明显非法工号：%s', username => {
    expect(normalizePlatformUsername(username)).toBe('')
  })

  it('工号、姓名、邮箱均必填，错误按字段关联', () => {
    expect(validatePlatformUser({ username: '', name: '', email: '', role: 'user' })).toEqual({
      username: '请输入工号', name: '请输入姓名', email: '请输入邮箱',
    })
    expect(validatePlatformUser({ username: 'not-an-id', name: '张三', email: 'bad-email', role: 'user' })).toEqual({
      username: '工号格式不正确，请输入有效的 WeLink 工号', email: '请输入有效的邮箱地址',
    })
  })

  it('表单里没有角色：无论带入什么角色值，提交的都是普通成员（管理员只有系统保留的 admin 一个）', () => {
    for (const role of ['admin', 'user'] as const) {
      expect(normalizePlatformUserInput({ username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role }).role).toBe('user')
    }
    // 旧版界面遗留在表单状态里的非法角色也不再是表单错误：它根本不会被提交。
    const tampered = validatePlatformUser({ username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'owner' as never })
    expect(tampered).toEqual({})
  })

  it('前端只做明显格式提示，合法输入仍交由服务端最终验证', () => {
    expect(validatePlatformUser({ username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'user' })).toEqual({})
  })
})
