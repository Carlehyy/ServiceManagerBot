import { describe, expect, it } from 'vitest'
import { canSaveProfileName, profileNameProblem } from './profile-name'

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

  it('只有名称有变化、校验通过且不在保存中才能保存', () => {
    expect(canSaveProfileName('值班同事', 'admin', false)).toBe(true)
    expect(canSaveProfileName(' admin ', 'admin', false)).toBe(false)
    expect(canSaveProfileName('', 'admin', false)).toBe(false)
    expect(canSaveProfileName('值班同事', 'admin', true)).toBe(false)
  })
})
