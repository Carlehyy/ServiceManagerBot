import { describe, expect, it } from 'vitest'
import { KnowledgeApiError, type KnowledgeLibrariesResult } from './memberApi'
import {
  documentBadges, createRequestLane, dialogFocusTarget, documentsSignature, documentStatusView, documentRemoveEntry, findKnowledgeLibrary,
  formatBytes, hasSettlingDocuments, isAccessLostError, keepKnowledgeSelection, knowledgeErrorMessage, knowledgeFileProblem,
  knowledgeFileExtension, KNOWLEDGE_DOCUMENT_LIMIT, KNOWLEDGE_ENTRY_ATTR, KNOWLEDGE_FILE_MAX_BYTES,
  KNOWLEDGE_FILE_MAX_LABEL, KNOWLEDGE_SEARCH_MAX, libraryAccessLabel, libraryRows, libraryScopeText,
  resolveLibrariesApply, searchQueryProblem, visibleEntry,
} from './memberFlow'

const PRIVATE_ID = '9c1f0d3a-1111-4222-8333-444455556666'
const SHARED_ID = '9c1f0d3a-7777-4222-8333-444455557777'
const privateLibrary = { id: PRIVATE_ID, name: '我的知识库', kind: 'private' as const, canManage: true }
const sharedLibrary = { id: SHARED_ID, name: '网点服务规范', description: '团队共用', kind: 'shared' as const, canManage: false }

const libraries = (state: KnowledgeLibrariesResult['private']['state'], shared = [sharedLibrary]): KnowledgeLibrariesResult => ({
  private: state === 'ready' ? { state, library: privateLibrary } : { state },
  shared,
})
const ready = libraries('ready')
const code = (name: string, status = 400) => new KnowledgeApiError(name, status)

describe('上传前校验', () => {
  const file = (name: string, size = 2048) => ({ name, size })

  it('数量、空文件、大小、格式与文件名规则依次给出原因', () => {
    expect(knowledgeFileProblem(file('排障手册.pdf'), KNOWLEDGE_DOCUMENT_LIMIT)).toContain('最多 50 份')
    expect(knowledgeFileProblem(file('排障手册.pdf', 0), 0)).toContain('空文件')
    expect(knowledgeFileProblem(file('排障手册.pdf', Number.NaN), 0)).toContain('空文件')
    expect(knowledgeFileProblem(file('排障手册.pdf', KNOWLEDGE_FILE_MAX_BYTES), 0)).toBe('')
    expect(knowledgeFileProblem(file('排障手册.pdf', KNOWLEDGE_FILE_MAX_BYTES + 1), 0)).toContain(KNOWLEDGE_FILE_MAX_LABEL)
    for (const name of ['a.PDF', 'b.Docx', 'c.TXT', 'de.Md']) expect(knowledgeFileProblem(file(name), 0)).toBe('')
    for (const name of ['e.exe', 'f.pdf.exe', 'g.tar.gz', 'h.doc', 'noext']) expect(knowledgeFileProblem(file(name), 0)).toContain('仅支持')
    expect(knowledgeFileProblem(file('a.md'), 0)).toContain('5 到 180')
    expect(knowledgeFileProblem(file(`${'长'.repeat(176)}.txt`), 0)).toBe('')
    expect(knowledgeFileProblem(file(`${'长'.repeat(177)}.txt`), 0)).toContain('5 到 180')
    expect(knowledgeFileProblem(file('.隐藏.txt'), 0)).toContain('点或空格开头')
    expect(knowledgeFileProblem(file(' 名字.txt'), 0)).toContain('点或空格开头')
    expect(knowledgeFileProblem(file('名字.txt '), 0)).toContain('点或空格开头')
    expect(knowledgeFileProblem(file('名:字.txt'), 0)).toContain('符号')
    expect(knowledgeFileProblem(file('名\u200b字.txt'), 0)).toContain('符号')
    expect(knowledgeFileProblem(file('排障 手册（二）.docx'), 0)).toBe('')
    expect(knowledgeFileExtension('A.B.MD')).toBe('md')
    expect(knowledgeFileExtension('noext')).toBe('')
  })

  it('检索词：去空白后必填且不超过上限', () => {
    expect(searchQueryProblem('   ')).toContain('请输入')
    expect(searchQueryProblem('  关键词  ')).toBe('')
    expect(searchQueryProblem('词'.repeat(KNOWLEDGE_SEARCH_MAX))).toBe('')
    expect(searchQueryProblem('词'.repeat(KNOWLEDGE_SEARCH_MAX + 1))).toContain('不能超过 200')
  })

  it('文件大小格式化，缺失或无效显示破折号', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(20 * 1024)).toBe('20 KB')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')
    expect(formatBytes(undefined)).toBe('—')
    expect(formatBytes(-1)).toBe('—')
  })
})

