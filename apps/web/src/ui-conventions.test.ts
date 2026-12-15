import { describe, expect, it } from 'vitest'

/**
 * 界面约定守卫：本后台的交互控件与配色统一走 shadcn 组件与设计令牌。
 * 新增页面/卡片时若出现原生控件、硬编码颜色或 space 工具类，这条测试会指出位置。
 * 源码经 Vite 的 raw glob 读取，与生产构建同源，不依赖 node 运行时类型。
 */
const SOURCES = import.meta.glob('./**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const CONFIG_TEXT = import.meta.glob('../../../components.json', { query: '?raw', import: 'default', eager: true })

/** 组件库自身（components/ui）负责渲染原生元素，不在此规则的扫描范围内。 */
const EXCLUDED_PREFIX = './components/ui/'
/** 主题切换器需要按 .dark 切换太阳 / 月亮图标（shadcn 官方 dark-mode 示例的做法）。 */
const DARK_VARIANT_ALLOWLIST = new Set(['./components/theme-toggle.tsx'])

const RULES: Array<{ id: string; pattern: RegExp; hint: string; allowlist?: Set<string> }> = [
  // 大小写敏感：原生元素是小写标签，shadcn 组件（Button / Input / Label…）不该被误判。
  {
    id: 'raw-button',
    pattern: /<button\b/,
    hint: '使用 Button / CollapsibleTrigger / ToggleGroupItem / SidebarMenuButton 等组件',
  },
  {
    id: 'native-form-control',
    pattern: /<(?:select|input|textarea|label)\b/,
    hint: '使用 Select / Input / Textarea / FieldLabel 等组件',
  },
  {
    id: 'native-disclosure',
    pattern: /<(?:details|summary)\b/,
    hint: '使用 Collapsible；需要保持子树挂载时用 Button + hidden',
  },
  {
    id: 'native-kbd',
    pattern: /<kbd\b/,
    hint: '使用 Kbd / KbdGroup',
  },
  {
    id: 'hex-color',
    pattern: /#[0-9a-fA-F]{6}\b/,
    hint: '颜色只能来自 index.css 里的语义令牌（--primary、--muted 等）',
  },
  {
    id: 'white-black-utility',
    pattern: /\b(?:text|bg|border|ring|from|via|to|fill|stroke|divide|outline)-(?:white|black)(?:\/|\b)/,
    hint: '深/浅色表面用 sidebar-*、surface-dark-*、banner-* 等令牌，不要写死黑白',
  },
  {
    id: 'space-utilities',
    pattern: /\bspace-[xy]-/,
    hint: '使用 flex flex-col gap-* / flex gap-*',
  },
  {
    id: 'dark-variant',
    pattern: /\bdark:/,
    hint: '颜色差异由 .dark 令牌承担，不要在页面里写 dark: 覆盖',
    allowlist: DARK_VARIANT_ALLOWLIST,
  },
  {
    id: 'raw-structure-elements',
    pattern: /<(?:table|hr|dialog|img|progress|iframe)\b/,
    hint: '分别使用 Table / Separator / Dialog / Avatar / Progress 等组件，不要直接写原生结构元素',
  },
  {
    id: 'loader-icon',
    pattern: /\bLoader2\b|\banimate-spin\b/,
    hint: '加载指示统一使用 Spinner（组件库内的 Spinner 实现除外）',
  },
]

describe('界面约定', () => {
  const files = Object.entries(SOURCES)
    .filter(([name]) => !name.startsWith(EXCLUDED_PREFIX) && !name.includes('.test.'))
    .map(([name, source]) => ({ name, lines: source.split(/\r?\n/) }))

  it('扫描到全部页面与共享组件源码', () => {
    expect(files.length).toBeGreaterThan(20)
    expect(files.some(file => file.name === './App.tsx')).toBe(true)
  })

  for (const rule of RULES) {
    it(`${rule.id}：${rule.hint}`, () => {
      const violations: string[] = []
      for (const { name, lines } of files) {
        if (rule.allowlist?.has(name)) continue
        lines.forEach((line, index) => {
          if (rule.pattern.test(line)) violations.push(`${name}:${index + 1} ${line.trim().slice(0, 120)}`)
        })
      }
      expect(violations).toEqual([])
    })
  }

  it('components.json 指向本项目的组件目录、样式与图标库', () => {
    const raw = Object.values(CONFIG_TEXT)[0]
    expect(raw).toBeTruthy()
    const config = JSON.parse(raw) as {
      tsx: boolean
      iconLibrary: string
      tailwind: { css: string }
      aliases: { ui: string; utils: string }
    }
    expect(config.tsx).toBe(true)
    expect(config.iconLibrary).toBe('lucide')
    expect(config.tailwind.css).toBe('apps/web/src/index.css')
    expect(config.aliases.ui).toBe('@/components/ui')
    expect(config.aliases.utils).toBe('@/lib/utils')
  })
})
