import { describe, expect, it } from 'vitest'
import { profilePatch, profileNameProblem } from './profile-name'

/** 与后端 checkDisplayName 同一条规则：trim 后 1~40 个码点，不允许控制字符与行/段分隔符。 */
describe('显示名校验', () => {
  it('空串与纯空白不能保存', () => {
    expect(profileNameProblem('')).toBe('请输入显示名')
    expect(profileNameProblem('   ')).toBe('请输入显示名')
  })

  it('按 Unicode 码点计长：40 个 emoji 放行、41 个拒绝，中文同理', () => {
    expect(profileNameProblem('😀'.repeat(40))).toBe('')
    expect(profileNameProblem('😀'.repeat(41))).toBe('显示名最多 40 个字符')
    expect(profileNameProblem('中文'.repeat(20))).toBe('')
    expect(profileNameProblem('中文'.repeat(21))).toBe('显示名最多 40 个字符')
  })

  it('拒绝换行、制表与行/段分隔符，但放行 emoji 连写用的 ZWJ / ZWNJ', () => {
    expect(profileNameProblem('张\n三')).toBe('显示名不能包含换行或控制字符')
    expect(profileNameProblem('张\t三')).toBe('显示名不能包含换行或控制字符')
    expect(profileNameProblem('张\u2028三')).toBe('显示名不能包含换行或控制字符')
    expect(profileNameProblem('张\u2029三')).toBe('显示名不能包含换行或控制字符')
    expect(profileNameProblem('👩\u200d💻')).toBe('')
    expect(profileNameProblem('क्\u200dल')).toBe('')
    expect(profileNameProblem('Ünïcodé 名前')).toBe('')
  })

  const user = { username: 'admin', role: 'admin', mustChangePassword: false } as const
  it('只提交更改的字段，姓名无效或资料未变不提交', () => {
    expect(profilePatch(user, '值班同事', null)).toEqual({ displayName: '值班同事' })
    expect(profilePatch(user, ' admin ', null)).toBeNull()
    expect(profilePatch(user, '', 'cat')).toBeNull()
    expect(profilePatch(user, ' admin ', 'cat')).toEqual({ avatar: { value: 'cat', revision: null } })
    const longName = '李'.repeat(41)
    expect(profilePatch({ ...user, displayName: longName }, longName, 'cat')).toEqual({ avatar: { value: 'cat', revision: null } })
  })

  it('编辑显示名保留已有图片，更换或恢复头像都带当前版本', () => {
    const image = 'data:image/png;base64,AA=='
    const current = { ...user, avatar: { value: image, revision: 'v1' } } as const
    expect(profilePatch(current, 'admin', image)).toBeNull()
    expect(profilePatch(current, '张三', image)).toEqual({ displayName: '张三' })
    expect(profilePatch(current, 'admin', null)).toEqual({ avatar: { value: null, revision: 'v1' } })
    expect(profilePatch(current, ' 张三 ', 'fox')).toEqual({ displayName: '张三', avatar: { value: 'fox', revision: 'v1' } })
  })
})
