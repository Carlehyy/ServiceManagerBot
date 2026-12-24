/** 主题偏好与首屏防闪烁脚本共享的约定：存储键、可选值与解析规则。 */
export const THEME_STORAGE_KEY = 'smbot-theme'

export const THEME_OPTIONS = [
  { value: 'light', label: '浅色系' },
  { value: 'dark', label: '深色系' },
  { value: 'system', label: '随系统' },
] as const

export type ThemePreference = (typeof THEME_OPTIONS)[number]['value']

export function isThemePreference(value: string | null | undefined): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
}

/** 未知或缺失的存储值按“浅色”处理，与 next-themes 的默认回退一致。 */
export function resolveTheme(stored: string | null, systemPrefersDark: boolean): 'light' | 'dark' {
  const preference: ThemePreference = isThemePreference(stored) ? stored : 'light'
  return preference === 'dark' || (preference === 'system' && systemPrefersDark) ? 'dark' : 'light'
}

export const SKIN_STORAGE_KEY = 'smbot-skin'
export const SKIN_OPTIONS = [
  { value: 'orange', label: '活力橙' },
  { value: 'red', label: '品牌红' },
  { value: 'blue', label: '海洋蓝' },
  { value: 'teal', label: '孔雀青' },
  { value: 'violet', label: '紫罗兰' },
  { value: 'green', label: '松林绿' },
  { value: 'rose', label: '玫瑰粉' },
  { value: 'amber', label: '琥珀金' },
  { value: 'slate', label: '石墨灰' },
] as const

export type Skin = (typeof SKIN_OPTIONS)[number]['value']

export function resolveSkin(value: string | null | undefined): Skin {
  return SKIN_OPTIONS.find(option => option.value === value)?.value ?? 'orange'
}
