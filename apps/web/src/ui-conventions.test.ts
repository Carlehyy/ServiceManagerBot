import { describe, expect, it } from 'vitest'
import { parse } from '@babel/parser'

/** 只依赖 Babel AST 的结构形状，不引入 @babel/types 的类型声明。 */
type Node = { type: string; [key: string]: unknown }
type JsxAttribute = { type: 'JSXAttribute'; name: { name: string }; value?: unknown }

/**
 * 界面约定守卫：本后台的界面统一走 ReUI（`components/reui` 原语 + ReUI 风格下的 `components/ui`）与 `index.css` 的语义令牌。
 * 规则见 DESIGN.md「最高优先级约束」。新增页面时若出现原生控件、手写面板、部件上的尺寸类、硬编码颜色或旧版私有变体，
 * 这条测试会指出位置。源码经 Vite 的 raw glob 读取，与生产构建同源。
 */
const SOURCES = import.meta.glob('./**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const CONFIG_TEXT = import.meta.glob('../../../components.json', { query: '?raw', import: 'default', eager: true })

/** 安装产物（components/ui、components/reui）负责渲染原生元素，不在此规则的扫描范围内；它们另有一条“不得手改”的检查。 */
const LIBRARY_PREFIXES = ['./components/ui/', './components/reui/']
const isLibraryFile = (name: string) => LIBRARY_PREFIXES.some(prefix => name.startsWith(prefix))
/** 主题切换器需要按 .dark 切换太阳 / 月亮图标（shadcn 官方 dark-mode 示例的做法）。 */
const DARK_VARIANT_ALLOWLIST = new Set(['./components/theme-toggle.tsx'])
/**
 * 多行内容块按钮（作战地图条目、详情里的链接片、数字员工联系人、项目总览指标）：固定高度装不下两行内容，
 * 所以只有这些文件里的 Button 允许 h-auto 加 min-h-*（最小高度与同尺寸按钮相当）；圆角、字号、阴影照旧由风格拥有。
 * 新增这类按钮先在 DESIGN.md「最高优先级约束」登记理由，再把文件加进来。
 */
const CONTENT_BLOCK_BUTTONS = new Set(['./pages/admin/map/components/MapRows.tsx', './pages/admin/map/components/bits.tsx', './pages/admin/digital-employee/EmployeeContacts.tsx', './pages/admin/projects/ProjectHome.tsx'])
/** 通栏表头的对话框：正文要贴着对话框边缘滚动，所以内容区不写内边距，页眉与正文各自留白。 */
const EDGE_TO_EDGE_DIALOGS = new Set(['./pages/admin/map/components/DetailDialog.tsx'])
/** 受控对话框的内容部件：只有 dialog-content 这一处会在关闭后把焦点交还给触发元素。 */
const DIALOG_CONTENTS = new Set(['DialogContent', 'AlertDialogContent'])
const DIALOG_CONTENT_SOURCE = '@/components/dialog-content'
const DIALOG_CONTENT_WRAPPER = './components/dialog-content.tsx'
/** ReUI 规定的行内状态文字成对写法（浅色用 -foreground、深色用裸色），是页面里唯一允许的 dark: 覆盖。 */
const DARK_STATUS_TEXT_PAIR = /\bdark:text-(?:success|warning|info|destructive)(?=["'`\s])/g

type LineRule = { id: string; pattern: RegExp; hint: string; allowlist?: Set<string>; prepare?: (line: string) => string }

const LINE_RULES: LineRule[] = [
  // 大小写敏感：原生元素是小写标签，ReUI 组件（Button / Input / Badge…）不该被误判。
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
    pattern: /#[0-9a-fA-F]{3,8}\b/,
    hint: '颜色只能来自 index.css 里的语义令牌（--primary、--muted 等）',
  },
  {
    id: 'raw-palette-color',
    pattern: /\b(?:bg|text|border|ring|from|via|to|fill|stroke|outline|divide)-(?:red|rose|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|pink|fuchsia|slate|gray|zinc|neutral|stone)-\d{2,3}\b/,
    hint: '状态用 @reui/badge、@reui/alert 的变体，其余颜色用语义令牌；不在页面里写调色板色号',
  },
  {
    id: 'white-black-utility',
    pattern: /\b(?:text|bg|border|ring|from|via|to|fill|stroke|divide|outline)-(?:white|black)(?:\/|\b)/,
    hint: '深浅色表面用 card、sidebar、banner 等令牌，不要写死黑白',
  },
  {
    id: 'space-utilities',
    pattern: /\bspace-[xy]-/,
    hint: '使用 flex flex-col gap-* / flex gap-*',
  },
  {
    id: 'dark-variant',
    pattern: /\bdark:/,
    hint: '颜色差异由 .dark 令牌承担；页面里只允许 text-success-foreground dark:text-success 这类行内状态文字的成对写法',
    allowlist: DARK_VARIANT_ALLOWLIST,
    prepare: line => line.replace(DARK_STATUS_TEXT_PAIR, ''),
  },
  {
    id: 'web-app-frame',
    pattern: /<iframe\b/,
    allowlist: new Set(['./pages/admin/shared-apps/WebAppFrame.tsx']),
    hint: '只有轻量应用的隔离容器可嵌入网页',
  },
  {
    id: 'raw-structure-elements',
    pattern: /<(?:table|thead|tbody|tr|th|td|hr|dialog|img|progress)\b/,
    hint: '分别使用 Table / Separator / Dialog / Avatar / Progress 等组件，不要直接写原生结构元素',
  },
  {
    id: 'loader-icon',
    pattern: /\bLoader2\b|\banimate-spin\b/,
    hint: '加载指示统一使用 Spinner（组件库内的 Spinner 实现除外）',
  },
  {
    id: 'legacy-variant',
    pattern: /variant="(?:destructive-solid|accent|premium|hot|cold|warm|mint)"/,
    hint: '旧版 Shadcn 定制组件的私有变体已删除，按 DESIGN.md「旧写法迁移对照」替换',
  },
  {
    id: 'legacy-token',
    pattern: /\b(?:bg|text|border|ring|from|via|to|fill|stroke)-(?:hot|cold|warm|premium|mint|green-strong|primary-hover|warning-surface|destructive-solid)(?:-[\w]+)?(?![\w-])|\bdestructive-solid\b/,
    hint: 'mydealz 遗留令牌已删除：状态改用 success / info / warning / destructive 令牌或徽章、提示变体',
  },
  {
    id: 'shadcn-badge-alert',
    pattern: /@\/components\/ui\/(?:badge|alert)['"]/,
    hint: 'Badge 与 Alert 只从 @/components/reui/badge、@/components/reui/alert 引入',
  },
  {
    id: 'transition-all',
    pattern: /\btransition-all\b/,
    hint: '悬停用 transition-colors，揭示用 duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]，只动 transform 与 opacity',
  },
  {
    id: 'off-scale-type',
    pattern: /\btext-\[(?:[0-9]|1[0-5])px\]/,
    hint: '字号用 text-sm（正文）或 text-xs（辅助），不写小于 16px 的任意值；更大的任意值只用于登录页标语',
  },
  {
    id: 'state-text-without-pair',
    pattern: /(?:^|[^:\w-])text-(?:success|warning|info)(?![\w-])/,
    hint: '浅色下 success / warning 裸色对比度不足：写成 text-success-foreground dark:text-success，或改用徽章、提示变体',
  },
]

/** 圆角、高度、内边距、阴影、字号由已安装风格拥有的部件：className 只写布局。 */
const STYLE_OWNED = new Set([
  'Button', 'AlertDialogAction', 'AlertDialogCancel', 'SidebarMenuButton', 'SidebarMenuSubButton', 'SidebarMenuSubButton', 'SidebarTrigger',
  'InputGroupButton', 'Input', 'Textarea', 'SelectTrigger', 'Checkbox', 'Switch', 'TabsTrigger', 'ToggleGroupItem', 'CommandInput', 'Kbd',
  'Card', 'CardHeader', 'CardTitle', 'CardDescription', 'CardAction', 'CardContent', 'CardFooter',
  'Frame', 'FramePanel', 'FrameHeader', 'FrameTitle', 'FrameDescription', 'FrameFooter',
  'Badge', 'Alert', 'AlertTitle', 'AlertDescription', 'AlertAction', 'Empty', 'EmptyHeader', 'EmptyMedia', 'EmptyTitle', 'EmptyDescription',
])
const STYLE_CLASSES: Array<[RegExp, string]> = [
  [/(^|\s)(min-)?h-\S+/, '高度'],
  [/(^|\s)rounded-(?!full\b)\S+/, '圆角'],
  [/(^|\s)px-\S+/, '横向内边距'],
  [/(^|\s)shadow-(?!none\b)\S+/, '阴影'],
  [/(^|\s)text-(?:xs|sm|base|lg|xl|2xl)\b/, '字号'],
]
/** 内边距由容器决定的槽位；唯一例外是 Frame 里承载 data-grid 的 FramePanel 写 p-0。 */
const PADDING_SLOTS = new Set([
  'CardHeader', 'CardContent', 'CardFooter', 'FrameHeader', 'FramePanel', 'FrameFooter', 'SheetHeader', 'SheetContent', 'SheetFooter',
  'DialogHeader', 'DialogContent', 'DialogFooter', 'AlertDialogHeader', 'AlertDialogContent', 'AlertDialogFooter',
  'PopoverContent', 'DropdownMenuContent', 'TabsContent',
])
const PADDING_CLASS = /(^|\s)(?:p|px|py|pt|pb|pl|pr)-\S+/
const PANEL_SURFACE = /(^|\s)bg-(?:card|popover|background|muted)(?:\/|\s|$)/

const SKIP_KEYS = new Set(['loc', 'start', 'end', 'range', 'extra', 'leadingComments', 'trailingComments', 'innerComments'])
function walk(node: Node, visit: (node: Node) => void) {
  visit(node)
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue
    if (Array.isArray(value)) value.forEach(child => child && typeof child.type === 'string' && walk(child as Node, visit))
    else if (value && typeof (value as Node).type === 'string') walk(value as Node, visit)
  }
}

/**
 * 取 className 表达式里的全部类名字符串（字符串字面量、模板字符串、cn() 的参数）。
 * constants 是同文件顶层的字符串常量，className 里用名字引用它们时按常量解析。
 */
function classNameTokens(expr: unknown, constants: Map<string, string[]> = new Map()): string[] {
  if (!expr) return []
  const tokens: string[] = []
  const add = (text: string) => tokens.push(...text.split(/\s+/).filter(Boolean))
  walk(expr as unknown as Node, node => {
    if (node.type === 'StringLiteral') add((node as unknown as { value: string }).value)
    else if (node.type === 'TemplateLiteral') {
      (node as unknown as { quasis: Array<{ value: { cooked: string | null } }> }).quasis.forEach(quasi => add(quasi.value.cooked ?? ''))
    } else if (node.type === 'Identifier') {
      const constant = constants.get((node as unknown as { name: string }).name)
      if (constant) tokens.push(...constant)
    }
  })
  return tokens
}

/** 文件顶层的字符串常量：字面量，或只用字面量拼成的 cn()。 */
function stringConstants(program: Node): Map<string, string[]> {
  const constants = new Map<string, string[]>()
  for (const statement of program.body as Node[]) {
    if (statement.type !== 'VariableDeclaration') continue
    for (const declaration of statement.declarations as Array<{ id: Node; init?: Node }>) {
      const init = declaration.init
      if (declaration.id.type !== 'Identifier' || !init) continue
      const literal = init.type === 'StringLiteral' || init.type === 'TemplateLiteral'
      const joined = init.type === 'CallExpression' && (init.callee as Node).type === 'Identifier' && (init.callee as unknown as { name: string }).name === 'cn'
      if (literal || joined) constants.set((declaration.id as unknown as { name: string }).name, classNameTokens(init))
    }
  }
  return constants
}

type AstViolation = { id: string; message: string }

function checkJsxAst(name: string, source: string): AstViolation[] {
  const violations: AstViolation[] = []
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] }) as unknown as { program: Node }
  const imported = new Map<string, string>()
  walk(ast.program, node => {
    if (node.type !== 'ImportDeclaration') return
    const from = String((node.source as { value: string }).value)
    for (const specifier of node.specifiers as Array<{ type: string; local: { name: string }; imported?: { name?: string; value?: string } }>) {
      if (specifier.type !== 'ImportSpecifier') continue
      const importedName = specifier.imported?.name ?? specifier.imported?.value ?? ''
      imported.set(specifier.local.name, `${importedName} @ ${from}`)
    }
  })
  const line = (node: Node) => ((node as { loc?: { start: { line: number } } }).loc?.start.line ?? 0)
  const constants = stringConstants(ast.program)
  walk(ast.program, node => {
    if (node.type !== 'JSXOpeningElement') return
    const element = node as unknown as { name: { type: string; name?: string }; attributes: JsxAttribute[] }
    if (element.name.type !== 'JSXIdentifier' || !element.name.name) return
    const attribute = element.attributes.find(attr => attr.type === 'JSXAttribute' && attr.name.name === 'className') as JsxAttribute | undefined
    const tokens = attribute ? classNameTokens(attribute.value, constants) : []
    const where = `${name}:${line(node)} <${element.name.name}>`
    // 原生容器不来自 import，必须在 origin 判断之前检查。
    if (/^(div|section|article)$/.test(element.name.name)) {
      const has = (pattern: RegExp) => tokens.some(token => pattern.test(` ${token}`))
      if (has(/(^|\s)rounded-\S+/) && has(/(^|\s)(border|ring)-/) && has(PANEL_SURFACE)) {
        violations.push({ id: 'hand-rolled-panel', message: `${where}：面板用 Frame 或 Card，不用 div 加圆角、边框与底色` })
      }
    }
    const origin = imported.get(element.name.name)
    if (!origin) return
    const [component, from] = origin.split(' @ ')
    if (from.startsWith('@/components/') && STYLE_OWNED.has(component)) {
      const heights = tokens.filter(token => STYLE_CLASSES[0][0].test(token))
      // 内容块按钮的高度只能写成 h-auto 加一个 min-h-*，两者成对出现（见 CONTENT_BLOCK_BUTTONS）。
      const contentBlock = component === 'Button' && CONTENT_BLOCK_BUTTONS.has(name) && heights.length > 0
      if (contentBlock) {
        const paired = heights.length === 2 && heights.includes('h-auto') && heights.some(token => /^min-h-\S+$/.test(token))
        if (!paired) violations.push({ id: 'content-block-height', message: `${where}：内容块按钮的高度只能写成 h-auto 加一个 min-h-*` })
      }
      for (const token of tokens) {
        const owned = STYLE_CLASSES.find(([pattern]) => pattern.test(token))
        // 多行文本域需要更高的最小高度，允许把最小高度写在部件上。
        if (owned && component === 'Textarea' && owned[1] === '高度' && /^\s*min-h-/.test(` ${token}`)) continue
        if (owned && owned[1] === '高度' && contentBlock) continue
        if (owned) violations.push({ id: 'style-owned-class', message: `${where}：${owned[1]}由风格拥有（${token}），改用 size / variant / spacing` })
      }
    }
    // 受控对话框没有触发器可交还焦点：内容部件用带焦点交还的 dialog-content，或者自己写出 onCloseAutoFocus。
    if (from.startsWith('@/components/') && DIALOG_CONTENTS.has(component) && from !== DIALOG_CONTENT_SOURCE && name !== DIALOG_CONTENT_WRAPPER
      && !element.attributes.some(attr => attr.type === 'JSXAttribute' && attr.name.name === 'onCloseAutoFocus')) {
      violations.push({ id: 'dialog-content-without-return-focus', message: `${where}：受控对话框的内容部件从 @/components/dialog-content 取；要自己决定焦点去向时写出 onCloseAutoFocus` })
    }
    // 通栏表头的对话框自己安排页眉与正文的留白，只在 EDGE_TO_EDGE_DIALOGS 里登记过的文件放开。
    const edgeToEdge = EDGE_TO_EDGE_DIALOGS.has(name) && (component === 'DialogContent' || component === 'DialogHeader')
    if (from.startsWith('@/components/') && PADDING_SLOTS.has(component) && !edgeToEdge) {
      for (const token of tokens) {
        if (!PADDING_CLASS.test(` ${token}`)) continue
        if (component === 'FramePanel' && token === 'p-0') continue
        violations.push({ id: 'slot-padding', message: `${where}：槽位内边距由容器决定（${token}），密度用 Card size / Frame spacing` })
      }
    }
    if (from === '@/components/reui/badge' && component === 'Badge' && !element.attributes.some(attr => attr.type === 'JSXAttribute' && attr.name.name === 'variant')) {
      violations.push({ id: 'badge-without-variant', message: `${where}：省略 variant 会得到实色品牌底，请显式写出 variant` })
    }
    if (/^(div|section|article)$/.test(element.name.name) || (!origin && element.name.name === 'div')) {
      const has = (pattern: RegExp) => tokens.some(token => pattern.test(` ${token}`))
      if (has(/(^|\s)rounded-\S+/) && has(/(^|\s)(border|ring)-/) && has(PANEL_SURFACE)) {
        violations.push({ id: 'hand-rolled-panel', message: `${where}：面板用 Frame 或 Card，不用 div 加圆角、边框与底色` })
      }
    }
  })
  return violations
}

