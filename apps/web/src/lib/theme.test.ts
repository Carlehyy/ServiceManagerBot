import { describe, expect, it } from 'vitest'
import { SKIN_OPTIONS, SKIN_STORAGE_KEY, resolveSkin, THEME_OPTIONS, THEME_STORAGE_KEY, isThemePreference, resolveTheme } from './theme'
// Vite 的 raw 导入：与生产构建读同一份 index.html，无需 node 运行时类型。
import indexHtml from '../../index.html?raw'

/** 首屏防闪烁脚本：index.html 里的内联脚本必须在 React 挂载前给出与 next-themes 一致的结论。 */
const inlineScript = /<script>([\s\S]*?)<\/script>/.exec(indexHtml)?.[1] ?? ''

function runInlineScript(stored: string | null, prefersDark: boolean, skin: string | null = null) {
  let dark: boolean | null = null
  const localStorageStub = {
    getItem: (key: string) => {
      if (key === SKIN_STORAGE_KEY) return skin
      expect(key).toBe(THEME_STORAGE_KEY)
      return stored
    },
  }
  const windowStub = { matchMedia: (query: string) => ({ matches: query.includes('dark') && prefersDark }) }
  const documentStub = {
    documentElement: {
      dataset: {} as { skin?: string },
      classList: { toggle: (name: string, force: boolean) => { if (name === 'dark') dark = force } },
    },
  }
  // 内联脚本是立即执行函数，只依赖这三个宿主对象。
  new Function('localStorage', 'window', 'document', inlineScript)(localStorageStub, windowStub, documentStub)
  return { dark, skin: documentStub.documentElement.dataset.skin }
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
      expect(runInlineScript(stored, prefersDark).dark).toBe(expected === 'dark')
    }
  })

  it('首次访问和未知值默认浅色，显式跟随系统时尊重深色', () => {
    expect(resolveTheme('invalid-value', true)).toBe('light')
    expect(resolveTheme(null, true)).toBe('light')
    expect(resolveTheme('system', true)).toBe('dark')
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

describe('皮肤首屏与后续切换', () => {
  it.each([...SKIN_OPTIONS.map(option => option.value), null, 'invalid'])('明暗偏好独立于皮肤 %s', value => {
    for (const dark of [true, false]) {
      const result = runInlineScript('system', dark, value)
      expect(result.dark).toBe(dark)
      expect(result.skin ?? 'orange').toBe(resolveSkin(value))
    }
  })

  it('模式与配色名统一三字，所有皮肤均可独立选择', () => {
    expect(new Set(SKIN_OPTIONS.map(item => item.value)).size).toBe(SKIN_OPTIONS.length)
    for (const option of [...THEME_OPTIONS, ...SKIN_OPTIONS]) expect(Array.from(option.label)).toHaveLength(3)
    for (const { value } of SKIN_OPTIONS) expect(resolveSkin(value)).toBe(value)
  })

  it('升级后保留旧版显式选择的品牌红与深色', () => {
    expect(runInlineScript('dark', false, 'red')).toEqual({ dark: true, skin: 'red' })
  })

  it('存储损坏、被清除或无法读取时使用活力橙', () => {
    expect(resolveSkin('invalid')).toBe('orange')
    expect(resolveSkin(null)).toBe('orange')
    expect(resolveSkin(undefined)).toBe('orange')
  })
})