describe('资料状态与知识库文案', () => {
  it('八种已知状态各有徽章，认识之外的状态一律按状态未知显示', () => {
    expect(documentStatusView('pending')).toMatchObject({ label: '待解析', variant: 'warning-light', settling: true })
    expect(documentStatusView('processing')).toMatchObject({ label: '解析中', variant: 'outline', settling: true })
    expect(documentStatusView('finalizing')).toMatchObject({ label: '后台处理中', settling: true })
    expect(documentStatusView('completed')).toMatchObject({ label: '已完成', variant: 'outline', settling: false })
    expect(documentStatusView('failed')).toMatchObject({ label: '解析失败', variant: 'destructive-light', settling: false })
    expect(documentStatusView('cancelled')).toMatchObject({ label: '已取消', variant: 'warning-light', settling: false })
    expect(documentStatusView('deleting')).toMatchObject({ label: '删除中', settling: true, downloadable: false })
    expect(documentStatusView('unknown')).toMatchObject({ label: '状态未知', variant: 'warning-light' })
    for (const status of ['constructor', 'toString', '__proto__', 'brand-new']) {
      expect(documentStatusView(status)).toMatchObject({ label: '状态未知', variant: 'warning-light' })
    }
    expect(hasSettlingDocuments([{ status: 'completed' }, { status: 'failed' }])).toBe(false)
    expect(hasSettlingDocuments([{ status: 'completed' }, { status: 'finalizing' }])).toBe(true)
    const refreshing = { id: 'b', status: 'completed' as const, summaryBusy: true }
    expect(hasSettlingDocuments([refreshing])).toBe(true)
    expect(documentsSignature([refreshing])).not.toBe(documentsSignature([{ ...refreshing, summaryBusy: false }]))
    expect(documentsSignature([{ id: 'a', status: 'pending' }, { id: 'b', status: 'completed' }])).toBe('a:pending|b:completed')
  })

  it('私人库可用时给出使用或使用中；不可用时没有入口；共享库按授权给出权限', () => {
    const row = (state: KnowledgeLibrariesResult['private']['state'], selectedId: string | null = null) => libraryRows(libraries(state), selectedId)[0]
    expect(row('ready')).toMatchObject({ action: 'select', canManage: true, state: { label: '可用', variant: 'outline' }, name: '我的知识库' })
    expect(row('ready', PRIVATE_ID)).toMatchObject({ action: 'current' })
    expect(row('unavailable')).toMatchObject({ action: 'none', canManage: null, state: { label: '暂不可用', variant: 'warning-light' } })
    const rows = libraryRows(ready, SHARED_ID)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ action: 'current', canManage: false, state: null, description: '团队共用' })
    expect(libraryRows(ready, PRIVATE_ID)[1]).toMatchObject({ action: 'select' })
    expect(libraryAccessLabel(true)).toBe('可维护')
    expect(libraryAccessLabel(false)).toBe('只读')
  })

  it('可见范围说明：私人库只有自己可见，共享库区分维护与只读', () => {
    expect(libraryScopeText(privateLibrary)).toBe('只有你自己可见。')
    expect(libraryScopeText({ ...sharedLibrary, canManage: true })).toContain('你可以上传和删除')
    expect(libraryScopeText(sharedLibrary)).toContain('上传和删除由维护者负责')
    expect(libraryScopeText(sharedLibrary)).toContain('所有获授权的成员')
  })

  it('选择只对可用的库有效：私人库仅在可用时可用', () => {
    expect(findKnowledgeLibrary(ready, PRIVATE_ID)).toBe(privateLibrary)
    expect(findKnowledgeLibrary(libraries('unavailable'), PRIVATE_ID)).toBeNull()
    expect(findKnowledgeLibrary(ready, 'unknown-id')).toBeNull()
    expect(findKnowledgeLibrary(ready, null)).toBeNull()
    expect(keepKnowledgeSelection(SHARED_ID, ready)).toBe(SHARED_ID)
    expect(keepKnowledgeSelection(SHARED_ID, libraries('ready', []))).toBeNull()
  })
})

