import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AdminKnowledgePage, AdminKnowledgeView, SharedLibraryStack, SharedLibraryTable } from './AdminKnowledgePage'
import { CreateLibraryDialog, GrantsDialog, GrantEditor } from './AdminKnowledgeDialogs'
import { normalizeLibrary, type KnowledgeGrant, type KnowledgeMember, type SharedLibrary } from './adminKnowledgeApi'
import {
  adminKnowledgeReducer,
  initialAdminKnowledgeState,
  type AdminKnowledgeEvent,
  type AdminKnowledgeState,
  type CreateSession,
  type GrantsEditing,
  type GrantsSession,
} from './adminKnowledgeFlow'
// 只读接线源码，不执行 App（它会请求登录态）。
import routeChunksSource from '@/lib/route-chunks.tsx?raw'
import pageSource from './AdminKnowledgePage.tsx?raw'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

// node 环境直通 Radix Portal：弹窗正文只在打开时挂载，这样才能静态渲染真实的 Dialog 与里面的控件。
vi.mock('radix-ui', async importOriginal => {
  const actual = await importOriginal<typeof import('radix-ui')>()
  const React = await import('react')
  const Portal = ({ children }: { children?: ReactNode }) => React.createElement(React.Fragment, null, children)
  return { ...actual, Dialog: { ...actual.Dialog, Portal } }
})

/**
 * 徽章与提示条在这里只核对“页面传了哪个变体”：换成把变体写成 data-variant 的替身。
 * 安装版的类名会随风格更新而变，不拿它当断言；组件本身的渲染由 primitives.render.test.ts 覆盖。
 */
vi.mock('@/components/reui/badge', async () => {
  const React = await import('react')
  const Badge = ({ variant, children }: { variant?: string; children?: ReactNode }) =>
    React.createElement('span', { 'data-slot': 'badge', 'data-variant': variant }, children)
  return { Badge }
})
vi.mock('@/components/reui/alert', async () => {
  const React = await import('react')
  const part = (slot: string) => ({ children }: { children?: ReactNode }) => React.createElement('div', { 'data-slot': slot }, children)
  const Alert = ({ variant, children }: { variant?: string; children?: ReactNode }) =>
    React.createElement('div', { 'data-slot': 'alert', 'data-variant': variant }, children)
  return { Alert, AlertTitle: part('alert-title'), AlertDescription: part('alert-description'), AlertAction: part('alert-action') }
})

beforeAll(() => { vi.stubGlobal('HTMLElement', class HTMLElement {}) })
afterAll(() => vi.unstubAllGlobals())

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

const members: KnowledgeMember[] = [
  { id: 2, username: 'wx100001', name: '张三' },
  { id: 3, username: 'wx100002', name: '李四' },
  { id: 4, username: 'wx100003', name: null },
]

const lib = (patch: Record<string, unknown> = {}): SharedLibrary => normalizeLibrary({
  id: A, name: '产品常见问题', description: '售前与售后的高频问题', kind: 'shared', revision: 3, state: 'ready', grants: [], ...patch,
})!
const grant = (userId: number, access: KnowledgeGrant['access'] = 'read'): KnowledgeGrant => ({ userId, access })

const run = (state: AdminKnowledgeState, ...events: AdminKnowledgeEvent[]) => events.reduce(adminKnowledgeReducer, state)
const load = (seq: number, libraries: SharedLibrary[] = [], list: KnowledgeMember[] = members, hidden = 0): AdminKnowledgeEvent =>
  ({ type: 'load-succeeded', seq, libraries, members: list, hidden })
const loaded = (libraries: SharedLibrary[] = [], list: KnowledgeMember[] = members, hidden = 0) =>
  run(initialAdminKnowledgeState(), load(1, libraries, list, hidden))
const editing = (library: SharedLibrary, list: KnowledgeMember[] = members): AdminKnowledgeState & { grants: GrantsEditing } =>
  run(run(loaded([library], list), { type: 'open-grants', libraryId: library.id }), load(2, [library], list)) as AdminKnowledgeState & { grants: GrantsEditing }
