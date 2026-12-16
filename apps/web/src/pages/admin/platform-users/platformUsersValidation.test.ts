import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PLATFORM_ROLE, isPlatformRole, normalizePlatformUserInput, normalizePlatformUsername, validatePlatformUser,
} from './platformUsersValidation'

describe('平台账号表单校验', () => {
  it.each(['h00914276', 't00990001', 'ew31234567', '61234567', 'wx123456'])('沿用现有人员工号语法：%s', username => {
    expect(normalizePlatformUsername(username)).toBe(username)
  })

  it('工号去空白并归一小写，角色原样保留', () => {
    expect(normalizePlatformUsername('  WX123456  ')).toBe('wx123456')
    expect(normalizePlatformUserInput({ username: ' WX123456 ', name: '  张三  ', email: ' zhangsan@example.com ', role: 'admin' })).toEqual({
      username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'admin',
    })
  })

  it.each(['', 'admin', 'abc', 'wx12345', 'h0091427', 'wx1234567'])('拒绝明显非法工号：%s', username => {
    expect(normalizePlatformUsername(username)).toBe('')
  })

  it('工号、姓名、邮箱、角色均必填，错误按字段关联', () => {
    expect(validatePlatformUser({ username: '', name: '', email: '', role: 'user' })).toEqual({
      username: '请输入工号', name: '请输入姓名', email: '请输入邮箱',
    })
    expect(validatePlatformUser({ username: 'not-an-id', name: '张三', email: 'bad-email', role: 'user' })).toEqual({
      username: '工号格式不正确，请输入有效的 WeLink 工号', email: '请输入有效的邮箱地址',
    })
  })

  it('角色只接受 admin / user，其它取值显式报错而不是静默降级', () => {
    expect(DEFAULT_PLATFORM_ROLE).toBe('user')
    expect(isPlatformRole('admin')).toBe(true)
    expect(isPlatformRole('user')).toBe(true)
    for (const bad of ['superadmin', '', 'Admin', null, undefined, 1, {}]) expect(isPlatformRole(bad)).toBe(false)
    expect(validatePlatformUser({ username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'owner' as never })).toEqual({
      role: '请选择账号角色',
    })
  })

  it('前端只做明显格式提示，合法输入仍交由服务端最终验证', () => {
    expect(validatePlatformUser({ username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'admin' })).toEqual({})
    expect(validatePlatformUser({ username: 'wx123456', name: '张三', email: 'zhangsan@example.com', role: 'user' })).toEqual({})
  })
})