describe('列表刷新后对选择的处置', () => {
  it('刷新保留有效选择、丢掉失效选择', () => {
    expect(resolveLibrariesApply(SHARED_ID, ready)).toEqual({ type: 'keep' })
    expect(resolveLibrariesApply(null, ready)).toEqual({ type: 'keep' })
    expect(resolveLibrariesApply(PRIVATE_ID, ready)).toEqual({ type: 'keep' })
    expect(resolveLibrariesApply(SHARED_ID, libraries('ready', []))).toEqual({ type: 'drop' })
    expect(resolveLibrariesApply(PRIVATE_ID, libraries('unavailable'))).toEqual({ type: 'drop' })
  })
})

describe('错误文案', () => {
  it('只显示本地文案：已知错误码各有一条，且不回显服务端说明', () => {
    const serverText = new KnowledgeApiError('not_found', 404)
    expect(serverText.message).not.toMatch(/[\u4e00-\u9fff]/)
    for (const name of [
      'not_found', 'knowledge_unavailable', 'secure_transport_required', 'origin_rejected', 'login_required', 'session_required',
      'password_change_required', 'role_required', 'invalid_request', 'invalid_file', 'file_too_large',
      'rate_limited', 'busy', 'library_exists', 'library_pending', 'document_limit', 'duplicate_file',
      'revision_conflict', 'bad_response', 'unauthorized', 'forbidden', 'unsupported_file',
    ]) {
      const message = knowledgeErrorMessage(code(name), '兜底文案')
      expect(message, name).not.toBe('兜底文案')
      expect(message, name).not.toContain(name)
    }
    expect(knowledgeErrorMessage(code('secure_transport_required'), '兜底')).not.toContain('仅私人')
    expect(knowledgeErrorMessage(code('library_pending'), '兜底')).toContain('联系平台维护人员')
    expect(knowledgeErrorMessage(code('library_pending'), '兜底')).toContain('不要重复')
  })

  it('没有 code 时按 HTTP 状态推出语义；未知错误与断网各有兜底', () => {
    expect(knowledgeErrorMessage(new KnowledgeApiError('', 404), '兜底')).toBe(knowledgeErrorMessage(code('not_found'), '兜底'))
    expect(knowledgeErrorMessage(new KnowledgeApiError('', 413), '兜底')).toContain(KNOWLEDGE_FILE_MAX_LABEL)
    expect(knowledgeErrorMessage(new KnowledgeApiError('', 429), '兜底')).toContain('频繁')
    expect(knowledgeErrorMessage(new KnowledgeApiError('', 503), '兜底')).toBe('兜底')
    expect(knowledgeErrorMessage(new KnowledgeApiError('brand-new', 400), '兜底')).toBe('兜底')
    expect(knowledgeErrorMessage(new TypeError('Failed to fetch'), '兜底')).toContain('网络')
    expect(knowledgeErrorMessage(new Error('x'), '兜底')).toBe('兜底')
    expect(knowledgeErrorMessage('not an error', '兜底')).toBe('兜底')
  })

  it('不再放行的错误：not_found 与登录失效等都算访问丢失', () => {
    for (const name of ['not_found', 'login_required', 'session_required', 'password_change_required', 'role_required']) {
      expect(isAccessLostError(code(name)), name).toBe(true)
    }
    for (const name of ['revision_conflict', 'library_pending', 'rate_limited', 'invalid_file', 'knowledge_unavailable']) {
      expect(isAccessLostError(code(name)), name).toBe(false)
    }
    expect(isAccessLostError(new TypeError('Failed to fetch'))).toBe(false)
  })
})

describe('请求代次', () => {
  it('同一条道上新读取顶掉旧读取；作废后在途与之后到达的结果都不再被接受', () => {
    const lane = createRequestLane()
    const first = lane.begin()
    expect(lane.isCurrent(first)).toBe(true)
    const second = lane.begin()
    expect(lane.isCurrent(first)).toBe(false)
    expect(lane.isCurrent(second)).toBe(true)
    lane.invalidate()
    expect(lane.isCurrent(second)).toBe(false)
    expect(lane.isCurrent(lane.begin())).toBe(true)
  })

  it('写入只看内容代次：切库、退出登录之前的写入结果不再生效', () => {
    const lane = createRequestLane()
    const token = lane.token()
    expect(lane.isLive(token)).toBe(true)
    lane.begin()
    expect(lane.isLive(token)).toBe(true)
    lane.invalidate()
    expect(lane.isLive(token)).toBe(false)
    expect(lane.isLive(lane.token())).toBe(true)
  })

  it('两条道互不影响：资料刷新不会让检索结果作废', () => {
    const documents = createRequestLane()
    const search = createRequestLane()
    const searchTicket = search.begin()
    documents.begin()
    documents.invalidate()
    expect(search.isCurrent(searchTicket)).toBe(true)
  })
})