const creating = (patch: Partial<CreateSession> = {}): CreateSession =>
  ({ open: true, name: '', description: '', rows: [], errors: {}, busy: false, lock: null, failure: null, ...patch })

const noop = async () => {}

function view(state: AdminKnowledgeState) {
  return renderToStaticMarkup(createElement(AdminKnowledgeView, { state, dispatch: vi.fn(), submitCreate: vi.fn(noop), saveGrants: vi.fn(noop) }))
}
const createDialog = (session: CreateSession, list: KnowledgeMember[] = members) => renderToStaticMarkup(createElement(CreateLibraryDialog, {
  session, members: list, onOpenChange: vi.fn(), onField: vi.fn(), onGrants: vi.fn(), onErrors: vi.fn(), onSubmit: vi.fn(noop),
}))
const grantsDialog = (session: GrantsSession | null, list: KnowledgeMember[] = members) => renderToStaticMarkup(createElement(GrantsDialog, {
  session, members: list, onOpenChange: vi.fn(), onReload: vi.fn(), onChange: vi.fn(), onSubmit: vi.fn(noop),
}))
/** 授权满 200 行时的编辑器：只为核对上限说明。 */
const editor200 = () => renderToStaticMarkup(createElement(GrantEditor, {
  rows: Array.from({ length: 200 }, (_, index) => grant(index + 1)), members: [], disabled: false, onChange: vi.fn(),
}))

const count = (html: string, text: string) => html.split(text).length - 1
/**
 * 含指定片段的第一个按钮的开始标签，用来断言禁用状态与无障碍属性。
 * 找不到按钮时直接判失败：否则「没有禁用」这类否定断言会在按钮根本没渲染时照样通过。
 */
function buttonTag(html: string, needle: string): string {
  const at = html.indexOf(needle)
  if (at < 0) throw new Error(`没有找到「${needle}」按钮`)
  const start = html.lastIndexOf('<button', at)
  return html.slice(start, html.indexOf('>', start) + 1)
}
/** 所有含指定片段的按钮的开始标签。 */
function buttonTags(html: string, needle: string): string[] {
  return html.split('<button').filter(part => part.includes(needle)).map(part => part.slice(0, part.indexOf('>')))
}
/** 含指定文字的徽章的开始标签：读出页面给它传的变体。找不到时直接判失败。 */
function badgeTag(html: string, label: string): string {
  const at = html.indexOf(`>${label}</span>`)
  if (at < 0) throw new Error(`没有找到「${label}」徽章`)
  const start = html.lastIndexOf('<span', at)
  return html.slice(start, html.indexOf('>', start) + 1)
}

