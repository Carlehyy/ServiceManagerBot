import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react'
import { Catalog, Share } from './Catalog'
import { Reader } from './Reader'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import type { DialogContent } from '@/components/dialog-content'
import { PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import {
  knowledgeRequest, KNOWLEDGE_PATH, downloadKnowledgeDocument, listKnowledgeDocuments, listKnowledgeLibraries,
  removeKnowledgeDocument, searchKnowledgeLibrary, uploadKnowledgeDocument,
  type KnowledgeDocument, type KnowledgeLibrariesResult, type KnowledgeLibrary, type KnowledgeSearchResult,
} from './memberApi'
import {
  createRequestLane, dialogFocusTarget, documentsSignature, documentRemoveEntry, findKnowledgeLibrary,
  hasSettlingDocuments, isAccessLostError, KNOWLEDGE_DOCUMENT_LIMIT, knowledgeErrorCode, knowledgeErrorMessage,
  knowledgeFileProblem, resolveLibrariesApply, searchQueryProblem, type MemberOperation, type RequestLane,
} from './memberFlow'
import { pickKnowledgeFile, saveKnowledgeDownload } from './memberFiles'
import { DocumentsPanel, LibraryFrame, SearchPanel, type DocumentsOutcome, type SearchOutcome } from './MemberViews'
import { RemoveDocumentDialog, SharedUploadDialog } from './MemberDialogs'

/**
 * 知识治理（成员）：登录即用，主动建库，按授权协作。
 * 选中一个库后可以上传资料、查看解析进度、检索片段并下载原文。
 *
 * 内容隔离靠三条规则：
 * 1. 每条数据道（知识库列表、资料、检索）带代次：新请求顶掉旧请求，切库、退出登录后在途的一律作废；
 * 2. 服务端不再放行当前库（撤权、内容不存在、登录态失效）时，内容立刻清空；
 * 3. 检索词和内容只在内存里：不写浏览器存储，不进地址栏，离开页面即清。
 */

type CloseAutoFocus = ComponentProps<typeof DialogContent>['onCloseAutoFocus']

/** 解析进度的刷新间隔：只在有资料还在变化时刷新。 */
const POLL_MS = 4_000
/** 刷新这么多次（约 10 分钟）仍没有任何状态变化就停下自动刷新，等用户手动重试；大文件的解析可能要几分钟。 */
const MAX_STALLED_POLLS = 150

interface LibrariesView {
  data: KnowledgeLibrariesResult | null
  loading: boolean
  refreshing: boolean
  /** 首载失败的原因；已有数据时是「刷新失败：…」。 */
  error: string
}
const LIBRARIES_INITIAL: LibrariesView = { data: null, loading: true, refreshing: false, error: '' }

type DocumentsState =
  | { status: 'idle' }
  | { status: 'loading'; libraryId: string }
  | { status: 'error'; libraryId: string; message: string }
  | {
    status: 'ready'
    libraryId: string
    documents: KnowledgeDocument[]
    refreshing: boolean
    /** 刷新失败的原因：已有列表时只提示、不清空。 */
    error: string
    stalled: boolean
  }
const DOCUMENTS_IDLE: DocumentsState = { status: 'idle' }

type Scan = {
  results: KnowledgeSearchResult[]
  checked: number
  total: number
  next: { cursor: string; page: number } | null
}
type SearchState =
  | { status: 'idle' }
  | { status: 'loading'; libraryId: string; query: string }
  | { status: 'error'; libraryId: string; query: string; message: string }
  | { status: 'ready'; libraryId: string; query: string; results: KnowledgeSearchResult[]; scan?: Scan }
const SEARCH_IDLE: SearchState = { status: 'idle' }

interface Notice {
  variant: 'info' | 'warning'
  title: string
  message: string
}

interface UploadTarget {
  libraryId: string
  libraryName: string
  file: File
}

/** 不参与渲染的运行态：代次、在途请求、当前选择，以及异步回调里要读的最新值。 */
interface Runtime {
  mounted: boolean
  /** 内容代次：任何一次清空内容都会让它递增。 */
  content: RequestLane
  libraries: RequestLane
  documents: RequestLane
  search: RequestLane
  librariesAbort: AbortController | null
  documentsAbort: AbortController | null
  searchAbort: AbortController | null
  uploadAbort: AbortController | null
  downloadAbort: AbortController | null
  downloading: string | null
  /** 当前选中库的资料数量；选择文件之后仍要按最新数量核对上限。 */
  documentCount: number
  busy: MemberOperation
  selection: string | null
  librariesData: KnowledgeLibrariesResult | null
  pollSignature: string
  stalledPolls: number
  lastSearch: { status: 'ready' | 'error'; query: string; literal: boolean } | null
  uploadTarget: UploadTarget | null
  removeTarget: KnowledgeDocument | null
  /** 打开删除确认框的那份资料：关闭时按它在两种宽度下找删除入口。 */
  removeEntry: string | null
  /** 删除已提交：那一行随即消失或被禁用，关闭确认框时把焦点交给资料区标题。 */
  removeFocusTitle: boolean
}

function createRuntime(): Runtime {
  return {
    mounted: false,
    content: createRequestLane(),
    libraries: createRequestLane(),
    documents: createRequestLane(),
    search: createRequestLane(),
    librariesAbort: null,
    documentsAbort: null,
    searchAbort: null,
    uploadAbort: null,
    downloadAbort: null,
    downloading: null,
    documentCount: 0,
    busy: null,
    selection: null,
    librariesData: null,
    pollSignature: '',
    stalledPolls: 0,
    lastSearch: null,
    uploadTarget: null,
    removeTarget: null,
    removeEntry: null,
    removeFocusTitle: false,
  }
}

export function KnowledgePage() {
  const [libraries, setLibraries] = useState<LibrariesView>(LIBRARIES_INITIAL)
  const [readerVersion, refreshReader] = useState(0)
  const [librariesReload, setLibrariesReload] = useState(0)
  const [selection, setSelection] = useState<string | null>(null)
  const [documents, setDocuments] = useState<DocumentsState>(DOCUMENTS_IDLE)
  const [search, setSearch] = useState<SearchState>(SEARCH_IDLE)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<MemberOperation>(null)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [operationError, setOperationError] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [uploadTarget, setUploadTargetState] = useState<UploadTarget | null>(null)
  const [uploadError, setUploadError] = useState('')
  const [removeTarget, setRemoveTargetState] = useState<KnowledgeDocument | null>(null)
  const [removeError, setRemoveError] = useState('')
  const [rt] = useState(createRuntime)

  /** 请求知识库列表重新同步。经状态触发，回调之间不互相引用，避免闭包成环。 */
  const requestLibrariesReload = useCallback(() => { setLibrariesReload(value => value + 1) }, [])

  const focusElement = useCallback((id: string) => {
    // 等这一帧提交完再看：原来的焦点元素被清掉了（按钮随内容消失）才接住焦点，落回页面顶部；
    // 焦点仍在别处（例如侧栏）时不抢。
    window.requestAnimationFrame(() => {
      const active = document.activeElement
      if (active && active !== document.body && active.isConnected) return
      document.getElementById(id)?.focus({ preventScroll: true })
    })
  }, [])

  const setUploadTarget = (value: UploadTarget | null) => {
    rt.uploadTarget = value
    setUploadTargetState(value)
  }

  const setRemoveTarget = (value: KnowledgeDocument | null) => {
    rt.removeTarget = value
    setRemoveTargetState(value)
  }

  /** 清掉当前选中库的全部内容，并让它在途的请求全部作废：切库、锁定、撤权、离开页面都走这里。 */
  const clearContent = useCallback(() => {
    rt.content.invalidate()
    rt.documents.invalidate()
    rt.search.invalidate()
    rt.documentsAbort?.abort()
    rt.searchAbort?.abort()
    rt.uploadAbort?.abort()
    rt.downloadAbort?.abort()
    rt.documentsAbort = null
    rt.searchAbort = null
    rt.uploadAbort = null
    rt.downloadAbort = null
    rt.downloading = null
    rt.documentCount = 0
    rt.pollSignature = ''
    rt.stalledPolls = 0
    rt.lastSearch = null
    rt.uploadTarget = null
    rt.removeTarget = null
    rt.removeEntry = null
    rt.removeFocusTitle = false
    setDocuments(DOCUMENTS_IDLE)
    setSearch(SEARCH_IDLE)
    setQuery('')
    setDownloadingId(null)
    setOperationError('')
    setUploadTargetState(null)
    setUploadError('')
    setRemoveTargetState(null)
    setRemoveError('')
  }, [rt])

/** 放弃当前选择：内容清空，并提示成员重新选择。 */
  const dropSelection = useCallback(() => {
    clearContent()
    rt.selection = null
    setSelection(null)
    focusElement('knowledge-library-heading')
    setNotice({
      variant: 'warning',
      title: '知识库已不可用',
      message: '授权可能已变更，或内容已不存在。请刷新知识库列表后重新选择。',
    })
  }, [clearContent, focusElement, rt])

  /**
   * 请求被服务端拒绝后的状态同步：已经不放行这个选择时内容立即清掉，
   * 授权或准备状态有变化时刷新列表，由刷新结果决定选择是否保留。
   */
  const syncAfterFailure = useCallback((libraryId: string, error: unknown) => {
    if (!rt.mounted || rt.selection !== libraryId) return
    const code = knowledgeErrorCode(error)
    if (isAccessLostError(error)) {
      // 登录失效（login_required）已由壳层接管回到登录页：这里只清内容，不再发请求。
      dropSelection()
      if (code !== 'login_required' && code !== 'unauthorized') requestLibrariesReload()
      return
    }
    if (code === 'revision_conflict' || code === 'library_pending' || code === 'knowledge_unavailable') {
      requestLibrariesReload()
    }
  }, [dropSelection, requestLibrariesReload, rt])

  const loadDocuments = useCallback(async (silent = false) => {
    const libraryId = rt.selection
    if (!rt.mounted || !libraryId) return
    const ticket = rt.documents.begin()
    rt.documentsAbort?.abort()
    const controller = new AbortController()
    rt.documentsAbort = controller
    if (!silent) {
      rt.pollSignature = ''
      rt.stalledPolls = 0
      // 已有列表的重试保留表格，只清掉错误并显示刷新中；首载才换成骨架。
      setDocuments(current => current.status === 'ready' && current.libraryId === libraryId
        ? { ...current, refreshing: true, error: '', stalled: false }
        : { status: 'loading', libraryId })
    } else {
      setDocuments(current => current.status === 'ready' && current.libraryId === libraryId ? { ...current, refreshing: true } : current)
    }
    try {
      const result = await listKnowledgeDocuments(libraryId, controller.signal)
      if (!rt.mounted || !rt.documents.isCurrent(ticket)) return
      rt.documentsAbort = null
      rt.documentCount = result.length
      const signature = documentsSignature(result)
      if (silent && signature === rt.pollSignature) rt.stalledPolls += 1
      else {
        rt.pollSignature = signature
        rt.stalledPolls = 0
      }
      setDocuments({ status: 'ready', libraryId, documents: result, refreshing: false, error: '', stalled: rt.stalledPolls >= MAX_STALLED_POLLS })
    } catch (error) {
      if (!rt.mounted || !rt.documents.isCurrent(ticket) || controller.signal.aborted) return
      rt.documentsAbort = null
      const message = knowledgeErrorMessage(error, '资料加载失败，请稍后重试')
      setDocuments(current => current.status === 'ready' && current.libraryId === libraryId
        ? { ...current, refreshing: false, error: message }
        : { status: 'error', libraryId, message })
      syncAfterFailure(libraryId, error)
    }
  }, [rt, syncAfterFailure])

  /** 切换选中库：旧库的内容立刻清空、在途请求作废，再加载新库的资料。 */
  const selectLibrary = useCallback((libraryId: string, focus = false) => {
    if (!rt.mounted || rt.busy !== null || rt.selection === libraryId) return
    clearContent()
    rt.selection = libraryId
    setSelection(libraryId)
    setNotice(null)
    if (focus) focusElement('knowledge-library-heading')
    void loadDocuments()
  }, [clearContent, focusElement, loadDocuments, rt])

  const applyLibraries = useCallback((result: KnowledgeLibrariesResult) => {
    const plan = resolveLibrariesApply(rt.selection, result)
    rt.librariesData = result
    setLibraries({ data: result, loading: false, refreshing: false, error: '' })
    if (plan.type === 'drop') {
      // 服务端不再承认这个选择（授权被撤或库不可用）：不保留它，内容随之清空。
      dropSelection()
      return
    }
  }, [dropSelection, rt])

  const loadLibraries = useCallback(async () => {
    if (!rt.mounted) return
    const ticket = rt.libraries.begin()
    rt.librariesAbort?.abort()
    const controller = new AbortController()
    rt.librariesAbort = controller
    setLibraries(current => ({ ...current, loading: current.data === null, refreshing: true, error: '' }))
    try {
      const result = await listKnowledgeLibraries(controller.signal)
      if (!rt.mounted || !rt.libraries.isCurrent(ticket)) return
      rt.librariesAbort = null
      applyLibraries(result)
    } catch (error) {
      if (!rt.mounted || !rt.libraries.isCurrent(ticket) || controller.signal.aborted) return
      rt.librariesAbort = null
      const message = knowledgeErrorMessage(error, '知识库列表加载失败，请稍后重试')
      setLibraries(current => ({
        data: current.data,
        loading: false,
        refreshing: false,
        error: current.data ? `刷新失败：${message}` : message,
      }))
    }
  }, [applyLibraries, rt])

  const runSearch = useCallback(async (text: string, literal = false, previous?: Scan) => {
    const libraryId = rt.selection
    const trimmed = text.trim()
    if (!rt.mounted || !libraryId || searchQueryProblem(trimmed)) return
    const ticket = rt.search.begin()
    rt.searchAbort?.abort()
    const controller = new AbortController()
    rt.searchAbort = controller
    setSearch({ status: 'loading', libraryId, query: trimmed })
    try {
      const scan = literal ? await knowledgeRequest<Scan>(KNOWLEDGE_PATH + '/libraries/' + libraryId + '/literal',
        'POST', { query: trimmed, ...previous?.next }, controller.signal) : undefined
      if (scan && previous) scan.results = [...previous.results, ...scan.results]
      const results = scan?.results ?? await searchKnowledgeLibrary(libraryId, trimmed, controller.signal)
      if (!rt.mounted || !rt.search.isCurrent(ticket)) return
      rt.searchAbort = null
      rt.lastSearch = { status: 'ready', query: trimmed, literal }
      setSearch({ status: 'ready', libraryId, query: trimmed, results, scan })
    } catch (error) {
      if (!rt.mounted || !rt.search.isCurrent(ticket) || controller.signal.aborted) return
      rt.searchAbort = null
      rt.lastSearch = { status: 'error', query: trimmed, literal }
      setSearch({ status: 'error', libraryId, query: trimmed, message: literal && knowledgeErrorCode(error) === 'revision_conflict'
        ? '资料列表已变化，请重新查找' : knowledgeErrorMessage(error, '检索失败，请稍后重试') })
      syncAfterFailure(libraryId, error)
    }
  }, [rt, syncAfterFailure])

  // ---------- 生命周期与定时 ----------

  /** 离开页面或登录状态失效：私人库的内容不能留在内存里等着被恢复显示。 */
  const destroySensitiveState = useCallback(() => {
    rt.content.invalidate()
    rt.libraries.invalidate()
    rt.librariesAbort?.abort()
    rt.librariesAbort = null
    rt.busy = null
    rt.selection = null
    rt.librariesData = null
    clearContent()
    setSelection(null)
    setPending(null)
    setNotice(null)
    setLibraries(LIBRARIES_INITIAL)
  }, [clearContent, rt])

  useEffect(() => {
    rt.mounted = true
    void loadLibraries()
    // 从往返缓存恢复时内容已被清空：重新读取。
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && rt.mounted) void loadLibraries()
    }
    window.addEventListener('pagehide', destroySensitiveState)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('smbot:unauthorized', destroySensitiveState)
    return () => {
      rt.mounted = false
      rt.content.invalidate()
      rt.libraries.invalidate()
      rt.librariesAbort?.abort()
      rt.librariesAbort = null
      window.removeEventListener('pagehide', destroySensitiveState)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('smbot:unauthorized', destroySensitiveState)
    }
  }, [destroySensitiveState, loadLibraries, rt])

  useEffect(() => {
    if (librariesReload > 0) void loadLibraries()
  }, [librariesReload, loadLibraries])

  const pollingPaused = documents.status !== 'ready' || documents.refreshing || documents.error !== '' || documents.stalled
    || !hasSettlingDocuments(documents.documents)

  /** 有资料还在解析或删除时低频刷新进度；没有变化、刷新失败或没有在途状态时停下。 */
  useEffect(() => {
    if (pollingPaused) return
    const timer = window.setTimeout(() => { void loadDocuments(true) }, POLL_MS)
    const onVisibilityChange = () => {
      // 后台标签页的定时器会被浏览器推迟：回到前台立刻补一次，不等下一个间隔。
      if (document.visibilityState !== 'visible') return
      window.clearTimeout(timer)
      void loadDocuments(true)
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [documents, loadDocuments, pollingPaused])

  // ---------- 操作 ----------

  const begin = (operation: Exclude<MemberOperation, null>): boolean => {
    if (!rt.mounted || rt.busy !== null) return false
    rt.busy = operation
    setPending(operation)
    return true
  }

  const end = () => {
    rt.busy = null
    if (rt.mounted) setPending(null)
  }

  const uploadFile = async (libraryId: string, file: File, fromDialog: boolean) => {
    if (!rt.mounted || rt.selection !== libraryId || !begin('upload')) return
    const token = rt.content.token()
    const controller = new AbortController()
    rt.uploadAbort = controller
    setOperationError('')
    setUploadError('')
    try {
      await uploadKnowledgeDocument(libraryId, file, controller.signal)
      if (!rt.mounted || !rt.content.isLive(token)) return
      setUploadTarget(null)
      toast.success('已上传，索引就绪后即可检索')
      // 不在本地插入一行假装成功：刷新列表，看服务端给出的待解析状态。
      void loadDocuments()
    } catch (error) {
      if (!rt.mounted || !rt.content.isLive(token) || controller.signal.aborted) return
      // 服务端给上传限时：连接慢或文件大时请求会中途断开，表现为网络错误，按上传说明原因。
      const message = knowledgeErrorMessage(error, '上传失败，请稍后重试', '上传没有完成，请检查网络后重试；文件较大时请在网络稳定的地方再试')
      // 共享库的确认弹窗还开着：错误显示在弹窗里，可以直接重试。
      if (fromDialog) setUploadError(message)
      else setOperationError(message)
      syncAfterFailure(libraryId, error)
    } finally {
      rt.uploadAbort = null
      end()
    }
  }

  const startUpload = async () => {
    const libraryId = rt.selection
    const library = rt.librariesData ? findKnowledgeLibrary(rt.librariesData, libraryId) : null
    if (!rt.mounted || !libraryId || !library?.canManage || rt.busy !== null) return
    setOperationError('')
    const token = rt.content.token()
    let file: File | null
    try {
      file = await pickKnowledgeFile()
    } catch {
      if (rt.mounted && rt.content.isLive(token)) setOperationError('无法打开文件选择框，请更换浏览器后重试')
      return
    }
    // 选择文件期间可能已经切库或退出登录：这次选择作废，不把文件传到别的库。
    if (!rt.mounted || !rt.content.isLive(token) || rt.selection !== libraryId || rt.busy !== null) return
    if (!file) return
    const problem = knowledgeFileProblem(file, rt.documentCount)
    if (problem) {
      setOperationError(problem)
      return
    }
    // 上传到共享库之前先确认可见范围；私人库直接上传。
    if (library.kind === 'shared' || library.sharedCount) {
      setUploadError('')
      setUploadTarget({ libraryId, libraryName: library.name, file })
      return
    }
    await uploadFile(libraryId, file, false)
  }

  const closeUploadDialog = (open: boolean) => {
    if (open) return
    if (rt.busy === 'upload') return
    setUploadTarget(null)
    setUploadError('')
  }

  const confirmSharedUpload = () => {
    const target = rt.uploadTarget
    if (!target) return
    void uploadFile(target.libraryId, target.file, true)
  }

  const openRemove = (item: KnowledgeDocument) => {
    if (!rt.mounted || rt.busy !== null) return
    rt.removeEntry = item.id
    rt.removeFocusTitle = false
    setRemoveError('')
    setRemoveTarget(item)
  }

  const closeRemoveDialog = (open: boolean) => {
    if (open) return
    if (rt.busy === 'remove') return
    setRemoveTarget(null)
    setRemoveError('')
  }

  /**
   * 取消时交还给这份资料的删除入口：宽屏表格与窄屏列表各有一个，取当前宽度下看得见的那个。
   * 删除已提交、那一行已经消失或被禁用时接不住焦点，交给资料区的标题。
   */
  const removeCloseFocus: CloseAutoFocus = event => {
    const entry = !rt.removeFocusTitle && rt.removeEntry !== null ? documentRemoveEntry(rt.removeEntry) : null
    const target = dialogFocusTarget(document, null, entry, document.getElementById('knowledge-documents-title'))
    rt.removeFocusTitle = false
    rt.removeEntry = null
    if (!target) return
    event.preventDefault()
    target.focus({ preventScroll: true })
  }

  const confirmRemove = async () => {
    const target = rt.removeTarget
    const libraryId = rt.selection
    if (!target || !libraryId || !begin('remove')) return
    const token = rt.content.token()
    setRemoveError('')
    try {
      await removeKnowledgeDocument(libraryId, target.id)
      if (!rt.mounted || !rt.content.isLive(token)) return
      // 删除已提交：那一行马上会变成「删除中」或消失，关闭确认框时焦点交给资料区标题。
      rt.removeFocusTitle = true
      setRemoveTarget(null)
      toast.success('已提交删除，正在从知识库移除')
      // 删除是异步的：刷新列表看服务端给出的「删除中」或移除，不在本地假装它已经消失。
      void loadDocuments()
      // 检索结果里可能还有它的片段：有结果时重查一次。
      if (rt.lastSearch?.status === 'ready') void runSearch(rt.lastSearch.query, rt.lastSearch.literal)
    } catch (error) {
      if (!rt.mounted || !rt.content.isLive(token)) return
      const code = knowledgeErrorCode(error)
      if (code === 'not_found') {
        // 已经不在库里：关掉确认框，按服务端列表刷新。
        setRemoveTarget(null)
        void loadDocuments()
        return
      }
      setRemoveError(knowledgeErrorMessage(error, '删除失败，请稍后重试'))
      syncAfterFailure(libraryId, error)
    } finally {
      end()
    }
  }

  const downloadDocument = async (documentId: string, documentName: string) => {
    const libraryId = rt.selection
    if (!rt.mounted || !libraryId || rt.downloading !== null) return
    const token = rt.content.token()
    const controller = new AbortController()
    rt.downloadAbort = controller
    rt.downloading = documentId
    setDownloadingId(documentId)
    try {
      const file = await downloadKnowledgeDocument(libraryId, documentId, documentName, controller.signal)
      // 切库或退出登录之后才到达的文件不再存到本机。
      if (!rt.mounted || !rt.content.isLive(token)) return
      saveKnowledgeDownload(file.blob, file.filename)
    } catch (error) {
      if (!rt.mounted || !rt.content.isLive(token) || controller.signal.aborted) return
      setOperationError(knowledgeErrorMessage(error, '下载失败，请稍后重试'))
      syncAfterFailure(libraryId, error)
    } finally {
      // 内容已被清空时下载状态也已重置：只清理属于这次请求的那一个。
      if (rt.downloadAbort === controller) {
        rt.downloadAbort = null
        rt.downloading = null
        if (rt.mounted) setDownloadingId(null)
      }
    }
  }

  const submitSearch = () => {
    if (!query.trim()) return
    void runSearch(query)
  }

  // ---------- 渲染 ----------

  const data = libraries.data
  const selected = data ? findKnowledgeLibrary(data, selection) : null
  const busy = pending !== null
  const documentCount = documents.status === 'ready' ? documents.documents.length : 0
  const documentsOutcome: DocumentsOutcome = documents.status === 'idle'
    ? { status: 'loading' }
    : documents.status === 'error'
      ? { status: 'error', message: documents.message }
      : documents
  const searchOutcome: SearchOutcome = search.status === 'ready'
    ? search.results.length === 0 ? { status: 'empty' } : { status: 'ready', results: search.results }
    : search.status === 'error'
      ? { status: 'error', message: search.message }
      : { status: search.status }
  const retrySearch = () => void runSearch(search.status === 'error' || search.status === 'ready' ? search.query : query, rt.lastSearch?.literal)

  return <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-4">
    <PageHead
      title="知识治理"
      desc={selected?.name ?? "整理个人资料，与同事共同维护知识库"}
      right={
        <Button type="button" variant="outline" disabled={libraries.refreshing || busy} onClick={() => { void loadLibraries(); if (selection) { refreshReader(v => v + 1); void loadDocuments() } }}>
          {libraries.refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" aria-hidden />}刷新
        </Button>
      }
    />

    {notice && <Alert variant={notice.variant}>
      <AlertTitle>{notice.title}</AlertTitle>
      <AlertDescription>{notice.message}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => setNotice(null)}>关闭</Button></AlertAction>
    </Alert>}

    {!selected ? <Catalog data={data} error={libraries.error} refresh={loadLibraries} open={selectLibrary} /> :
      <div className="flex flex-wrap justify-between gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => {
          clearContent()
          rt.selection = null
          setSelection(null)
          setNotice(null)
          void loadLibraries()
        }}>返回知识库</Button>
        {selected.kind === 'private' && <Share library={selected} refresh={loadLibraries} />}
      </div>}

    {selected && <Reader key={selected.id} library={selected} docs={documents.status === 'ready' ? documents.documents : undefined}
      reloadVersion={readerVersion} upload={() => void startUpload()} blocked={busy || documentCount >= KNOWLEDGE_DOCUMENT_LIMIT}
      problem={operationError || (documents.status === 'error' ? documents.message : '')}
      reload={() => void loadDocuments()} lost={dropSelection}>
    {open => <LibraryFrame
      library={selected}
      busy={busy}
      pending={pending}
      uploadBlocked={documentCount >= KNOWLEDGE_DOCUMENT_LIMIT}
      operationError={operationError}
      onUpload={() => void startUpload()}
    >
      <SearchPanel
        query={query}
        outcome={searchOutcome}
        busy={busy}
        downloadingId={downloadingId}
        onQueryChange={value => {
          setQuery(value)
          rt.search.invalidate()
          rt.searchAbort?.abort()
          rt.lastSearch = null
          setSearch(SEARCH_IDLE)
        }}
        onSearch={submitSearch}
        onOpen={open}
        onLiteral={() => void runSearch(query, true)}
        scan={search.status === 'ready' ? search.scan : undefined}
        onContinue={search.status === 'ready' && search.scan?.next ? () => void runSearch(search.query, true, search.scan) : undefined}
        onRetry={retrySearch}
        onDownload={result => void downloadDocument(result.documentId, result.documentName)}
      />
      <DocumentsPanel
        outcome={documentsOutcome}
        canManage={Boolean(selected?.canManage)}
        busy={busy}
        downloadingId={downloadingId}
        removingId={pending === 'remove' ? removeTarget?.id ?? null : null}
        onUpload={() => void startUpload()}
        onRetry={() => void loadDocuments()}
        onDownload={item => void downloadDocument(item.id, item.name)}
        onRemove={openRemove}
      />
    </LibraryFrame>}
    </Reader>}

    <SharedUploadDialog
      open={uploadTarget !== null}
      libraryName={uploadTarget?.libraryName ?? ''}
      file={uploadTarget?.file ?? null}
      busy={pending === 'upload'}
      error={uploadError}
      returnFocusTo={() => document.getElementById('knowledge-library-heading')}
      onOpenChange={closeUploadDialog}
      onConfirm={confirmSharedUpload}
    />
    <RemoveDocumentDialog
      target={removeTarget}
      shared={selected?.kind === 'shared'}
      busy={pending === 'remove'}
      error={removeError}
      returnFocusTo={() => document.getElementById('knowledge-documents-title')}
      onCloseAutoFocus={removeCloseFocus}
      onOpenChange={closeRemoveDialog}
      onConfirm={() => void confirmRemove()}
    />
  </div>
}
