import { createElement, Fragment, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { KnowledgePage } from './KnowledgePage'
import { DocumentsPanel, LibraryFrame, LibrariesFrame, SearchPanel, type DocumentsOutcome, type SearchOutcome } from './MemberViews'
import { PrivatePassphraseDialog, RemoveDocumentDialog, SharedUploadDialog } from './MemberDialogs'
import { libraryRows } from './memberFlow'
import type { KnowledgeDocument, KnowledgeLibrary, KnowledgeLibrariesResult, KnowledgeSearchResult } from './memberApi'
// 只读页面源码，锁定事件路径上的清理接线；不执行 App 或真实请求。
import pageSource from './KnowledgePage.tsx?raw'
import viewsSource from './MemberViews.tsx?raw'
import dialogsSource from './MemberDialogs.tsx?raw'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

// node 环境直通 Radix Portal，验证真实弹窗的字段与文案；不执行任何浏览器事件。
vi.mock('radix-ui', async importOriginal => {
  const actual = await importOriginal<typeof import('radix-ui')>()
  const React = await import('react')
  const Portal = ({ children }: { children?: ReactNode }) => React.createElement(Fragment, null, children)
  return {
    ...actual,
    Dialog: { ...actual.Dialog, Portal },
    AlertDialog: { ...actual.AlertDialog, Portal },
  }
})

beforeAll(() => { vi.stubGlobal('HTMLElement', class HTMLElement {}) })
afterAll(() => vi.unstubAllGlobals())

const PRIVATE_ID = '9c1f0d3a-1111-4222-8333-444455556666'
const SHARED_ID = '9c1f0d3a-7777-4222-8333-444455557777'
const privateLibrary = { id: PRIVATE_ID, name: '我的知识库', kind: 'private' as const, canManage: true }
const sharedReadOnly = { id: SHARED_ID, name: '网点服务规范', description: '团队共用', kind: 'shared' as const, canManage: false }
const sharedManage = { ...sharedReadOnly, id: 'another-lib', name: '产品手册', canManage: true }
const libraries = (state: KnowledgeLibrariesResult['private']['state'], shared = [sharedReadOnly]): KnowledgeLibrariesResult => ({
  private: state === 'unlocked' ? { state, library: privateLibrary, expiresAt: new Date(2026, 11, 20, 14, 35).getTime() } : { state },
  shared,
})
const noop = () => {}

const count = (html: string, text: string) => html.split(text).length - 1
const tableMarkup = (html: string) => html.match(/<table\b[^>]*>[\s\S]*?<\/table>/)?.[0] ?? ''
const listMarkup = (html: string, label: string) => html.match(new RegExp(`<ul(?=[^>]*aria-label="${label}")[^>]*>[\\s\\S]*?</ul>`))?.[0] ?? ''

/** 取含指定文案的按钮开始标签，用来断言变体、尺寸与禁用状态。 */
function buttonTag(html: string, label: string): string {
  const end = html.indexOf(`${label}</button>`)
  if (end < 0) return ''
  const start = html.lastIndexOf('<button', end)
  return html.slice(start, html.indexOf('>', start) + 1)
}

const documents: KnowledgeDocument[] = [
  { id: 'd1', name: '排障手册.txt', size: 1536, status: 'completed' },
  { id: 'd2', name: '值班交接.md', status: 'processing' },
  { id: 'd3', name: '损坏.pdf', size: 1024, status: 'failed' },
  { id: 'd4', name: '移除中.docx', status: 'deleting' },
  { id: 'd5', name: '新状态.txt', status: 'brand-new' as KnowledgeDocument['status'] },
]
const ready = (list = documents): Extract<DocumentsOutcome, { status: 'ready' }> => ({ status: 'ready', documents: list, refreshing: false, error: '', stalled: false })

const renderLibraries = (data: KnowledgeLibrariesResult, selectedId: string | null = null, extra: Partial<Parameters<typeof LibrariesFrame>[0]> = {}) =>
  renderToStaticMarkup(createElement(LibrariesFrame, {
    rows: libraryRows(data, selectedId), loading: false, loadError: '', refreshError: '', refreshing: false, busy: false,
    onRetry: noop, onUse: noop, onOpen: noop, onUnlock: noop, ...extra,
  }))

const renderLibrary = (library: KnowledgeLibrary | null, extra: Partial<Parameters<typeof LibraryFrame>[0]> = {}) =>
  renderToStaticMarkup(createElement(LibraryFrame, {
    library, busy: false, pending: null, uploadBlocked: false, operationError: '',
    onLock: noop, onChangePassphrase: noop, onUpload: noop, ...extra,
  },
  createElement(SearchPanel, { query: '', outcome: { status: 'idle' }, busy: false, downloadingId: null, onQueryChange: noop, onSearch: noop, onRetry: noop, onDownload: noop }),
  createElement(DocumentsPanel, { outcome: ready(), canManage: Boolean(library?.canManage), busy: false, downloadingId: null, removingId: null,
    onUpload: noop, onRetry: noop, onDownload: noop, onRemove: noop })))

const renderSearch = (outcome: SearchOutcome, query = '关键词') =>
  renderToStaticMarkup(createElement(SearchPanel, { query, outcome, busy: false, downloadingId: null, onQueryChange: noop, onSearch: noop, onRetry: noop, onDownload: noop }))

const renderDocuments = (outcome: DocumentsOutcome, canManage: boolean) =>
  renderToStaticMarkup(createElement(DocumentsPanel, { outcome, canManage, busy: false, downloadingId: null, removingId: null,
    onUpload: noop, onRetry: noop, onDownload: noop, onRemove: noop }))

const results: KnowledgeSearchResult[] = [
  { documentId: 'd1', documentName: '排障手册.txt', excerpt: '第一步：确认现象与影响范围\n第二步：按手册逐项核对' },
  { documentId: 'd1', documentName: '排障手册.txt', excerpt: '<script>alert(1)</script> 与 <b>粗体</b>' },
]

describe('知识治理首屏', () => {
  const html = renderToStaticMarkup(createElement(KnowledgePage))

  it('给出标题与一句话说明，两层 Frame：知识库骨架与未选择的内容区', () => {
    expect(html).toContain('<h1 class="truncate text-lg font-semibold tracking-tight">知识治理</h1>')
    expect(html).toContain('在自己的知识库里存资料，或检索获授权的团队知识库')
    expect(count(html, 'data-slot="frame"')).toBe(2)
    expect(html).toContain('正在加载知识库')
    expect(html).toContain('选择一个知识库')
    expect(buttonTag(html, '刷新')).toContain('data-variant="outline"')
  })

  it('首屏没有任何口令输入、弹窗、表格或上传入口', () => {
    expect(html).not.toContain('type="password"')
    expect(html).not.toContain('data-slot="dialog-content"')
    expect(html).not.toContain('data-slot="alert-dialog-content"')
    expect(html).not.toContain('data-slot="table"')
    expect(html).not.toContain('上传资料')
    expect(html).not.toContain('锁定')
  })
})

describe('知识库列表', () => {
  it('窄屏用独立列表显示库状态和操作，桌面保留表格', () => {
    const html = renderLibraries(libraries('unopened'))
    const narrow = listMarkup(html, '知识库列表')
    expect(html).toMatch(/<div class="hidden lg:block"><div data-slot="table-container"/)
    expect(narrow).toMatch(/^<ul[^>]+\blg:hidden\b/)
    expect(narrow.indexOf('我的知识库')).toBeLessThan(narrow.indexOf('网点服务规范'))
    expect(narrow).toContain('待设置口令')
    expect(buttonTag(narrow, '设置口令')).toContain('data-size="sm"')
    expect(narrow).toContain('只读')
    expect(narrow).toContain('aria-label="使用：网点服务规范"')
    expect(narrow).toContain('团队共用')
    // 关闭弹窗时按入口名找当前看得见的按钮：两套布局里的同一个入口带同一个名字，各只有一个。
    expect(count(tableMarkup(html), 'data-knowledge-entry="library-open"')).toBe(1)
    expect(count(narrow, 'data-knowledge-entry="library-open"')).toBe(1)

    const lockedHtml = renderLibraries(libraries('locked'), null, { busy: true })
    const locked = listMarkup(lockedHtml, '知识库列表')
    expect(locked).toContain('已锁定')
    expect(buttonTag(locked, '解锁')).toContain('disabled=""')
    expect(count(tableMarkup(lockedHtml), 'data-knowledge-entry="library-unlock"')).toBe(1)
    expect(count(locked, 'data-knowledge-entry="library-unlock"')).toBe(1)
    const selected = listMarkup(renderLibraries(libraries('unlocked'), SHARED_ID), '知识库列表')
    expect(selected).toMatch(/<li[^>]*aria-current="true"[^>]*>[\s\S]*?网点服务规范[\s\S]*?使用中/)
    expect(selected).not.toContain('aria-label="使用：网点服务规范"')
  })

  it('待设置口令、已锁定、已解锁、暂不可用四种私人库状态各有正确的入口', () => {
    const unopened = tableMarkup(renderLibraries(libraries('unopened', [])))
    expect(unopened).toContain('data-slot="table"')
    expect(unopened).toMatch(/data-slot="badge"[^>]*bg-transparent[^>]*>私人<\/span>/)
    expect(unopened).toContain('>待设置口令</span>')
    expect(buttonTag(unopened, '设置口令')).toContain('data-variant="default"')
    expect(buttonTag(unopened, '设置口令')).toContain('data-size="sm"')
    expect(unopened).not.toContain('解锁')
    expect(unopened.match(/<button/g)).toHaveLength(1)

    const locked = renderLibraries(libraries('locked', []))
    expect(locked).toContain('>已锁定</span>')
    expect(buttonTag(locked, '解锁')).toContain('data-size="sm"')
    expect(locked).not.toContain('设置口令')

    const unavailable = renderLibraries(libraries('unavailable', []))
    expect(unavailable).toContain('>暂不可用</span>')
    expect(count(unavailable, '<button')).toBe(0)
    expect(unavailable).toContain('bg-warning/10')
  })

  it('已解锁的私人库可选，选中后标为使用中；两种宽度的入口数量与授权说明一致', () => {
    // 静态标记里两套布局同时存在：各自数一遍，数量必须相同，不用合计数掩盖某一侧多出或少掉入口。
    const layouts = (html: string) => [['宽屏表格', tableMarkup(html)], ['窄屏列表', listMarkup(html, '知识库列表')]] as const
    for (const [label, view] of layouts(renderLibraries(libraries('unlocked')))) {
      expect(buttonTag(view, '使用'), label).toContain('data-variant="ghost"')
      expect(count(view, 'aria-label="使用：'), label).toBe(2)
      expect(view.match(/<button/g), label).toHaveLength(2)
      expect(view, label).toContain('只读')
      expect(view, label).toContain('团队共用')
    }

    const selected = renderLibraries(libraries('unlocked'), PRIVATE_ID)
    expect(tableMarkup(selected)).toContain('data-state="selected"')
    for (const [label, view] of layouts(selected)) {
      expect(count(view, '>使用中</span>'), label).toBe(1)
      expect(view, label).toContain('bg-primary/10')
      expect(view, label).toContain('aria-current="true"')
      expect(count(view, 'aria-label="使用：'), label).toBe(1)
    }
  })

  it('进行其它操作时禁用切换；刷新失败保留旧列表并给出重试，首载失败只剩提示与重试', () => {
    const busy = renderLibraries(libraries('unlocked'), null, { busy: true })
    expect(count(tableMarkup(busy), 'disabled=""')).toBe(2)
    expect(count(listMarkup(busy, '知识库列表'), 'disabled=""')).toBe(2)

    const refresh = renderLibraries(libraries('unlocked'), null, { refreshError: '刷新失败：网络连接失败，请检查网络后重试' })
    expect(refresh).toContain('知识库列表刷新失败')
    expect(refresh).toContain('data-slot="table"')
    expect(buttonTag(refresh, '重试')).toContain('data-variant="outline"')

    const failed = renderLibraries(libraries('unopened', []), null, { loadError: '知识服务暂时不可用' })
    expect(failed).toContain('知识库加载失败')
    expect(failed).toContain('知识服务暂时不可用')
    expect(buttonTag(failed, '重试')).not.toContain('disabled=""')
    expect(failed).not.toContain('data-slot="table"')

    const loading = renderLibraries(libraries('unopened', []), null, { loading: true })
    expect(loading).toContain('正在加载知识库')
    expect(count(loading, 'data-slot="skeleton"')).toBe(15)
    expect(loading).not.toContain('data-slot="table"')
    expect(loading).not.toContain('<button')
  })
})

describe('选中的知识库', () => {
  it('私人库：页头有修改口令、锁定与唯一的主操作上传资料，说明可见范围与到期时刻', () => {
    const html = renderLibrary(privateLibrary, { expiresAt: new Date(2026, 11, 20, 14, 35).getTime() })
    expect(html).toContain('只有你自己可见')
    expect(html).toMatch(/将于 \d{1,2}:35 自动锁定/)
    expect(buttonTag(html, '修改口令')).toContain('data-variant="outline"')
    expect(buttonTag(html, '锁定')).toContain('data-variant="outline"')
    expect(count(html, 'data-knowledge-entry="library-change"')).toBe(1)
    const upload = buttonTag(html, '上传资料')
    expect(upload).toContain('data-variant="default"')
    expect(html.match(/<button[^>]*data-variant="default"[^>]*>/g)).toHaveLength(1)
    expect(count(tableMarkup(html), '删除：')).toBe(documents.length)
    expect(count(listMarkup(html, '资料列表'), '删除：')).toBe(documents.length)
  })

  it('锁定进行中：按钮显示进度并禁用', () => {
    const html = renderLibrary(privateLibrary, { busy: true, pending: 'lock' })
    expect(buttonTag(html, '正在锁定…')).toContain('disabled=""')
    expect(buttonTag(html, '上传资料')).toContain('disabled=""')
  })

  it('可维护的共享库：有上传入口，没有私人库的锁定与口令；说明所有获授权成员可见', () => {
    const html = renderLibrary(sharedManage)
    expect(html).toContain('上传资料')
    expect(html).toContain('所有获授权的成员都能检索并下载这里的资料')
    expect(html).toContain('可维护')
    expect(html).not.toContain('修改口令')
    expect(html).not.toContain('锁定')
    expect(html).not.toContain('只有你自己可见')
  })

  it('只读共享库：没有上传与删除入口，只能检索与下载', () => {
    const html = renderLibrary(sharedReadOnly)
    expect(html).not.toContain('上传资料')
    expect(html).not.toContain('删除：')
    expect(html).toContain('上传和删除由维护者负责')
    expect(html).toContain('下载')
    expect(html).toContain('只读')
    expect(count(tableMarkup(html), 'aria-label="下载：')).toBe(documents.length)
    expect(count(listMarkup(html, '资料列表'), 'aria-label="下载：')).toBe(documents.length)
  })

  it('资料达到上限时禁用上传并说明原因；操作失败就地提示', () => {
    const limited = renderToStaticMarkup(createElement(LibraryFrame, {
      library: sharedManage, busy: false, pending: null, uploadBlocked: true, operationError: '',
      onLock: noop, onChangePassphrase: noop, onUpload: noop,
    },
    createElement(DocumentsPanel, {
      outcome: ready(Array.from({ length: 50 }, (_, index) => ({ id: `d${index}`, name: `资料${index}.txt`, status: 'completed' as const }))),
      canManage: true, busy: false, downloadingId: null, removingId: null, onUpload: noop, onRetry: noop, onDownload: noop, onRemove: noop,
    })))
    expect(buttonTag(limited, '上传资料')).toContain('disabled=""')
    expect(limited).toContain('已达上限 50 份，暂时不能上传')
    expect(limited).toContain('50 / 50')

    const failed = renderLibrary(sharedManage, { operationError: '操作过于频繁，请稍后再试' })
    expect(failed).toContain('操作失败')
    expect(failed).toContain('操作过于频繁，请稍后再试')
  })

  it('没有选择时显示空态，内容区不放任何操作', () => {
    const html = renderLibrary(null)
    expect(html).toContain('>知识库内容</div>')
    expect(html).toContain('选择一个知识库')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('data-slot="skeleton"')
  })
})

describe('检索', () => {
  it('未检索时给出提示，关键词为空时不能搜索', () => {
    const html = renderSearch({ status: 'idle' }, '  ')
    expect(html).toContain('输入关键词后回车')
    expect(html).toContain('aria-label="检索关键词"')
    expect(buttonTag(html, '搜索')).toContain('disabled=""')
    expect(buttonTag(html, '搜索')).toContain('data-variant="outline"')
    expect(html).not.toContain('data-slot="table"')
  })

  it('检索中显示骨架并播报；失败给出原因与重试；没有匹配时说明怎么办', () => {
    const loading = renderSearch({ status: 'loading' })
    expect(loading).toContain('正在检索')
    expect(count(loading, 'data-slot="skeleton"')).toBe(9)
    expect(buttonTag(loading, '正在检索…')).toContain('disabled=""')

    const failed = renderSearch({ status: 'error', message: '知识服务暂时不可用，请稍后重试；持续出现时请联系平台维护人员' })
    expect(failed).toContain('检索失败')
    expect(failed).toContain('知识服务暂时不可用')
    expect(buttonTag(failed, '重试')).not.toContain('disabled=""')

    const empty = renderSearch({ status: 'empty' })
    expect(empty).toContain('没有找到相关内容')
    expect(empty).toContain('资料要解析完成后才能被检索到')
    expect(empty).not.toContain('data-slot="skeleton"')
    expect(empty).not.toContain('下载原文')
  })

  it('结果按纯文本显示片段并标明出处，出处指向平台下载而不是任何外链', () => {
    const html = renderSearch({ status: 'ready', results })
    expect(html).toContain('找到 2 条相关片段')
    expect(html).toContain('aria-label="检索结果"')
    expect(html).toContain('whitespace-pre-wrap')
    // 片段里的标记原样当作文字，不被解析成元素。
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; 与 &lt;b&gt;粗体&lt;/b&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<b>粗体</b>')
    expect(html).toContain('出处：排障手册.txt')
    expect(count(html, 'aria-label="下载原文：排障手册.txt"')).toBe(2)
    expect(buttonTag(html, '下载原文')).toContain('data-variant="ghost"')
    expect(html).not.toContain('href=')
    expect(viewsSource).not.toContain('dangerouslySetInnerHTML')
  })
})

describe('资料列表', () => {
  it('窄屏在每份资料内显示状态和操作，沿用桌面表格的权限与删除中限制', () => {
    const html = renderDocuments(ready(), true)
    const narrow = listMarkup(html, '资料列表')
    expect(html).toMatch(/<div class="hidden lg:block"><div data-slot="table-container"/)
    expect(narrow).toMatch(/^<ul[^>]+\blg:hidden\b/)
    const completed = narrow.match(/<li[^>]*data-document-id="d1"[^>]*>[\s\S]*?<\/li>/)?.[0] ?? ''
    expect(completed).toContain('排障手册.txt')
    expect(completed).toContain('1.5 KB')
    expect(completed).toContain('已完成')
    expect(buttonTag(completed, '下载')).toContain('aria-label="下载：排障手册.txt"')
    expect(buttonTag(completed, '删除')).toContain('aria-label="删除：排障手册.txt"')
    const deleting = narrow.match(/<li[^>]*data-document-id="d4"[^>]*>[\s\S]*?<\/li>/)?.[0] ?? ''
    expect(buttonTag(deleting, '下载')).toContain('disabled=""')
    expect(buttonTag(deleting, '删除')).toContain('disabled=""')
    expect(count(tableMarkup(html), 'data-knowledge-entry="document-remove:d1"')).toBe(1)
    expect(count(narrow, 'data-knowledge-entry="document-remove:d1"')).toBe(1)
    const readOnly = listMarkup(renderDocuments(ready(), false), '资料列表')
    expect(count(readOnly, 'aria-label="下载：')).toBe(documents.length)
    expect(readOnly).not.toContain('aria-label="删除：')
    expect(readOnly).not.toContain('data-knowledge-entry')
  })

  it('加载、失败、空态各自成立；空态的上传入口只给可维护者', () => {
    const loading = renderDocuments({ status: 'loading' }, true)
    expect(loading).toContain('正在加载资料')
    expect(count(loading, 'data-slot="skeleton"')).toBe(12)

    const failed = renderDocuments({ status: 'error', message: '知识服务暂时不可用' }, true)
    expect(failed).toContain('资料加载失败')
    expect(buttonTag(failed, '重试')).not.toContain('disabled=""')

    const emptyManage = renderDocuments(ready([]), true)
    expect(emptyManage).toContain('还没有资料')
    expect(emptyManage).toContain('PDF、DOCX、TXT、MD')
    expect(buttonTag(emptyManage, '上传资料')).toContain('data-variant="outline"')

    const emptyRead = renderDocuments(ready([]), false)
    expect(emptyRead).toContain('维护者上传资料后')
    expect(emptyRead).not.toContain('<button')
  })

  it('状态徽章逐行显示，认识之外的状态按状态未知；删除中不再提供下载与删除', () => {
    const html = renderDocuments(ready(), true)
    for (const label of ['已完成', '解析中', '解析失败', '删除中', '状态未知']) expect(html).toContain(`>${label}</span>`)
    expect(html).toContain('bg-destructive/10')
    expect(html).toContain('1.5 KB')
    expect(html).toContain('1 KB')
    expect(buttonTag(html, '下载')).not.toContain('disabled=""')
    const deleting = html.slice(html.indexOf('data-document-id="d4"'), html.indexOf('data-document-id="d5"'))
    expect(buttonTag(deleting, '下载')).toContain('disabled=""')
    expect(buttonTag(deleting, '删除')).toContain('disabled=""')
  })

  it('只读成员的列表只有下载；进度刷新失败保留表格并提示', () => {
    const readOnly = renderDocuments(ready(), false)
    expect(count(tableMarkup(readOnly), 'aria-label="下载：')).toBe(documents.length)
    expect(count(listMarkup(readOnly, '资料列表'), 'aria-label="下载：')).toBe(documents.length)
    // 对整份标记断言：读者在任一宽度都没有删除入口。
    expect(readOnly).not.toContain('删除：')

    const stale = renderDocuments({ ...ready(), error: '网络连接失败，请检查网络后重试' }, false)
    expect(stale).toContain('进度刷新失败')
    expect(stale).toContain('data-slot="table"')
    const paused = renderDocuments({ ...ready(), stalled: true }, false)
    expect(paused).toContain('解析进度长时间没有更新')
    expect(paused).toContain('data-slot="table"')
  })
})

describe('口令与上传确认弹窗', () => {
  const dialogProps = { open: true, busy: false, onOpenChange: noop, onSubmit: noop, onClearError: noop, returnFocusTo: () => null } as const
  const renderPassphrase = (mode: 'setup' | 'unlock' | 'change', error: { code: string; message: string } | null = null) =>
    renderToStaticMarkup(createElement(PrivatePassphraseDialog, { ...dialogProps, mode, error }))

  it('设置口令：设置并确认两个密码字段，说明会创建并解锁私人库、不可找回、独立于登录密码与 30 分钟', () => {
    const html = renderPassphrase('setup')
    expect(html).toContain('为你的私人知识库设置口令')
    expect(html).toContain('提交后就会为你创建并解锁私人知识库')
    expect(html).toContain('稍后再说')
    expect(html).toContain('id="knowledge-passphrase"')
    expect(html).toContain('id="knowledge-passphrase-confirm"')
    expect(html).not.toContain('id="knowledge-passphrase-current"')
    expect(count(html, 'type="password"')).toBe(2)
    expect(count(html, 'autoComplete="new-password"')).toBe(2)
    expect(html).toContain('忘记口令后无法找回')
    expect(html).toContain('平台管理员也无法代为重置')
    expect(html).toContain('独立于登录密码的口令')
    expect(html).toContain('不要复用登录密码')
    expect(html).toContain('解锁后 30 分钟内保持解锁')
    expect(html).toContain('平台只保存口令的校验值')
    const submit = html.match(/<button(?=[^>]*type="submit")[^>]*>/)?.[0] ?? ''
    expect(submit).toContain('data-variant="default"')
    expect(submit).not.toContain('disabled=""')
    // 受控弹窗的内容部件从 dialog-content 取。
    expect(dialogsSource).toContain("import { AlertDialogContent, DialogContent } from '@/components/dialog-content'")
  })

  it('解锁：口令不正确显示在字段上；其它失败显示为表单级提示', () => {
    const rejected = renderPassphrase('unlock', { code: 'invalid_passphrase', message: '口令不正确，请重新输入' })
    expect(rejected).toContain('解锁我的知识库')
    expect(rejected).toContain('id="knowledge-passphrase-error"')
    expect(rejected).toContain('口令不正确，请重新输入')
    expect(rejected).toContain('aria-invalid="true"')
    expect(rejected).not.toContain('解锁失败')
    expect(rejected).toContain('忘记口令后无法找回')

    const transport = renderPassphrase('unlock', { code: 'secure_transport_required', message: '当前连接不是安全传输，知识治理无法使用。请通过平台的 HTTPS 地址（或本机地址）打开后再试' })
    expect(transport).toContain('解锁失败')
    expect(transport).toContain('当前连接不是安全传输')
    expect(transport).not.toContain('id="knowledge-passphrase-error"')
  })

  it('修改：当前口令、新口令、确认新口令三个字段，并说明改后要重新解锁；口令与登录密码相同时显示在字段上', () => {
    const html = renderPassphrase('change')
    expect(html).toContain('id="knowledge-passphrase-current"')
    expect(count(html, 'type="password"')).toBe(3)
    expect(html).toContain('autoComplete="current-password"')
    expect(html).toContain('修改后知识库会重新锁定')
    const reused = renderPassphrase('change', { code: 'passphrase_reused', message: '口令不能与登录密码相同，请换一个' })
    expect(reused).toContain('id="knowledge-passphrase-error"')
    expect(reused).toContain('口令不能与登录密码相同')
    expect(reused).not.toContain('修改失败')
    const wrong = renderPassphrase('change', { code: 'invalid_passphrase', message: '口令不正确，请重新输入' })
    expect(wrong).toContain('当前口令不正确，或新口令不符合要求')
    expect(wrong).not.toContain('id="knowledge-passphrase-error"')
  })

  it('上传到共享库前确认可见范围，列出文件名与大小；进行中不可关闭', () => {
    const render = (busy: boolean) => renderToStaticMarkup(createElement(SharedUploadDialog, {
      open: true, libraryName: '产品手册', file: new File(['synthetic'], '排障手册.pdf'), busy, error: '',
      returnFocusTo: () => null, onOpenChange: noop, onConfirm: noop,
    }))
    const html = render(false)
    expect(html).toContain('上传到共享知识库？')
    expect(html).toContain('「产品手册」是共享知识库')
    expect(html).toContain('所有获授权的成员')
    expect(html).toContain('排障手册.pdf')
    expect(html).toContain('9 B')
    expect(html).toContain('这个共享知识库的全部获授权成员')
    expect(buttonTag(html, '确认上传')).toContain('data-variant="default"')
    const busy = render(true)
    expect(buttonTag(busy, '正在上传…')).toContain('disabled=""')
    expect(buttonTag(busy, '取消')).toContain('disabled=""')
  })

  it('删除资料是危险确认：说明不可恢复与影响范围，进行中不可取消', () => {
    const render = (shared: boolean, busy = false) => renderToStaticMarkup(createElement(RemoveDocumentDialog, {
      target: { id: 'd1', name: '排障手册.txt', status: 'completed' }, shared, busy, error: '',
      returnFocusTo: () => null, onOpenChange: noop, onConfirm: noop,
    }))
    const shared = render(true)
    expect(shared).toContain('删除「排障手册.txt」？')
    expect(shared).toContain('这个共享知识库的成员都不能再检索或下载它')
    expect(buttonTag(shared, '确认删除')).toContain('data-variant="destructive"')
    expect(buttonTag(shared, '取消')).toContain('data-variant="ghost"')
    expect(render(false)).toContain('你将不能再检索或下载它')
    const busy = render(true, true)
    expect(buttonTag(busy, '正在删除…')).toContain('disabled=""')
    expect(buttonTag(busy, '取消')).toContain('disabled=""')
  })
})

describe('内容隔离接线', () => {
  it('离开页面与登录失效都清空内容，回到页面重新读取；不使用任何浏览器存储或地址栏状态', () => {
    expect(pageSource).toContain("window.addEventListener('pagehide', destroySensitiveState)")
    expect(pageSource).toContain("window.addEventListener('smbot:unauthorized', destroySensitiveState)")
    expect(pageSource).toContain('if (event.persisted && rt.mounted) void loadLibraries()')
    const destroyStart = pageSource.indexOf('const destroySensitiveState = useCallback(() => {')
    const destroy = pageSource.slice(destroyStart, pageSource.indexOf('setLibraries(LIBRARIES_INITIAL)', destroyStart))
    expect(destroyStart).toBeGreaterThanOrEqual(0)
    expect(destroy).toContain('clearContent()')
    expect(destroy).toContain('setDialog(null)')
    expect(destroy).toContain('setSelection(null)')
    for (const forbidden of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'history.pushState', 'history.replaceState', 'location.hash', 'URLSearchParams']) {
      expect(pageSource).not.toContain(forbidden)
      expect(viewsSource).not.toContain(forbidden)
    }
    // 列表刷新后按纯函数的处置执行：刚设置口令或解锁时先进入私人库，再考虑保留或放弃原选择。
    expect(pageSource).toContain('resolveLibrariesApply(rt.selection, result, rt.selectPrivateAfterLoad)')
    expect(pageSource).toContain("if (plan.type === 'pick')")
    expect(pageSource).toContain("rt.selectPrivateAfterLoad = true")
  })

  it('第一次进入且私人库还没有口令时直接自动弹出设置口令，关掉后不再反复弹', () => {
    expect(pageSource).toContain('needsPrivateSetup(libraries.data, rt.setupOffered)')
    expect(pageSource).toContain("openDialog('setup')")
    expect(pageSource).toContain('rt.setupOffered = true')
    // 列表里的入口仍保留：关掉自动弹出的窗口后，从「设置口令」可以再次打开。
    expect(pageSource).toContain('onOpen={() => openDialog(\'setup\')}')
  })

  it('两个弹窗关闭时都按入口找当前看得见的去处；打开时记入口，不记可能已被隐藏的按钮', () => {
    expect(count(pageSource, 'dialogFocusTarget(document,')).toBe(2)
    expect(pageSource).toContain("rt.dialogEntry = libraryEntry(mode === 'setup' ? 'open' : mode)")
    expect(pageSource).toContain('rt.removeEntry = item.id')
    expect(pageSource).toContain('onCloseAutoFocus={dialogCloseFocus}')
    expect(pageSource).toContain('onCloseAutoFocus={removeCloseFocus}')
    for (const source of [pageSource, viewsSource]) expect(source).not.toContain('currentTarget')
  })

  it('切库、锁定、撤权都走同一条清空路径：作废在途请求并清掉资料、检索词与弹窗', () => {
    const clearStart = pageSource.indexOf('const clearContent = useCallback(() => {')
    const clear = pageSource.slice(clearStart, pageSource.indexOf('setRemoveError', clearStart))
    expect(clearStart).toBeGreaterThanOrEqual(0)
    expect(clear).toContain('rt.content.invalidate()')
    expect(clear).toContain('rt.documents.invalidate()')
    expect(clear).toContain('rt.search.invalidate()')
    expect(clear).toContain('rt.uploadAbort?.abort()')
    expect(clear).toContain("setDocuments(DOCUMENTS_IDLE)")
    expect(clear).toContain("setQuery('')")
    expect(pageSource).toContain("dropSelection('locked')")
    // 修改口令成功后不等刷新，旧内容立刻隐藏。
    expect(pageSource).toContain("dropSelection('changed')")
    // 锁定只对已解锁的私人库发出。
    expect(pageSource).toContain('rt.librariesData?.private.library?.id !== rt.selection')
    // 资料与检索各用一条数据道，只在结果仍属当前代次时写回。
    expect(pageSource).toContain('rt.documents.isCurrent(ticket)')
    expect(pageSource).toContain('rt.search.isCurrent(ticket)')
    expect(pageSource).toContain('rt.libraries.isCurrent(ticket)')
    expect(pageSource).toContain('rt.content.isLive(token)')
    expect(count(pageSource, 'controller.signal.aborted) return')).toBeGreaterThanOrEqual(4)
  })

  it('选择文件之后先核对仍然选中同一个库，再决定直接上传或进入共享库确认', () => {
    expect(pageSource).toContain('file = await pickKnowledgeFile()')
    expect(pageSource).toContain('rt.selection !== libraryId')
    expect(pageSource).toContain('knowledgeFileProblem(file, rt.documentCount)')
    expect(pageSource).toContain("if (library.kind === 'shared')")
    expect(pageSource.indexOf("if (library.kind === 'shared')")).toBeLessThan(pageSource.indexOf('await uploadFile(libraryId, file, false)'))
    expect(pageSource).toContain('uploadKnowledgeDocument(libraryId, file, controller.signal)')
    // 上传与删除成功后不在本地伪造结果，刷新列表看服务端状态。
    expect(pageSource).toContain('void loadDocuments()')
    // 到期：同一个到期时刻只处理一次。
    expect(pageSource).toContain('rt.expiryHandled === privateExpiresAt')
    expect(pageSource).toContain('unlockRemainingMs(privateExpiresAt, nowEpochMs())')
  })
})