describe('共享知识库页面', () => {
  it('首屏：标题、说明、刷新中与骨架；列表读出来之前不能新建，也没有弹窗', () => {
    const html = view(initialAdminKnowledgeState())
    expect(html).toContain('共享知识库')
    expect(html).toContain('检查知识服务与全平台使用情况')
    expect(html).toContain('data-slot="frame"')
    expect(count(html, 'data-slot="skeleton"')).toBe(5)
    expect(buttonTag(html, '>刷新中</button>')).toContain('disabled=""')
    expect(buttonTag(html, '>新建共享库</button>')).toContain('disabled=""')
    expect(html).toContain('正在加载共享库列表')
    expect(html).toContain('aria-live="polite"')
    expect(html).not.toContain('data-slot="table"')
    expect(html).not.toContain('data-slot="dialog-content"')
  })

  it('有共享库时：宽屏表格与窄屏堆叠两种版式都渲染，由断点切换；表格在面板内可横向滚动', () => {
    const html = view(loaded([lib({ grants: [grant(2), grant(3, 'manage')] })]))
    expect(SharedLibraryTable).toBeTypeOf('function')
    expect(SharedLibraryStack).toBeTypeOf('function')
    // 断点是这里唯一按类名核对的地方：宽屏表格、窄屏堆叠，同一时刻只显示一种。
    expect(html).toContain('class="hidden xl:block"')
    expect(html).toContain('class="p-4 xl:hidden"')
    // 安装版 Table 自带横向滚动容器；外层 FramePanel 不留内边距，页面本身不会横向滚动。
    expect(count(html, 'data-slot="table-container"')).toBe(1)
    expect(html).toContain('>共享库列表</caption>')
    expect(html).toContain('aria-label="共享库列表"')
    expect(html).toContain('2 人已授权')
    // ID 显示在名称下面，方便核对与反馈时指认。
    expect(html).toContain(`>${A}</span>`)
    expect(html).toContain('售前与售后的高频问题')
    expect(html).toContain('>1 个</span>')
  })

  it('已就绪的库在两种版式里各有一个可点、带可访问名称的「成员授权」', () => {
    const html = view(loaded([lib()]))
    expect(count(html, 'aria-label="成员授权：产品常见问题"')).toBe(2)
    expect(count(html, `data-library-grants="${A}"`)).toBe(2)
    expect(count(html, 'data-library-action="table"')).toBe(1)
    expect(count(html, 'data-library-action="narrow"')).toBe(1)
    for (const tag of buttonTags(html, 'aria-label="成员授权：产品常见问题"')) expect(tag).not.toContain('disabled=""')
    expect(count(html, '>已就绪</span>')).toBe(2)
    expect(badgeTag(html, '已就绪')).toContain('data-variant="outline"')
  })

  it('待核对的库显示警告徽章，「成员授权」禁用并用可见文字说明原因', () => {
    const html = view(loaded([lib({ id: B, name: '待确认的库', state: 'pending', grants: [grant(2)] })]))
    expect(count(html, '>待确认的库</span>')).toBe(2)
    expect(count(html, '>待核对</span>')).toBe(2)
    expect(badgeTag(html, '待核对')).toContain('data-variant="warning-light"')
    expect(count(html, '>待核对后可授权</span>')).toBe(2)
    // 表格与堆叠各有一处说明，id 不重复，各自关联到自己那一行的按钮。
    expect(count(html, 'aria-describedby="admin-library-lock-' + B + '"')).toBe(1)
    expect(count(html, 'aria-describedby="admin-library-lock-narrow-' + B + '"')).toBe(1)
    expect(count(html, 'id="admin-library-lock-' + B + '"')).toBe(1)
    expect(count(html, 'id="admin-library-lock-narrow-' + B + '"')).toBe(1)
    // 这个库没有任何可点的入口。
    expect(html).not.toContain('data-library-grants=')
    const locked = buttonTags(html, 'aria-describedby="admin-library-lock-')
    expect(locked).toHaveLength(2)
    for (const tag of locked) expect(tag).toContain('disabled=""')
  })

  it('授权数据识别不了的库标成数据异常，同样不给入口', () => {
    const html = view(loaded([lib({ grants: [{ userId: 2, access: 'write' }] })]))
    expect(count(html, '>数据异常</span>')).toBe(2)
    expect(badgeTag(html, '数据异常')).toContain('data-variant="destructive-light"')
    expect(count(html, '>暂不能修改授权</span>')).toBe(2)
    expect(html).not.toContain('data-library-grants=')
  })

  it('列表为空：空态里是唯一的主操作，标题栏不再放第二个', () => {
    const html = view(loaded())
    expect(html).toContain('还没有共享库')
    expect(html).toContain('新建一个共享库，再为成员授权')
    expect(count(html, 'data-library-create')).toBe(1)
    expect(buttonTag(html, '>新建共享库</button>')).not.toContain('disabled=""')
    expect(html).not.toContain('data-slot="table"')
  })

  it('首次加载失败：就地提示原因与重试，不显示表格', () => {
    const state = run(initialAdminKnowledgeState(), { type: 'load-failed', seq: 1, message: '共享库列表加载失败，请稍后重试' })
    const html = view(state)
    expect(html).toContain('共享库列表加载失败')
    expect(html).toContain('共享库列表加载失败，请稍后重试')
    expect(html).toContain('data-slot="alert" data-variant="destructive"')
    expect(buttonTag(html, '>重试</button>')).not.toContain('disabled=""')
    expect(html).not.toContain('data-slot="table"')
    expect(html).not.toContain('data-slot="skeleton"')
  })

  it('已有数据时刷新失败：旧列表保留并提示；刷新进行中禁用刷新并播报', () => {
    const failed = run(loaded([lib()]), { type: 'refresh' }, { type: 'load-failed', seq: 2, message: '网络异常' })
    const html = view(failed)
    expect(html).toContain('刷新失败，当前显示上次读取的结果')
    expect(html).toContain('网络异常')
    expect(html).toContain(`data-library-grants="${A}"`)
    expect(buttonTag(html, '>重试</button>')).not.toContain('disabled=""')

    const refreshing = view(run(loaded([lib()]), { type: 'refresh' }))
    expect(refreshing).toContain('正在刷新共享库列表')
    expect(buttonTag(refreshing, '>刷新中</button>')).toContain('disabled=""')
    // 刷新时授权入口仍在：点击后弹窗会再读一次最新数据，不会拿旧授权去改。
    expect(refreshing).toContain(`data-library-grants="${A}"`)
  })

  it('有共享库数据不完整时提示条数；提示只谈共享库，不提其它类型的记录', () => {
    const html = view(loaded([lib()], members, 2))
    expect(html).toContain('部分共享库没有显示')
    expect(html).toContain('有 2 个共享库的数据不完整')
    expect(html).not.toContain('私有')
    expect(view(loaded([lib()], members, 0))).not.toContain('部分共享库没有显示')
  })

  it('壳层接线：/admin/knowledge 指向管理员共享知识库页；列表按请求号读取，授权带着版本号保存', () => {
    expect(AdminKnowledgePage).toBeTypeOf('function')
    // 路由分包表在 lib/route-chunks.tsx：/admin/knowledge 指向管理员专用页面，不装载成员侧的知识库页。
    expect(routeChunksSource).toContain("'/admin/knowledge': chunk(() => import('@/pages/admin/knowledge/AdminKnowledgePage').then(m => ({ default: m.AdminKnowledgePage })))")
    expect(routeChunksSource).not.toContain("'/admin/knowledge': chunk(() => import('@/pages/admin/knowledge/KnowledgePage')")
    expect(pageSource).toContain("if (load.status !== 'pending') return")
    expect(pageSource).toContain("dispatch({ type: 'load-succeeded', seq, ...result })")
    expect(pageSource).toContain("dispatch({ type: 'load-failed', seq, message: classifyKnowledgeError(error, KNOWLEDGE_FALLBACKS.list).message })")
    expect(pageSource).toContain('controller.abort()')
    expect(pageSource).toContain('await saveLibraryGrants(session.libraryId, input)')
    expect(pageSource).toContain("dispatch({ type: 'grants-succeeded' })")
    expect(pageSource).toContain("dispatch({ type: 'create-succeeded' })")
    // 页面本身只是「状态 + 请求」包着视图。
    expect(pageSource).toContain('<AdminKnowledgeView state={state} dispatch={dispatch} submitCreate={submitCreate} saveGrants={saveGrants} />')
  })
})