describe('界面约定', () => {
  const all = Object.entries(SOURCES)
  const files = all
    .filter(([name]) => !isLibraryFile(name) && !name.includes('.test.'))
    .map(([name, source]) => ({ name, source, lines: source.split(/\r?\n/) }))

  it('扫描到全部页面与共享组件源码', () => {
    expect(files.length).toBeGreaterThan(20)
    expect(files.some(file => file.name === './App.tsx')).toBe(true)
  })

  for (const rule of LINE_RULES) {
    it(`${rule.id}：${rule.hint}`, () => {
      const violations: string[] = []
      for (const { name, lines } of files) {
        if (rule.allowlist?.has(name)) continue
        lines.forEach((raw, index) => {
          const line = rule.prepare ? rule.prepare(raw) : raw
          if (rule.pattern.test(line)) violations.push(`${name}:${index + 1} ${raw.trim().slice(0, 120)}`)
        })
      }
      expect(violations).toEqual([])
    })
  }

  it('部件与槽位上不写风格拥有的尺寸类，面板不用 div 手写', () => {
    const violations = files.flatMap(({ name, source }) => checkJsxAst(name, source).map(v => v.message))
    expect(violations).toEqual([])
  })

  it('内容块按钮的高度只放行成对的 h-auto 与 min-h-*，同文件的字符串常量也算数', () => {
    const source = (height: string) => [
      "import { Button } from '@/components/ui/button'",
      `const SHAPE = '${height}'`,
      'export const Tile = () => <Button variant="link" className={cn(SHAPE, tileLook(tile), \'opacity-40\')} />',
    ].join('\n')
    const ids = (name: string, height: string) => checkJsxAst(name, source(height)).map(v => v.id)
    const mapRows = './pages/admin/map/components/MapRows.tsx'
    expect(ids(mapRows, 'h-auto min-h-[34px] w-full')).toEqual([])
    expect(ids(mapRows, 'min-h-[34px]')).toEqual(['content-block-height'])
    expect(ids(mapRows, 'h-auto min-h-[34px] h-40')).toEqual(['content-block-height'])
    expect(ids('./pages/admin/users/Other.tsx', 'h-auto min-h-[34px]')).toEqual(['style-owned-class', 'style-owned-class'])
  })

  it('受控对话框的内容部件从 dialog-content 取，或者自己写出 onCloseAutoFocus', () => {
    const page = (source: string, extra = '') => [
      `import { DialogContent } from '${source}'`,
      `export const Panel = () => <DialogContent${extra} className="sm:max-w-md" />`,
    ].join('\n')
    const other = './pages/admin/users/Other.tsx'
    expect(checkJsxAst(other, page(DIALOG_CONTENT_SOURCE))).toEqual([])
    expect(checkJsxAst(other, page('@/components/ui/dialog', ' onCloseAutoFocus={focusBack}'))).toEqual([])
    expect(checkJsxAst(other, page('@/components/ui/dialog')).map(v => v.id)).toEqual(['dialog-content-without-return-focus'])
  })

  it('只有登记过的对话框可以自己安排页眉与正文的留白', () => {
    const page = [
      "import { DialogContent, DialogHeader } from '@/components/dialog-content'",
      'export const Detail = () => <DialogContent className="p-0"><DialogHeader className="px-4" /></DialogContent>',
    ].join('\n')
    expect(checkJsxAst('./pages/admin/map/components/DetailDialog.tsx', page)).toEqual([])
    expect(checkJsxAst('./pages/admin/users/Other.tsx', page).map(v => v.id)).toEqual(['slot-padding', 'slot-padding'])
  })

  it('安装产物不得手改', () => {
    // 注册表内容是纯英文的；出现中文说明有人把项目文案写进了 components/ui 或 components/reui。
    const edited = all
      .filter(([name]) => isLibraryFile(name) && !name.includes('.test.'))
      .filter(([, source]) => /[\u4e00-\u9fff]/.test(source))
      .map(([name]) => name)
    expect(edited).toEqual([])
  })

  it('components.json 指向 ReUI 风格、注册表与本项目目录', () => {
    const raw = Object.values(CONFIG_TEXT)[0]
    expect(raw).toBeTruthy()
    const config = JSON.parse(raw) as {
      style: string
      registries: Record<string, string>
      tsx: boolean
      iconLibrary: string
      tailwind: { css: string }
      aliases: { ui: string; utils: string }
    }
    expect(config.style).toBe('radix-nova')
    expect(config.registries['@reui']).toBe('https://reui.io/r/{style}/{name}.json')
    expect(config.tsx).toBe(true)
    expect(config.iconLibrary).toBe('lucide')
    expect(config.tailwind.css).toBe('apps/web/src/index.css')
    expect(config.aliases.ui).toBe('@/components/ui')
    expect(config.aliases.utils).toBe('@/lib/utils')
  })
})
