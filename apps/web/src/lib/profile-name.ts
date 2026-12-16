/** 显示名校验，与后端 checkDisplayName 同一条规则：trim 后 1~40 个 Unicode 码点，不含控制字符与行/段分隔符。 */
export function profileNameProblem(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '请输入显示名'
  if (Array.from(trimmed).length > 40) return '显示名最多 40 个字符'
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed)) return '显示名不能包含换行或控制字符'
  return ''
}

/** 校验通过、名称确有变化且不在保存中，才允许提交。 */
export function canSaveProfileName(name: string, currentName: string, busy: boolean): boolean {
  const trimmed = name.trim()
  return !profileNameProblem(trimmed) && trimmed !== currentName.trim() && !busy
}