describe('新建共享库弹窗', () => {
  it('空白表单：名称必填、描述选填、默认不授权任何成员', () => {
    const html = createDialog(creating())
    expect(html).toContain('data-slot="dialog-content"')
    expect(html).toContain('新建共享库')
    expect(html).toContain('for="admin-library-name"')
    expect(html).toContain('>成员授权</legend>')
    expect(html).toContain('还没有授权的成员')
    expect(html).toContain('默认不授权任何成员')
    expect(html).toContain('0 / 200')
    expect(buttonTag(html, '>新建</button>')).not.toContain('disabled=""')
    expect(buttonTag(html, '>取消</button>')).not.toContain('disabled=""')
    // 「添加成员」是一个弹出选择器，不是原生控件。
    expect(buttonTag(html, '>添加成员</button>')).toContain('aria-haspopup="dialog"')
    expect(html).not.toContain('全部移除')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('<input type="checkbox"')
  })

  it('已选成员：每行有带可访问名称的权限选择与移除按钮，可以全部移除', () => {
    const html = createDialog(creating({ name: '产品常见问题', rows: [grant(2), grant(3, 'manage'), grant(4)] }))
    expect(html).toContain('张三（wx100001）')
    expect(html).toContain('李四（wx100002）')
    expect(html).toContain('>wx100003</span>')
    expect(count(html, 'data-grant-user=')).toBe(3)
    expect(count(html, 'role="combobox"')).toBe(3)
    // 触发器上有可访问名称，也直接显示当前的权限级别（Radix Select 的选项在弹层里，静态渲染不输出）。
    expect(count(html, 'aria-label="张三（wx100001）的权限"')).toBe(1)
    expect(count(html, 'aria-label="李四（wx100002）的权限"')).toBe(1)
    expect(count(html, '>可读</span>')).toBe(2)
    expect(count(html, '>可管理</span>')).toBe(1)
    expect(count(html, 'aria-label="移除张三（wx100001）的授权"')).toBe(1)
    expect(buttonTag(html, 'aria-label="移除李四（wx100002）的授权"')).not.toContain('disabled=""')
    expect(buttonTag(html, '>全部移除</button>')).not.toContain('disabled=""')
    expect(html).toContain('3 / 200')
  })

  it('校验错误就近显示，并关联到出错的控件', () => {
    const html = createDialog(creating({
      name: '字'.repeat(81), description: '字'.repeat(241), errors: { name: '名称最多 80 个字', description: '描述最多 240 个字' },
    }))
    expect(html).toContain('名称最多 80 个字')
    expect(html).toContain('描述最多 240 个字')
    expect(count(html, 'aria-invalid="true"')).toBe(2)
    expect(html).toContain('aria-describedby="admin-library-name-error"')
    expect(html).toContain('aria-describedby="admin-library-description-error"')
    expect(html).toContain('id="admin-library-name-error"')
    expect(html).toContain('id="admin-library-description-error"')
    expect(count(html, 'role="alert"')).toBe(2)
  })

  it('提交中：主按钮换成加载指示，取消与右上角关闭都禁用', () => {
    const html = createDialog(creating({ name: '产品常见问题', busy: true }))
    expect(buttonTag(html, '>正在新建…</button>')).toContain('disabled=""')
    expect(html).toContain('aria-label="加载中"')
    expect(buttonTag(html, '>取消</button>')).toContain('disabled=""')
    expect(buttonTag(html, '>添加成员</button>')).toContain('disabled=""')
    expect(html).toContain('aria-busy="true"')
    // 进行中不能从右上角关掉。
    expect(html).not.toContain('>Close</span>')
  })

  it('library_pending：警示条说明并提示联系维护人员，表单锁定，不能再次提交', () => {
    const html = createDialog(creating({
      name: '产品常见问题', lock: 'pending',
      failure: { kind: 'pending', message: '共享库还在等待上游确认创建结果', uncertain: false },
    }))
    expect(html).toContain('暂不能新建共享库')
    expect(html).toContain('为避免重复创建，这次不再提交；请联系维护人员核对后再试')
    // 提示条用的是警告变体，不是表示出错的红色。
    expect(html).toContain('data-variant="warning"')
    expect(html).not.toContain('data-variant="destructive"')
    expect(buttonTag(html, '>新建</button>')).toContain('disabled=""')
    expect(buttonTag(html, '>关闭</button>')).not.toContain('disabled=""')
    expect(html).not.toContain('>取消</button>')
    // 两个输入框、「添加成员」与提交按钮一并锁定；刚才填的内容留着供核对。
    expect(count(html, 'disabled=""')).toBe(4)
    expect(html).toContain('value="产品常见问题"')
  })

  it('结果未确认：同样锁定，提示先刷新列表确认是否已创建', () => {
    const html = createDialog(creating({
      name: '产品常见问题', lock: 'uncertain', failure: { kind: 'error', message: '新建共享库失败，请稍后重试', uncertain: true },
    }))
    expect(html).toContain('创建结果未确认')
    expect(html).toContain('请关闭窗口并刷新列表，确认共享库是否已创建')
    expect(buttonTag(html, '>新建</button>')).toContain('disabled=""')
  })

  it('其它失败：红色提示保留服务端说明，仍可修改后重试', () => {
    const html = createDialog(creating({
      name: '产品常见问题', failure: { kind: 'error', message: '知识库已存在，请刷新后查看', uncertain: false },
    }))
    expect(html).toContain('新建共享库失败')
    expect(html).toContain('知识库已存在，请刷新后查看')
    expect(html).toContain('data-variant="destructive"')
    expect(buttonTag(html, '>新建</button>')).not.toContain('disabled=""')
    expect(html).not.toContain('不再提交')
  })

  it('没有可授权的成员、或全部已添加、或已满时：「添加成员」禁用并说明原因', () => {
    const empty = createDialog(creating(), [])
    expect(buttonTag(empty, '>添加成员</button>')).toContain('disabled=""')
    expect(empty).toContain('当前没有可授权的成员')
    const all = createDialog(creating({ rows: members.map(member => grant(member.id)) }))
    expect(buttonTag(all, '>添加成员</button>')).toContain('disabled=""')
    expect(all).toContain('可授权的成员都已添加')
    const full = editor200()
    expect(buttonTag(full, '>添加成员</button>')).toContain('disabled=""')
    expect(full).toContain('最多授权 200 名成员')
    expect(count(full, 'data-grant-user=')).toBe(200)
  })
})

