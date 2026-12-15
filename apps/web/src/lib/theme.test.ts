import { describe, expect, it } from 'vitest'
import { THEME_OPTIONS, THEME_STORAGE_KEY, isThemePreference, resolveTheme } from './theme'
// Vite 的 raw 导入：与生产构建读同一份 index.html，无需 node 运行时类型。
import indexHtml from '../../index.html?raw'

/** 首屏防闪烁脚本：index.html 里的内联脚本必须在 React 挂载前给出与 next-themes 一致的结论。 */
const inlineScript = /<script>([\s\S]*?)<\/script>/.exec(indexHtml)?.[1] ?? ''

function runInlineScript(stored: string | null, prefersDark: boolean): boolean | null {
  let dark: boolean | null = null
  const localStorageStub = {
    getItem: (key: string) => {
      expect(key).toBe(THEME_STORAGE_KEY)
      return stored
    },
  }
  const windowStub = { matchMedia: (query: string) => ({ matches: query.includes('dark') && prefersDark }) }
  const documentStub = {
    documentElement: {
      classList: { toggle: (name: string, force: boolean) => { if (name === 'dark') dark = force } },
    },
  }
  // 内联脚本是立即执行函数，只依赖这三个宿主对象。
  new Function('localStorage', 'window', 'document', inlineScript)(localStorageStub, windowStub, documentStub)
  return dark
}

describe('主题偏好', () => {
  it('提供浅色 / 深色 / 跟随系统三种选择，使用独立的存储键', () => {
    expect(THEME_OPTIONS.map(option => option.value)).toEqual(['light', 'dark', 'system'])
    expect(THEME_STORAGE_KEY).toBe('smbot-theme')
    expect(isThemePreference('dark')).toBe(true)
    expect(isThemePreference('blue')).toBe(false)
    expect(isThemePreference(null)).toBe(false)
  })

  it.each([
    null, 'light', 'dark', 'system', 'invalid-value',
  ])('存储值 %s 在两种系统配色下的解析与首屏脚本一致', (stored) => {
    for (const prefersDark of [true, false]) {
      const expected = resolveTheme(stored, prefersDark)
      expect(runInlineScript(stored, prefersDark)).toBe(expected === 'dark')
    }
  })

  it('未知存储值按跟随系统处理', () => {
    expect(resolveTheme('invalid-value', true)).toBe('dark')
    expect(resolveTheme('invalid-value', false)).toBe('light')
    expect(resolveTheme(null, false)).toBe('light')
  })

  it('内联脚本在模块脚本之前执行，并且不依赖任何运行时依赖', () => {
    expect(inlineScript).toContain('localStorage')
    expect(inlineScript).toContain('prefers-color-scheme: dark')
    expect(inlineScript).toContain("classList.toggle('dark'")
    expect(indexHtml.indexOf('<script>')).toBeLessThan(indexHtml.indexOf('<script type="module"'))
  })
})
