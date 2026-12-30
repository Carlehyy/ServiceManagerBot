import { createElement, Fragment, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { catalogRows, initialCatalog } from './catalogFlow'
import { WikiBody } from './WikiReader'
import { Documents } from './Documents'
import { Catalog } from './Catalog'
import { KnowledgePage } from './KnowledgePage'
import { DocumentsPanel, LibraryFrame, LibrariesFrame, SearchPanel, type DocumentsOutcome, type SearchOutcome } from './MemberViews'
import { RemoveDocumentDialog, SharedUploadDialog } from './MemberDialogs'
import { libraryRows } from './memberFlow'
import type { KnowledgeDocument, KnowledgeLibrary, KnowledgeLibrariesResult, KnowledgeSearchResult } from './memberApi'
// 只读页面源码，核对事件路径上的清理接线；不执行 App 或真实请求。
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
  private: state === 'ready' ? { state, library: privateLibrary } : { state },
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
    onRetry: noop, onUse: noop, ...extra,
  }))

const renderLibrary = (library: KnowledgeLibrary | null, extra: Partial<Parameters<typeof LibraryFrame>[0]> = {}) =>
  renderToStaticMarkup(createElement(LibraryFrame, {
    library, busy: false, pending: null, uploadBlocked: false, operationError: '',
    onUpload: noop, ...extra,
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

  it('目录搜索在左侧，显示方式、回收站与排序在右侧', () => {
    expect(html).toMatch(/<h1[^>]*id="knowledge-library-heading"[^>]*class="sr-only"[^>]*>知识库<\/h1>/)
    expect(html).toContain('搜索知识库')
    expect(html).toMatch(/aria-label="搜索知识库".*aria-label="按权限筛选".*aria-label="按知识库类型筛选"/s)
    expect(html).not.toContain('aria-label="知识库范围"')
    expect(html).toMatch(/aria-label="列表展示".*aria-label="卡片展示".*aria-label="回收站".*aria-label="知识库排序，最近更新"/s)
    expect(html).toContain('正在加载知识库')
    expect(html).toMatch(/aria-label="搜索知识库".*aria-label="知识库排序，最近更新".*新建知识库/s)
    expect(html).not.toContain('aria-label="刷新"')
    expect(html).not.toContain('aria-label="最近知识库"')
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
    const html = renderLibraries(libraries('ready'))
    const narrow = listMarkup(html, '知识库列表')
    expect(html).toMatch(/<div class="hidden lg:block"><div data-slot="table-container"/)
    expect(narrow).toMatch(/^<ul[^>]+\blg:hidden\b/)
    expect(narrow.indexOf('我的知识库')).toBeLessThan(narrow.indexOf('网点服务规范'))
    expect(narrow).toContain('可用')
    expect(buttonTag(narrow, '使用')).toContain('data-size="sm"')
    expect(narrow).toContain('只读')
    expect(narrow).toContain('aria-label="使用：网点服务规范"')
    expect(narrow).toContain('团队共用')

    const busy = renderLibraries(libraries('ready'), null, { busy: true })
    expect(buttonTag(listMarkup(busy, '知识库列表'), '使用')).toContain('disabled=""')
    const selected = listMarkup(renderLibraries(libraries('ready'), SHARED_ID), '知识库列表')
    expect(selected).toMatch(/<li[^>]*aria-current="true"[^>]*>[\s\S]*?网点服务规范[\s\S]*?使用中/)
    expect(selected).not.toContain('aria-label="使用：网点服务规范"')
  })

  it('可用与暂不可用两种私人库状态各有正确的入口', () => {
    const available = tableMarkup(renderLibraries(libraries('ready', [])))
    expect(available).toContain('data-slot="table"')
    expect(available).toMatch(/data-slot="badge"[^>]*bg-transparent[^>]*>私人<\/span>/)
    expect(available).toContain('>可用</span>')
    expect(buttonTag(available, '使用')).toContain('data-variant="ghost"')
    expect(buttonTag(available, '使用')).toContain('data-size="sm"')
    expect(available).not.toContain('解锁')
    expect(available).not.toContain('设置口令')
    expect(available.match(/<button/g)).toHaveLength(1)

    const unavailable = renderLibraries(libraries('unavailable', []))
    expect(unavailable).toContain('>暂不可用</span>')
    expect(count(unavailable, '<button')).toBe(0)
    expect(unavailable).toContain('bg-warning/10')
  })

  it('可用的私人库可选，选中后标为使用中；两种宽度的入口数量与授权说明一致', () => {
    // 静态标记里两套布局同时存在：各自数一遍，数量必须相同，不用合计数掩盖某一侧多出或少掉入口。
    const layouts = (html: string) => [['宽屏表格', tableMarkup(html)], ['窄屏列表', listMarkup(html, '知识库列表')]] as const
    for (const [label, view] of layouts(renderLibraries(libraries('ready')))) {
      expect(buttonTag(view, '使用'), label).toContain('data-variant="ghost"')
      expect(count(view, 'aria-label="使用：'), label).toBe(2)
      expect(view.match(/<button/g), label).toHaveLength(2)
      expect(view, label).toContain('只读')
      expect(view, label).toContain('团队共用')
    }

    const selected = renderLibraries(libraries('ready'), PRIVATE_ID)
    expect(tableMarkup(selected)).toContain('data-state="selected"')
    for (const [label, view] of layouts(selected)) {
      expect(count(view, '>使用中</span>'), label).toBe(1)
      expect(view, label).toContain('bg-primary/10')
      expect(view, label).toContain('aria-current="true"')
      expect(count(view, 'aria-label="使用：'), label).toBe(1)
    }
  })

  it('进行其它操作时禁用切换；刷新失败保留旧列表并给出重试，首载失败只剩提示与重试', () => {
    const busy = renderLibraries(libraries('ready'), null, { busy: true })
    expect(count(tableMarkup(busy), 'disabled=""')).toBe(2)
    expect(count(listMarkup(busy, '知识库列表'), 'disabled=""')).toBe(2)

    const refresh = renderLibraries(libraries('ready'), null, { refreshError: '刷新失败：网络连接失败，请检查网络后重试' })
    expect(refresh).toContain('知识库列表刷新失败')
    expect(refresh).toContain('data-slot="table"')
    expect(buttonTag(refresh, '重试')).toContain('data-variant="outline"')

    const failed = renderLibraries(libraries('unavailable', []), null, { loadError: '知识服务暂时不可用' })
    expect(failed).toContain('知识库加载失败')
    expect(failed).toContain('知识服务暂时不可用')
    expect(buttonTag(failed, '重试')).not.toContain('disabled=""')
    expect(failed).not.toContain('data-slot="table"')

    const loading = renderLibraries(libraries('unavailable', []), null, { loading: true })
    expect(loading).toContain('正在加载知识库')
    expect(count(loading, 'data-slot="skeleton"')).toBe(15)
    expect(loading).not.toContain('data-slot="table"')
    expect(loading).not.toContain('<button')
  })
})

describe('选中的知识库', () => {
  it('私人库：页头只有唯一的主操作上传资料，说明只有自己可见', () => {
    const html = renderLibrary(privateLibrary)
    expect(html).toContain('只有你自己可见')
    expect(html).not.toContain('修改口令')
    expect(html).not.toContain('锁定')
    const upload = buttonTag(html, '上传资料')
    expect(upload).toContain('data-variant="default"')
    expect(html.match(/<button[^>]*data-variant="default"[^>]*>/g)).toHaveLength(1)
    expect(count(tableMarkup(html), '删除：')).toBe(documents.length)
    expect(count(listMarkup(html, '资料列表'), '删除：')).toBe(documents.length)
  })

  it('上传进行中：按钮显示进度并禁用', () => {
    const html = renderLibrary(privateLibrary, { busy: true, pending: 'upload' })
    expect(buttonTag(html, '正在上传…')).toContain('disabled=""')
  })

  it('可维护的共享库：有上传入口，说明所有获授权成员可见', () => {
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
      onUpload: noop,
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
  it('没有可用索引时不误报查无匹配', () => {
    const html = renderToStaticMarkup(createElement(SearchPanel, {
      query: 'ABC-7', outcome: { status: 'empty' }, scan: { checked: 0, total: 0 },
      busy: false, downloadingId: null, onQueryChange: noop, onSearch: noop, onRetry: noop, onDownload: noop,
    }))
    expect(html).toContain('暂无可检索的资料')
    expect(html).not.toContain('未找到匹配内容')
  })
  it('区分尚未查完与全库无结果', () => {
    const partial = renderToStaticMarkup(createElement(SearchPanel, {
      query: 'ABC-7', outcome: { status: 'empty' }, scan: { checked: 2, total: 5 },
      onContinue: noop, onLiteral: noop, busy: false, downloadingId: null,
      onQueryChange: noop, onSearch: noop, onRetry: noop, onDownload: noop,
    }))
    expect(partial).toContain('继续查找')
    expect(partial).toContain('暂未匹配')
    expect(partial).not.toContain('没有找到相关内容')
  })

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
    expect(empty).toContain('试试「查原文」')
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

describe('上传与删除确认弹窗', () => {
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
    // 受控弹窗的内容部件从 dialog-content 取。
    expect(dialogsSource).toContain("import { AlertDialogContent, DialogContent } from '@/components/dialog-content'")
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
    expect(destroy).toContain('setSelection(null)')
    for (const forbidden of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'history.pushState', 'history.replaceState', 'location.hash', 'URLSearchParams']) {
      expect(pageSource).not.toContain(forbidden)
      expect(viewsSource).not.toContain(forbidden)
    }
    // 列表刷新后按纯函数的处置执行：保留有效选择，丢掉失效选择。
    expect(pageSource).toContain('resolveLibrariesApply(rt.selection, result)')
    expect(pageSource).toContain("if (plan.type === 'drop')")
  })

  it('去掉口令：首次加载由成员选库，页面与代码里不再有口令弹窗或口令接口', () => {
    expect(pageSource).not.toContain('selectLibrary(result.private.library.id)')
    expect(pageSource).not.toContain('PrivatePassphraseDialog')
    expect(pageSource).not.toContain('openPrivateLibrary')
    expect(pageSource).not.toContain('unlockPrivateLibrary')
    expect(pageSource).not.toContain('lockPrivateLibrary')
    expect(viewsSource).not.toContain('设置口令')
    expect(viewsSource).not.toContain('解锁')
  })

  it('删除确认框关闭时按入口找当前看得见的去处；不记可能已被隐藏的按钮', () => {
    expect(count(pageSource, 'dialogFocusTarget(document,')).toBe(1)
    expect(pageSource).toContain('rt.removeEntry = item.id')
    expect(pageSource).toContain('onCloseAutoFocus={removeCloseFocus}')
    for (const source of [pageSource, viewsSource]) expect(source).not.toContain('currentTarget')
  })

  it('切库、撤权都走同一条清空路径：作废在途请求并清掉资料与检索词', () => {
    const clearStart = pageSource.indexOf('const clearContent = useCallback(() => {')
    const clear = pageSource.slice(clearStart, pageSource.indexOf('setRemoveError', clearStart))
    expect(clearStart).toBeGreaterThanOrEqual(0)
    expect(clear).toContain('rt.content.invalidate()')
    expect(clear).toContain('rt.documents.invalidate()')
    expect(clear).toContain('rt.search.invalidate()')
    expect(clear).toContain("setDocuments(DOCUMENTS_IDLE)")
    expect(clear).toContain("setQuery('')")
    expect(pageSource).toContain('dropSelection()')
    // 资料与检索各用一条数据道，只在结果仍属当前代次时写回。
    expect(pageSource).toContain('rt.documents.isCurrent(ticket)')
    expect(pageSource).toContain('rt.search.isCurrent(ticket)')
    expect(pageSource).toContain('rt.libraries.isCurrent(ticket)')
    expect(pageSource).toContain('rt.content.isLive(token)')
    expect(count(pageSource, 'controller.signal.aborted) return')).toBeGreaterThanOrEqual(3)
  })

})

describe('知识库目录反馈', () => {
  const catalog = (error: string) => renderToStaticMarkup(createElement(Catalog, {
    data: null, error, refresh: async () => {}, open: noop, view: initialCatalog, update: noop, refreshing: false,
  }))

  it('刷新失败明确标出旧数据，保留已加载的库和重试入口', () => {
    const markup = renderToStaticMarkup(createElement(Catalog, {
      data: libraries('ready', []), error: '服务暂不可用', refresh: async () => {}, open: noop,
      view: initialCatalog, update: noop, refreshing: false,
    }))
    expect(markup).toContain('刷新失败，显示上次结果')
    expect(markup).toContain('服务暂不可用')
    expect(markup).toContain('打开 我的知识库')
    expect(markup).toContain('重试')
  })

  it('等待数据时不显示空库，失败后提供重试并保留禁用的新建入口', () => {
    const loading = catalog('')
    expect(loading).toContain('正在加载知识库')
    expect(loading).not.toContain('创建你的第一个知识库')
    const failed = catalog('服务暂不可用')
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('服务暂不可用')
    expect(failed).toContain('重试')
    expect(failed).not.toContain('正在加载知识库')
    expect(failed).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>)[\s\S])*新建知识库/)
  })
})