describe('成员授权弹窗', () => {
  it('没有打开的弹窗时不渲染任何内容', () => {
    expect(grantsDialog(null)).toBe('')
  })

  it('打开后先读取：骨架与读屏播报，读取完成前不能保存', () => {
    const state = run(loaded([lib()]), { type: 'open-grants', libraryId: A })
    const html = grantsDialog(state.grants)
    expect(html).toContain('data-slot="dialog-content"')
    expect(html).toContain('成员授权')
    expect(html).toContain('产品常见问题')
    expect(html).toContain('正在读取最新授权')
    expect(count(html, 'data-slot="skeleton"')).toBe(3)
    expect(buttonTag(html, '>保存</button>')).toContain('disabled=""')
    expect(buttonTag(html, '>取消</button>')).not.toContain('disabled=""')
    // 标题固定、正文滚动靠布局类实现，不在这里按类名断言，留给真实浏览器核对。
  })

  it('读取失败：提示与重试；共享库已不在列表里时不提供重试', () => {
    const retryable = run(run(loaded([lib()]), { type: 'open-grants', libraryId: A }), { type: 'load-failed', seq: 2, message: '网络异常' })
    const html = grantsDialog(retryable.grants)
    expect(html).toContain('授权读取失败')
    expect(html).toContain('网络异常')
    expect(buttonTag(html, '>重试</button>')).not.toContain('disabled=""')
    expect(html).not.toContain('>保存</button>')
    expect(html).toContain('>关闭</button>')

    const gone = run(run(loaded([lib()]), { type: 'open-grants', libraryId: A }), load(2, []))
    const missing = grantsDialog(gone.grants)
    expect(missing).toContain('这个共享库已不在列表里')
    expect(missing).not.toContain('>重试</button>')
    expect(missing).toContain('>关闭</button>')
  })

  it('编辑：每一行都能改权限、能移除，可以保存', () => {
    const html = grantsDialog(editing(lib({ grants: [grant(2, 'manage'), grant(3)] })).grants)
    expect(count(html, 'data-grant-user=')).toBe(2)
    expect(count(html, 'aria-label="张三（wx100001）的权限"')).toBe(1)
    expect(count(html, 'aria-label="移除李四（wx100002）的授权"')).toBe(1)
    expect(buttonTag(html, '>保存</button>')).not.toContain('disabled=""')
    expect(buttonTag(html, 'aria-label="移除张三（wx100001）的授权"')).not.toContain('disabled=""')
    expect(buttonTag(html, '>全部移除</button>')).not.toContain('disabled=""')
    expect(buttonTag(html, '>添加成员</button>')).not.toContain('disabled=""')
    expect(html).not.toContain('重新加载')
    expect(html).not.toContain('data-slot="alert"')
  })

  it('授权里有已不在名单的成员：标出来，保存前必须移除', () => {
    const html = grantsDialog(editing(lib({ grants: [grant(2), grant(7, 'manage')] })).grants)
    expect(html).toContain('已不在可授权名单（ID 7）')
    expect(count(html, '>已不在名单</span>')).toBe(1)
    expect(badgeTag(html, '已不在名单')).toContain('data-variant="warning-light"')
    const save = buttonTag(html, '>保存</button>')
    expect(save).toContain('disabled=""')
    // 禁用的保存按钮把原因读出来。
    const described = /aria-describedby="([^"]+)"/.exec(save)?.[1]
    expect(described).toBeTruthy()
    expect(html).toContain(`id="${described}"`)
    expect(html).toContain('有 1 名成员已不在可授权名单，保存前请先移除')
    // 名单外的成员仍然可以移除。
    expect(buttonTag(html, 'aria-label="移除已不在可授权名单（ID 7）的授权"')).not.toContain('disabled=""')
  })

  it('共享库待核对：只读，说明原因，提供重新加载，没有保存', () => {
    const locked: GrantsEditing = {
      libraryId: A, libraryName: '产品常见问题', phase: 'editing', lock: 'pending', revision: null,
      rows: [grant(2, 'manage')], notice: null, busy: false, failure: null,
    }
    const html = grantsDialog(locked)
    expect(html).toContain('暂不能修改授权')
    expect(html).toContain('共享库创建后还没有得到上游确认，核对之后才能修改授权')
    // 授权行照常显示（只读），方便核对。
    expect(html).toContain('张三（wx100001）')
    expect(buttonTag(html, '>添加成员</button>')).toContain('disabled=""')
    expect(buttonTag(html, 'aria-label="移除张三（wx100001）的授权"')).toContain('disabled=""')
    expect(buttonTag(html, '>全部移除</button>')).toContain('disabled=""')
    // 权限选择器随行锁定。
    const trigger = buttonTags(html, 'aria-label="张三（wx100001）的权限"')[0]
    expect(trigger).toContain('disabled=""')
    expect(html).not.toContain('>保存</button>')
    expect(buttonTag(html, '>重新加载</button>')).not.toContain('disabled=""')
    expect(buttonTag(html, '>关闭</button>')).not.toContain('disabled=""')
  })

  it('版本冲突后：警示条说明这次没有保存，显示的是重新读取的授权', () => {
    const fresh = editing(lib({ revision: 5, grants: [grant(3, 'manage')] })).grants
    const html = grantsDialog({ ...fresh, notice: 'conflict' })
    expect(html).toContain('授权已被修改，这次没有保存')
    expect(html).toContain('你的改动没有保存，请核对后重新调整再保存')
    expect(html).toContain('李四（wx100002）')
    expect(count(html, '>可管理</span>')).toBe(1)
    expect(buttonTag(html, '>保存</button>')).not.toContain('disabled=""')
  })

  it('保存被明确拒绝：红色提示保留原因，可以继续修改；保存中按钮换成加载指示', () => {
    const rejected = editing(lib({ grants: [grant(2)] })).grants
    const html = grantsDialog({ ...rejected, failure: { kind: 'error', message: '当前操作较多，请稍后再试', uncertain: false } })
    expect(html).toContain('授权保存失败')
    expect(html).toContain('当前操作较多，请稍后再试')
    expect(buttonTag(html, '>保存</button>')).not.toContain('disabled=""')
    const busy = grantsDialog({ ...rejected, busy: true })
    expect(buttonTag(busy, '>正在保存…</button>')).toContain('disabled=""')
    expect(buttonTag(busy, '>取消</button>')).toContain('disabled=""')
    expect(busy).toContain('aria-busy="true"')
  })
})