describe('弹窗关闭后的焦点去处', () => {
  // 静态渲染的环境没有布局：用替身按「当前宽度下看不看得见」区分两套布局里的同一个入口。
  const node = (value: string, visible: boolean, disabled = false) => ({
    dataset: { knowledgeEntry: value }, disabled,
    getClientRects: () => (visible ? [{}] : []),
  })
  const page = (...nodes: object[]) => {
    const selectors: string[] = []
    const root = { querySelectorAll: (selector: string) => { selectors.push(selector); return nodes } } as unknown as ParentNode
    return { root, selectors }
  }
  const heading = () => ({ dataset: {}, disabled: false, getClientRects: () => [] }) as unknown as HTMLElement

  it('取消时交给当前看得见的删除入口，不管它在表格里还是列表里；入口被禁用就交给区域标题', () => {
    const entry = documentRemoveEntry('d1')
    const wide = node(entry, true)
    const narrow = node(entry, false)
    expect(dialogFocusTarget(page(wide, narrow).root, null, entry, heading())).toBe(wide)
    expect(dialogFocusTarget(page(narrow, wide).root, null, entry, heading())).toBe(wide)
    const title = heading()
    expect(dialogFocusTarget(page(node(entry, true, true)).root, null, entry, title)).toBe(title)
  })

  it('成功后的指定去处优先；删除已提交或那一行已经不在时没有入口，交给区域标题', () => {
    const after = heading()
    expect(dialogFocusTarget(page(node('document-remove:d1', true)).root, after, 'document-remove:d1', null)).toBe(after)
    const title = heading()
    expect(dialogFocusTarget(page().root, null, null, title)).toBe(title)
    expect(dialogFocusTarget(page().root, null, 'document-remove:d1', title)).toBe(title)
    // 连标题都没有（内容已清空）时返回空：调用方保持默认行为。
    expect(dialogFocusTarget(page().root, null, null, null)).toBeNull()
  })

  it('入口名要整个相等：前缀相同的另一份资料不算', () => {
    const other = node('document-remove:d10', true)
    const own = node('document-remove:d1', false)
    expect(visibleEntry(page(other, own).root, documentRemoveEntry('d1'))).toBe(own)
    expect(visibleEntry(page(other).root, documentRemoveEntry('d1'))).toBeNull()
  })

  it('都没有布局信息时取第一个，查找用统一的属性名', () => {
    const entry = documentRemoveEntry('d1')
    const first = node(entry, false)
    const second = node(entry, false)
    const { root, selectors } = page(first, second)
    expect(visibleEntry(root, entry)).toBe(first)
    expect(selectors).toEqual([`[${KNOWLEDGE_ENTRY_ATTR}]`])
    expect(KNOWLEDGE_ENTRY_ATTR).toBe('data-knowledge-entry')
    expect(documentRemoveEntry('d1')).toBe('document-remove:d1')
  })
})

it('只给可检索的正文标记已可用，独立展示已核实的后台任务', () => {
  const d = { status: 'finalizing' as const, searchable: true, wikiProgress: 'running' as const }
  expect(documentBadges(d).map(b => b.label)).toEqual(['已可用', 'Wiki 生成中'])
  expect(documentBadges({ ...d, wikiProgress: 'pending' }).map(b => b.label)).toEqual(['已可用', 'Wiki 排队中'])
  expect(documentBadges({ ...d, wikiProgress: undefined, summaryBusy: true }).map(b => b.label)).toEqual(['已可用', '摘要生成中'])
  expect(documentBadges({ ...d, searchable: false }).map(b => b.label)).toEqual(['后台处理中'])
  expect(documentBadges({ ...d, status: 'completed' }).map(b => b.label)).toEqual(['已完成'])
  expect(documentBadges({ ...d, status: 'failed' }).map(b => b.label)).toEqual(['解析失败'])
  expect(documentBadges({ ...d, status: 'completed', issue: 'summary' }).map(b => b.label)).toEqual(['已可用', '摘要失败'])
})
