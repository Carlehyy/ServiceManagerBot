/** 主题偏好与首屏防闪烁脚本共享的约定：存储键、可选值与解析规则。 */
export const THEME_STORAGE_KEY = 'smbot-theme'

export const THEME_OPTIONS = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
] as const

export type ThemePreference = (typeof THEME_OPTIONS)[number]['value']

export function isThemePreference(value: string | null | undefined): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
}

/** 未知或缺失的存储值按“跟随系统”处理，与 next-themes 的默认回退一致。 */
export function resolveTheme(stored: string | null, systemPrefersDark: boolean): 'light' | 'dark' {
  const preference: ThemePreference = isThemePreference(stored) ? stored : 'system'
  return preference === 'dark' || (preference === 'system' && systemPrefersDark) ? 'dark' : 'light'
}
