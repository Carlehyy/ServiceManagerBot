import { describe, expect, it } from 'vitest'
import { parse } from '@babel/parser'

/** 只依赖 Babel AST 的结构形状，不引入 @babel/types 的类型声明。 */
type Node = { type: string; [key: string]: unknown }
type JsxAttribute = { type: 'JSXAttribute'; name: { name: string }; value?: unknown }
type JsxOpening = Node & { name: { type: string; name?: string }; attributes: JsxAttribute[] }

/**
 * 界面约定守卫：本后台的界面统一走 ReUI（`components/reui` 原语 + ReUI 风格下的 `components/ui`）与 `index.css` 的语义令牌。
 * 规则见 DESIGN.md「最高优先级约束」。新增页面时若出现原生控件、手写面板、部件上的尺寸类、硬编码颜色或旧版私有变体，
 * 这条测试会指出位置。源码经 Vite 的 raw glob 读取，与生产构建同源。
 */
const SOURCES = import.meta.glob('./**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const CONFIG_TEXT = import.meta.glob('../../../components.json', { query: '?raw', import: 'default', eager: true })

/** 安装产物（components/ui、components/reui）负责渲染原生元素，不在此规则的扫描范围内；它们另有一条“不得手改”的检查。 */
const LIBRARY_PREFIXES = ['./components/ui/', './components/reui/']
// Only these localized UI Stacks sources may use their own controls and dimensions.
const chatLibrary = new Set([
  'file-intake',
  'attachment',
  'clarifying-question',
  'run-card',
  'jump-to-latest',
  'approval-request', 'citation-row', 'context-meter', 'message', 'prompt-composer-docked',
  'starter-cards', 'suggestions', 'thinking-state', 'tool-call',
].map(name => './components/uistacks/' + name + '.tsx'))
const isLibraryFile = (name: string) => LIBRARY_PREFIXES.some(prefix => name.startsWith(prefix))
/** 主题切换器需要按 .dark 切换太阳 / 月亮图标（shadcn 官方 dark-mode 示例的做法）。 */
const DARK_VARIANT_ALLOWLIST = new Set(['./components/theme-toggle.tsx'])
/**
 * 多行内容块按钮（作战地图条目、详情里的链接片、数字员工联系人、项目总览指标）：固定高度装不下两行内容，
 * 所以只有这些文件里的 Button 允许 h-auto 加 min-h-*（最小高度与同尺寸按钮相当）；圆角、字号、阴影照旧由风格拥有。
 * 新增这类按钮先在 DESIGN.md「最高优先级约束」登记理由，再把文件加进来。
 */
const CONTENT_BLOCK_BUTTONS = new Set(['./pages/admin/notes/BoardPanel.tsx', './pages/admin/map/components/MapRows.tsx', './pages/admin/map/components/bits.tsx', './pages/admin/digital-employee/EmployeeContacts.tsx', './pages/admin/projects/ProjectHome.tsx', './pages/admin/projects/team-chat/Contacts.tsx'])
/** 通栏表头的对话框：正文要贴着对话框边缘滚动，所以内容区不写内边距，页眉与正文各自留白。 */
const EDGE_TO_EDGE_DIALOGS = new Set(['./pages/admin/map/components/DetailDialog.tsx'])
/** 受控对话框的内容部件：只有 dialog-content 这一处会在关闭后把焦点交还给触发元素。 */
const DIALOG_CONTENTS = new Set(['DialogContent', 'AlertDialogContent'])
const DIALOG_CONTENT_SOURCE = '@/components/dialog-content'
const DIALOG_CONTENT_WRAPPER = './components/dialog-content.tsx'
const OVERLAY_CONTENTS = new Set([...DIALOG_CONTENTS, 'SheetContent'])
const OTHER_PORTAL_CONTENTS = new Set(['PopoverContent', 'DropdownMenuContent', 'SelectContent'])
const FORM_LAYOUT = new Set(['form', 'Field', 'FieldGroup'])
const FORM_CONTROLS = new Set([
  'input', 'textarea', 'select', 'Input', 'InputGroup', 'Textarea', 'SelectTrigger', 'Checkbox', 'Switch',
  'RadioGroup', 'RadioGroupItem', 'ComboboxInput', 'CommandInput',
])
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
    pattern: /<(?:table|thead|tbody|tr|th|td|hr|dialog|progress)\b/,
    hint: '分别使用 Table / Separator / Dialog / Avatar / Progress 等组件，不要直接写原生结构元素',
  },
  {
    id: 'content-image',
    pattern: /<img\b/,
    hint: '头像用 Avatar，只有聊天附件正文展示原图，保留原图比例和浏览器懒加载',
    allowlist: new Set(['./pages/admin/projects/team-chat/Attachment.tsx', './components/assistant-chat/AssistantFiles.tsx']),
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
function walk(node: Node, visit: (node: Node, parent?: Node) => void | false, parent?: Node) {
  if (visit(node, parent) === false) return
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue
    if (Array.isArray(value)) value.forEach(child => child && typeof child.type === 'string' && walk(child as Node, visit, node))
    else if (value && typeof (value as Node).type === 'string') walk(value as Node, visit, node)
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

function classesOf(element: JsxOpening) {
  return element.attributes.find(attr => attr.type === 'JSXAttribute' && attr.name.name === 'className')?.value as Node | undefined
}

/** 分开检查 cn() 和条件表达式的布局，条件分支的 padding 不能替别的分支兜底。 */
function classOptions(node: Node | undefined, values: Map<string, Node>, resolving = new Set<string>()): string[][] {
  if (!node) return [[]]
  switch (node.type) {
    case 'JSXExpressionContainer': return classOptions(node.expression as Node, values, resolving)
    case 'StringLiteral': return [String(node.value).split(/\s+/).filter(Boolean)]
    case 'Identifier': {
      const name = String(node.name)
      return resolving.has(name) ? [[]] : classOptions(values.get(name), values, new Set([...resolving, name]))
    }
    case 'ConditionalExpression':
      return [node.consequent, node.alternate].flatMap(part => classOptions(part as Node, values, resolving))
    case 'LogicalExpression':
      return [node.operator === '&&' ? undefined : node.left as Node, node.right as Node]
        .flatMap(part => classOptions(part, values, resolving))
    case 'TemplateLiteral':
      return [(node.quasis as Array<{ value: { cooked: string | null } }>)
        .flatMap(part => (part.value.cooked ?? '').split(/\s+/).filter(Boolean))]
    case 'CallExpression':
      if ((node.callee as Node).name === 'cn') {
        return (node.arguments as Node[]).reduce<string[][]>((options, argument) =>
          options.flatMap(left => classOptions(argument, values, resolving).map(right => [...left, ...right])), [[]])
      }
  }
  return [[]]
}

const SCROLL_CLASS = /(?:^|:)overflow(?:-[xy])?-(?:auto|scroll)$/
const PADDING_SIDES: Record<string, string> = {
  p: 'trbl', px: 'rl', py: 'tb', pt: 't', pr: 'r', pb: 'b', pl: 'l', ps: 'l', pe: 'r',
}

function hasFocusClearance(tokens: string[]) {
  const sides = new Set<string>()
  for (const token of tokens) {
    const padding = /^(.*:)?!?(p[xytrblse]?)-(.+?)!?$/.exec(token)
    if (!padding) continue
    const [, variant, direction, size] = padding
    const pixels = size === 'px' ? 1 : /^\[\d+(?:\.\d+)?px\]$/.test(size) ? parseFloat(size.slice(1)) : Number(size) * 4
    // 基础和各响应式状态都要留足空间；小于 4px 的覆盖不能被另一行类名掩盖。
    if (!(pixels >= 4)) return false
    if (!variant) for (const side of PADDING_SIDES[direction]) sides.add(side)
  }
  return sides.size === 4
}

function hasUnpaddedForm(
  body: Node, componentOf: (tag: string) => string, values: Map<string, Node>, parts: Map<string, Node>,
  visited = new Set<Node>(),
) {
  if (visited.has(body)) return false
  const trail = new Set([...visited, body])
  let hasForm = false
  walk(body, (node, parent) => {
    if (hasForm || node.type === 'JSXOpeningElement') return false
    if (node.type === 'JSXElement') {
      const element = node.openingElement as JsxOpening
      const component = componentOf(element.name.name ?? '')
      // 内层弹窗通过 Portal 渲染，有独立的裁切边界。
      if (node !== body && (OVERLAY_CONTENTS.has(component) || OTHER_PORTAL_CONTENTS.has(component))) return false
      if (node !== body && /^(?:div|form|section|article|FieldGroup)$/.test(component)) {
        const padded = classOptions(classesOf(element), values).every(classes =>
          hasFocusClearance(classes) && !classes.some(token => /(?:^|:)-m[xytrblse]?-/.test(token)))
        if (padded) return false
      }
      if (FORM_LAYOUT.has(component) || FORM_CONTROLS.has(component) || /Form$/.test(component)) hasForm = true
      const part = parts.get(component)
      if (!hasForm && part) hasForm = hasUnpaddedForm(part, componentOf, values, parts, trail)
    }
    if (parent?.type === 'JSXExpressionContainer' && node.type === 'Identifier') {
      const value = values.get(String(node.name))
      if (node.name === 'children' || (value && hasUnpaddedForm(value, componentOf, values, parts, trail))) hasForm = true
    }
  })
  return hasForm
}

function checkJsxAst(name: string, source: string): AstViolation[] {
  const violations: AstViolation[] = []
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] }) as unknown as { program: Node }
  const imported = new Map<string, string>()
  const parents = new WeakMap<Node, Node>()
  const values = new Map<string, Node>()
  const parts = new Map<string, Node>()
  walk(ast.program, (node, parent) => {
    if (parent) parents.set(node, parent)
    if (node.type === 'FunctionDeclaration' && node.id) {
      const id = String((node.id as Node).name)
      if (/^[A-Z]/.test(id)) parts.set(id, node.body as Node)
    }
    if (node.type === 'VariableDeclarator') {
      const id = node.id as Node
      const init = node.init as Node | undefined
      if (id.type === 'Identifier' && init && parent?.kind === 'const') {
        values.set(String(id.name), init)
        if (/^[A-Z]/.test(String(id.name)) && ['ArrowFunctionExpression', 'FunctionExpression'].includes(init.type)) {
          parts.set(String(id.name), init.body as Node)
        }
      }
    }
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
  const componentOf = (tag: string) => imported.get(tag)?.split(' @ ')[0] ?? tag
  function insideOverlay(node: Node) {
    for (let ancestor = parents.get(node); ancestor; ancestor = parents.get(ancestor)) {
      if (ancestor.type !== 'JSXElement') continue
      const opening = ancestor.openingElement as JsxOpening
      const tag = componentOf(opening.name.name ?? '')
      if (OTHER_PORTAL_CONTENTS.has(tag)) return false
      if (OVERLAY_CONTENTS.has(tag)) return true
    }
    return false
  }
  walk(ast.program, node => {
    if (node.type !== 'JSXOpeningElement') return
    const element = node as JsxOpening
    if (element.name.type !== 'JSXIdentifier' || !element.name.name) return
    const attribute = element.attributes.find(attr => attr.type === 'JSXAttribute' && attr.name.name === 'className') as JsxAttribute | undefined
    const tokens = attribute ? classNameTokens(attribute.value, constants) : []
    const where = `${name}:${line(node)} <${element.name.name}>`
    const body = parents.get(node)
    const tag = componentOf(element.name.name)
    // 输入框自己的内容可以滚动，外部的焦点环不会被它自己的 overflow 裁掉。
    if (body?.type === 'JSXElement' && !OVERLAY_CONTENTS.has(tag) && !FORM_CONTROLS.has(tag) && insideOverlay(body)) {
      const scrollLayouts = classOptions(classesOf(element), values).filter(classes => classes.some(token => SCROLL_CLASS.test(token)))
      if (scrollLayouts.some(classes => !hasFocusClearance(classes)) && hasUnpaddedForm(body, componentOf, values, parts)) {
        violations.push({ id: 'dialog-scroll-focus-clearance', message: `${where}：滚动表单正文四周需留至少 4px，保证焦点环和错误环完整（使用 px-1 py-1 或等效留白）` })
      }
    }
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
    .filter(([name]) => !isLibraryFile(name) && !chatLibrary.has(name) && !name.includes('.test.'))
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

  it('部件尺寸、弹窗留白和面板结构遵循 DESIGN.md', () => {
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

  describe('滚动弹窗的焦点和错误环留白', () => {
    const name = './pages/admin/users/Example.tsx'
    const fixture = (body: string, content = '<Input aria-invalid={invalid} />', dialog = 'Modal') => [
      "import { DialogContent as Modal } from '@/components/dialog-content'",
      "import { SheetContent } from '@/components/ui/sheet'",
      "import { Input } from '@/components/ui/input'",
      "import { Textarea } from '@/components/ui/textarea'",
      "const SCROLL_BODY = 'min-h-0 overflow-y-auto'",
      `export const Example = () => <${dialog}>`,
      `  <div className={${body}}>${content}</div>`,
      `</${dialog}>`,
    ].join('\n')
    const clipped = (source: string) => checkJsxAst(name, source).filter(v => v.id === 'dialog-scroll-focus-clearance')

    it.each([
      "'overflow-y-auto'",
      "'overflow-auto px-1'",
      "'overflow-scroll p-0.5'",
      "'overflow-y-auto p-1 sm:py-0'",
      "'overflow-y-auto p-1 pb-[2px]'",
      "cn(SCROLL_BODY, active && 'p-1')",
    ])('报告不足 4px 的滚动层和位置（%s）', body => {
      expect(clipped(fixture(body))).toEqual([{ id: 'dialog-scroll-focus-clearance', message: expect.stringContaining(`${name}:7 <div>`) }])
    })

    it.each([
      "cn(SCROLL_BODY, '-mx-1 px-1 py-1')",
      "'overflow-auto p-2 sm:px-4'",
      "wide ? 'overflow-y-auto p-2' : 'overflow-y-auto p-1'",
      "scroll ? 'overflow-y-auto p-1' : 'min-w-0'",
    ])('允许滚动时四周都有足量留白（%s）', body => {
      expect(clipped(fixture(body))).toEqual([])
    })

    it('检查表单控件、通过 children 传入的表单以及侧滑抽屉', () => {
      expect(clipped(fixture("'overflow-y-auto'", '{children}'))).toHaveLength(1)
      expect(clipped(fixture("'overflow-y-auto'", '<Input />', 'SheetContent'))).toHaveLength(1)
      expect(clipped(fixture("'overflow-y-auto'", '<form><Input /></form>'))).toHaveLength(1)
      expect(clipped(fixture("'overflow-y-auto'", '<GrantEditor />')
        + '\nfunction GrantEditor() { return <Input /> }')).toHaveLength(1)
      expect(clipped(fixture("'overflow-y-auto'", '{body}') + '\nconst body = <Input />')).toHaveLength(1)
      expect(clipped(fixture("'overflow-y-auto'", '<div className="-mx-1 p-1"><Input /></div>'))).toHaveLength(1)
    })

    it('允许弹窗自身留白、内层等效留白、只读正文和文本框内部滚动', () => {
      expect(clipped(fixture("'overflow-y-auto'", '<div className="p-1"><Input /></div>'))).toEqual([])
      expect(clipped(fixture("'overflow-y-auto'", '<p>处理记录</p>'))).toEqual([])
      expect(clipped(fixture("'min-w-0'", '<Textarea className="overflow-auto" />'))).toEqual([])
      expect(clipped(fixture("'min-w-0'").replace('<Modal>', '<Modal className="overflow-y-auto">'))).toEqual([])
    })
  })

  it('UI Stacks 只供超级助理聊天使用，组件内不接业务请求', () => {
    const imports = /['"][^'"]*?\buistacks\//
    for (const [name, source] of all) {
      if (name.startsWith('./components/uistacks/')) {
        expect(chatLibrary.has(name), name).toBe(true)
        expect(source, name).toMatch(/^\/\/ UI Stacks Pro/)
        expect(source, name).not.toMatch(/\bfetch\s*\(|\bimport\s*\(|\brequire\s*\(/)
        for (const [, dependency] of source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) {
          expect(['motion/react', 'react', 'lucide-react'], name).toContain(dependency)
        }
      } else if (!name.startsWith('./components/assistant-chat/')) {
        expect(source, name).not.toMatch(imports)
      }
    }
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