describe('文档导入确认', () => {
  it('共享导入明确告知可见范围，展示有效文件和跳过原因，不自动提交', async () => {
    const { ImportDialog } = await import('./ImportDialog')
    const source = {directory:true,files:[new File(['ok'],'交班.txt'),new File(['bad'],'脚本.exe')]}
    const html = renderToStaticMarkup(createElement(ImportDialog,{
      source, folder:'资料',library:sharedManage,count:0,close:noop,reload:noop,lost:noop,
    }))
    expect(html).toContain('所有获授权成员')
    expect(html).toContain('资料/交班.txt')
    expect(html).toContain('仅支持')
    expect(html).toContain('确认上传')
  })
})

describe('成员目录与详情', () => {
  const data = libraries('ready', [sharedReadOnly, sharedManage])
  it('单库直接显示归属和缺省类型，没有简介时省去占位文案，文档计数为零仍然可见', () => {
    const markup = renderToStaticMarkup(createElement(Catalog, {
      data: { ...libraries('ready', []), owned: [{ ...privateLibrary, count: 0 }] },
      error: '', refresh: async () => {}, open: noop, view: initialCatalog, update: noop, refreshing: false,
    }))
    expect(markup).toContain('我创建的 · 仅自己可见')
    expect(markup).toContain('通用资料')
    expect(markup).not.toContain('暂无简介')
    expect(markup).toContain('0 份文档')
    expect(markup).toContain('仅自己可见')
    for (const label of ['打开 我的知识库', '共享 我的知识库', '添加星标 我的知识库']) {
      expect(markup).toContain('aria-label="' + label + '"')
    }
  })
  it('创建者有信息版本、协作者有退出版本时才显示更多操作', () => {
    const infoRevision = 'a'.repeat(64)
    const markup = renderToStaticMarkup(createElement(Catalog, {
      data: { ...data, owned: [{ ...privateLibrary, infoRevision }, { ...privateLibrary, id: 'old', name: '缺少版本' }],
        shared: [{ ...sharedManage, leaveRevision: 'b'.repeat(64) }, { ...sharedReadOnly, leaveRevision: 'c'.repeat(64) },
          { ...sharedManage, id: 'old-shared', name: '缺少退出版本', infoRevision }] },
      error: '', refresh: async () => {}, open: noop, view: initialCatalog, update: noop, refreshing: false,
    }))
    expect(markup.match(/aria-label="更多操作 [^"]+"/g)).toEqual([
      'aria-label="更多操作 我的知识库"', 'aria-label="更多操作 产品手册"', 'aria-label="更多操作 网点服务规范"',
    ])
    expect(markup).not.toMatch(/aria-label="共享 (产品手册|网点服务规范)"/)
    expect(markup).toMatch(/共享 我的知识库.*添加星标 我的知识库.*更多操作 我的知识库.*打开 我的知识库/s)
  })
  it('回收站与全部、星标隔离，只提供恢复操作，保留搜索和类型筛选', () => {
    const item = { ...privateLibrary, id: 'trash', name: '交接手册', sharedCount: 2, category: '操作流程' as const,
      remainingDays: 12, expiresAt: '2027-01-01T00:00:00Z', trashRevision: 'b'.repeat(64) }
    const source = { ...data, trash: [item] }
    const view = { ...initialCatalog, scope: '回收站', starred: ['trash'], query: '交接', access: '共享给我 · 仅查看' }
    for (const scope of ['全部', '星标']) expect(catalogRows(source, { ...view, scope }).items).not.toContain(item)
    expect(catalogRows(source, { ...view, category: '专业知识' }).items).toEqual([])
    const markup = renderToStaticMarkup(createElement(Catalog, {
      data: source, error: '', refresh: async () => {}, open: noop, view, update: noop, refreshing: false,
    }))
    expect(markup).toContain('剩余 12 天')
    expect(markup).toContain('恢复后共享给 2 人')
    expect(markup).toContain('恢复知识库 交接手册')
    expect(markup).not.toMatch(/打开 交接手册|共享 交接手册|更多操作|添加星标|新建知识库|按权限筛选/)
  })
  it('个人库才有共享入口，逐行显示协作权限，缺失的统计不显示为零', () => {
    const markup = renderToStaticMarkup(createElement(Catalog, {
      data, error: '', refresh: async () => {}, open: noop, view: initialCatalog, update: noop, refreshing: false,
    }))
    expect(markup).toContain('共享给我 · 可编辑')
    expect(markup).toContain('共享给我 · 仅查看')
    expect(markup).toContain('aria-label="共享 我的知识库"')
    expect(markup).not.toContain('aria-label="共享 产品手册"')
    expect(markup).not.toContain('0 份')
  })
  it('同一列表按更新时间混排，搜索、权限、类型与星标取交集', () => {
    const mixed: KnowledgeLibrariesResult = {
      ...data, owned: [{ ...privateLibrary, updated: '2026-12-21', category: '实践案例', sharedCount: 3 }],
      shared: [{ ...sharedReadOnly, updated: '2026-12-22', category: '实践案例' },
        { ...sharedManage, updated: '2026-12-20', category: '操作流程' }],
    }
    const rows = (filter: Partial<typeof initialCatalog>) => catalogRows(mixed, { ...initialCatalog, ...filter }).items.map(l => l.id)
    expect(rows({})).toEqual([SHARED_ID, PRIVATE_ID, sharedManage.id])
    expect(rows({ category: '实践案例' })).toEqual([SHARED_ID, PRIVATE_ID])
    expect(rows({ access: '共享给我 · 可编辑' })).toEqual([sharedManage.id])
    expect(rows({ access: '共享给我 · 仅查看', category: '操作流程' })).toEqual([])
    expect(rows({ access: '共享给我 · 仅查看', category: '实践案例', query: '共用', scope: '星标', starred: [PRIVATE_ID, SHARED_ID] })).toEqual([SHARED_ID])
    const html = renderToStaticMarkup(createElement(Catalog, {
      data: mixed, error: '', refresh: async () => {}, open: noop, view: initialCatalog, update: noop, refreshing: false,
    }))
    expect(html).toContain('我创建的 · 已共享给 3 人')
    expect(html).toContain('实践案例')
    expect(html).not.toContain('仅自己可见')
    expect(html).toContain('按知识库类型筛选')
    expect(html).toContain('按权限筛选')
  })
  it('星标和简介搜索都遵循当前授权', () => {
    const view = { ...initialCatalog, starred: [SHARED_ID] }
    const filter = { ...view, scope: '星标', query: ' 共用 ' }
    expect(catalogRows(data, filter).items).toEqual([sharedReadOnly])
    expect(catalogRows(libraries('ready', []), filter).items).toEqual([])
    expect(catalogRows(data, { ...view, query: ' 共用 ' }).items).toEqual([sharedReadOnly, sharedManage])
  })
  it('核对最新列表时仍展示已有匹配，等服务返回后再提示没有匹配', () => {
    const render = (query: string, refreshing: boolean) => renderToStaticMarkup(createElement(Catalog, {
      data, error: '', refresh: async () => {}, open: noop, view: { ...initialCatalog, query }, update: noop, refreshing,
    }))
    expect(render('我的', true)).toContain('打开 我的知识库')
    expect(render('不存在', true)).not.toContain('没有匹配的知识库')
    expect(render('不存在', true)).toContain('正在更新知识库')
    expect(render('不存在', false)).toContain('没有匹配的知识库')
  })
  it('筛选并排列多个个人库，数量缺失时放最后，不改变原顺序', () => {
    const owned = [privateLibrary, { ...privateLibrary, id: 'ten', name: '手册10', count: 2 }, { ...privateLibrary, id: 'two', name: '手册2', count: 1 }]
    const sorted = (sort: string) => catalogRows({ ...data, owned }, { ...initialCatalog, access: '我创建的', sort })
      .items.map(l => l.name)
    expect(sorted('文档数量')).toEqual(['手册10', '手册2', '我的知识库'])
    expect(sorted('名称升序')).toEqual(['手册2', '手册10', '我的知识库'])
    expect(owned[0]).toBe(privateLibrary)
  })
  it('只读详情保留检索和视图切换，隐藏添加入口，没有子目录时不占用侧栏', () => {
    const render = (library: KnowledgeLibrary) => renderToStaticMarkup(createElement(Documents, {
      library, docs: documents.map(d => ({ ...d, rebuildRevision: 'a'.repeat(64) })), rebuild: noop, busy: false, problem: '', stalled: false, reload: noop, lost: noop, open: noop,
      remove: noop, download: noop, edit: noop, search: null,
    }))
    const read = render(sharedReadOnly)
    expect(read).toContain('全文检索')
    expect(read).toContain('卡片视图')
    expect(read).not.toContain('添加文档')
    expect(read).not.toContain('文档目录')
    expect(render(sharedManage)).toContain('添加文档')
    expect(render(sharedManage)).toContain('重建知识')
    expect(read).not.toContain('重建知识')
    expect(read).toContain('查看原因')
  })
})

it('Wiki 正文只激活目录中的已发布链接，保留别名、未知链接文本和代码示例', () => {
  const html = renderToStaticMarkup(createElement(WikiBody, {
    text: '**[[service|巡检]]** 和 [[service]]、[[unknown|资料]]、`[[service]]`',
    pages: [{ title: '服务巡检', slug: 'service', type: 'concept' }], choose: () => {},
  }))
  expect(html.match(/<button/g)).toHaveLength(2)
  expect(html).toContain('巡检')
  expect(html).toContain('服务巡检')
  expect(html).toContain('资料')
  expect(html).toContain('[[service]]')
  expect(html).not.toContain('unknown')
})
