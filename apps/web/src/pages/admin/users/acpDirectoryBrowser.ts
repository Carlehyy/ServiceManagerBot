/**
 * 远程工作目录浏览器：路径工具、状态机、请求调度器（都可在 node 环境直接测）与把它们接起来的 React hook。
 *
 * 后端一次只允许同一台电脑有一个在途请求，所以这里按主机串行排队；429 按 500ms / 1000ms / 2000ms
 * 退避重试三次（覆盖环境检测等短时占用的时长）。
 * 缓存只活在组件里：切换电脑或卸载即清空，收起浏览区时保留。
 */
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react'
import { ApiError } from '@/lib/api'
import { hostCwdError, listHostDirectories, type DirectoryEntry, type DirectoryPage } from './acpWorkspace'

export type { DirectoryEntry, DirectoryPage }

/** 429 的重试间隔：最多重试三次。 */
export const DIRECTORY_RETRY_DELAYS = [500, 1000, 2000] as const

/* ------------------------------- 路径工具 ------------------------------- */

const DRIVE_PATH = /^[a-zA-Z]:\\/

/**
 * 规范化 Windows 路径：统一反斜杠、盘符大写、折叠重复分隔符、去掉尾随反斜杠（盘符根除外）。
 * 只认带盘符的绝对路径与 UNC 路径，其它输入返回 null。
 */
export function normalizeDirectoryPath(raw: string): string | null {
  const value = raw.trim().replace(/\//g, '\\')
  if (!value) return null
  const drive = value.slice(0, 2).toUpperCase()
  if (DRIVE_PATH.test(value)) {
    const rest = value.slice(2).replace(/\\{2,}/g, '\\').replace(/^\\+/, '').replace(/\\+$/, '')
    return rest ? `${drive}\\${rest}` : `${drive}\\`
  }
  if (value.startsWith('\\\\')) {
    const parts = value.slice(2).replace(/\\{2,}/g, '\\').replace(/^\\+/, '').replace(/\\+$/, '').split('\\')
    if (!parts[0] || !parts[1]) return null
    return `\\\\${parts[0]}\\${parts.slice(1).join('\\')}`
  }
  return null
}

/** 缓存键：同一台电脑的同一个目录（根用空串表示）。 */
export function directoryKey(hostId: string, path: string | null): string {
  return `${hostId}|${path ?? ''}`
}

/** 两个目录是否是同一个：忽略大小写与尾随分隔符。 */
export function sameDirectory(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b
  if (a.startsWith('/') || b.startsWith('/')) return a === b
  const left = normalizeDirectoryPath(a)
  const right = normalizeDirectoryPath(b)
  return left !== null && right !== null && left.toLowerCase() === right.toLowerCase()
}

export function directoryLocation(raw: string, posix: boolean): { path: string } | { message: string } {
  const error = hostCwdError(raw, posix ? 'linux' : 'windows')
  if (error) return { message: error }
  const path = raw.trim()
  if (posix) return { path: path.replace(/\/+$/, '') || '/' }
  if (path.startsWith('\\\\')) return { message: '共享路径只能手动输入，可继续保存。' }
  return { path: normalizeDirectoryPath(path) ?? path }
}

export function handleDirectoryEnter(event: { key: string; nativeEvent: { isComposing: boolean }; preventDefault: () => void }, locate: () => void) {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
  event.preventDefault()
  locate()
}

/* ------------------------------- 续页判定 ------------------------------- */

/**
 * 续页入口提前触发的距离：入口上沿距浏览区下沿不足 48px（还没露出来）就算“已滚到”。
 * 交叉观察向下预留的余量用的也是这个数。
 */
export const LOAD_MORE_REACH = 48

/**
 * 续页入口是否已被滚到：入口上沿不高于浏览区下沿加余量。
 * 只看“到没到”，不看“在不在可视区内”：入口后面还有同级目录，拖动滚动条或按 End 一步越过它时，
 * 交叉观察只在“进入”的那一帧回调，越过就收不到通知，使用者会以为这个文件夹只有前 200 项。
 * 浏览区没有高度（隐藏或尚未布局）时不判定，避免误触发。
 */
export function loadMoreReached(entry: { top: number }, area: { top: number; bottom: number }, reach = LOAD_MORE_REACH): boolean {
  if (!(area.bottom > area.top)) return false
  return entry.top <= area.bottom + reach
}

/**
 * 一个目录里自动续页的上限：已加载的条目达到 1000（每页 200 的 5 倍）后，「加载更多」只响应点击。
 * 被越过的入口会一路续到列完，真机上万个子目录的文件夹（如系统的 WinSxS）就会被整个加载进来；
 * 列表越长每追加一页重绘越慢（实测 5000 条时每页约 1.2 秒），页面会明显发卡。
 */
export const DIRECTORY_AUTO_LOAD_LIMIT = 1000

/** 这个目录还能不能自动续页：已加载的条目未到上限时可以。 */
export function directoryAutoLoadAllowed(loaded: number): boolean {
  return loaded < DIRECTORY_AUTO_LOAD_LIMIT
}

/* ------------------------------- 错误映射 ------------------------------- */

export type DirectoryErrorTone = 'destructive' | 'info' | 'warning'
export type DirectoryError = {
  /** 给使用者看的中文说明。 */
  message: string
  /** 提示条的语气：电脑离线用 info，需要升级 Daemon 用 warning，其余是 destructive。 */
  tone: DirectoryErrorTone
  /** 后端机器码；没有时为 http_error / unknown。 */
  code: string
  status: number | null
}

/** 只含字母、数字、下划线的文案是机器码，不是给使用者看的句子；api() 兜底的 “HTTP 502” 同样不算说明。 */
const MACHINE_CODE = /^[A-Za-z0-9_]+$/
const HTTP_STATUS_TEXT = /^HTTP \d{3}$/

function sentenceOf(message: string): string | null {
  const value = message.trim()
  return value && !MACHINE_CODE.test(value) && !HTTP_STATUS_TEXT.test(value) ? value : null
}

/**
 * 失败原因：后端的中文句子最能说明具体原因，优先原样显示；只给机器码时按状态码换成中文。
 * 401 由 api() 统一派发会话失效事件，这里只留一句可读的说明。
 */
export function directoryErrorFrom(error: unknown): DirectoryError {
  if (error instanceof ApiError) {
    const code = error.code ?? ''
    const status = error.status
    const own = sentenceOf(error.message)
    if (status === 409 && code === 'daemon_host_offline') {
      return { tone: 'info', code, status, message: own ?? '这台电脑当前未连接，连上后可以浏览；也可以直接输入完整路径。' }
    }
    if (status === 409 && code === 'daemon_upgrade_required') {
      return { tone: 'warning', code, status, message: own ?? '这台电脑的 Daemon 版本过旧，请先升级 Daemon，或直接输入完整路径。' }
    }
    if (status === 404 && code === 'directory_not_found') {
      return { tone: 'destructive', code, status, message: own ?? '这个目录不存在或已被移动，请重新选择。' }
    }
    if (status === 403 && code === 'directory_denied') {
      return { tone: 'destructive', code, status, message: own ?? '没有权限读取这个目录，请换一个目录。' }
    }
    if (status === 400 && code === 'directory_invalid') {
      return { tone: 'destructive', code, status, message: own ?? '这个路径无法读取，请检查格式后重试。' }
    }
    if (status === 400 && code === 'directory_too_large') {
      return { tone: 'destructive', code, status, message: own ?? '这个目录的条目太多，请直接输入完整路径。' }
    }
    if (status === 401) {
      return { tone: 'info', code: code || 'unauthorized', status, message: own ?? '登录状态已失效，请重新登录后再浏览。' }
    }
    if (status === 429) {
      return { tone: 'destructive', code: code || 'rate_limited', status, message: own ?? '这台电脑正忙，请稍后重试。' }
    }
    if (status === 502) {
      return { tone: 'destructive', code: code || 'daemon_unavailable', status, message: own ?? '这台电脑上的 Daemon 没有响应，请稍后重试。' }
    }
    return { tone: 'destructive', code: code || 'http_error', status, message: own ?? `读取目录失败（HTTP ${status}），请重试。` }
  }
  const message = error instanceof Error ? sentenceOf(error.message) : null
  return { tone: 'destructive', code: 'unknown', status: null, message: message ?? '读取目录失败，请重试。' }
}

/* ------------------------------- 状态机 ------------------------------- */

export type DirectoryStatus = 'idle' | 'loading' | 'done' | 'error'

/** 一个已请求（或待请求）目录的缓存；收起后保留，切换电脑或卸载时丢弃。 */
export type DirectoryCacheEntry = {
  status: DirectoryStatus
  entries: DirectoryEntry[]
  total: number
  nextOffset: number | null
  /** 正在加载下一页；首屏加载用 status 表达。 */
  loadingMore: boolean
  /** 失败后重试要用的 offset，0 表示重新读第一页。 */
  retryOffset: number
  error: DirectoryError | null
}

export type DirectoryBrowserState = {
  /** 每次重置自增的代号：过时的响应凭它丢弃。 */
  epoch: number
  hostId: string
  /** 根请求返回的用户目录快捷入口。 */
  home: string | null
  /** 浏览区是否展开；收起后缓存与展开的目录都保留。 */
  open: boolean
  /** 从手输路径直接定位时，只渲染该目录及其子项。 */
  location?: string
  cache: Record<string, DirectoryCacheEntry>
  expanded: Record<string, true>
}

export type DirectoryBrowserAction =
  | { type: 'reset'; hostId: string }
  | { type: 'setOpen'; open: boolean }
  | { type: 'locate'; path: string | null }
  | { type: 'request'; epoch: number; path: string | null; offset: number }
  | { type: 'success'; epoch: number; path: string | null; offset: number; page: DirectoryPage }
  | { type: 'failure'; epoch: number; path: string | null; offset: number; error: DirectoryError }
  | { type: 'select'; path: string }
  | { type: 'retry'; path: string | null }

export function emptyDirectoryEntry(): DirectoryCacheEntry {
  return { status: 'idle', entries: [], total: 0, nextOffset: null, loadingMore: false, retryOffset: 0, error: null }
}

export function loadingDirectoryEntry(): DirectoryCacheEntry {
  return { ...emptyDirectoryEntry(), status: 'loading' }
}

export function loadedDirectoryEntry(entries: DirectoryEntry[], options: { total?: number; nextOffset?: number | null } = {}): DirectoryCacheEntry {
  return {
    status: 'done',
    entries,
    total: options.total ?? entries.length,
    nextOffset: options.nextOffset ?? null,
    loadingMore: false,
    retryOffset: 0,
    error: null,
  }
}

export function failedDirectoryEntry(error: DirectoryError): DirectoryCacheEntry {
  return { ...emptyDirectoryEntry(), status: 'error', error }
}

export function createDirectoryBrowserState(hostId: string, options: { open?: boolean } = {}): DirectoryBrowserState {
  return { epoch: 0, hostId, home: null, open: options.open ?? false, cache: {}, expanded: {} }
}

/** 续页只追加新条目：后端翻页期间目录可能变化，同一路径重复出现只保留第一次。 */
function appendEntries(current: DirectoryEntry[], incoming: DirectoryEntry[]): DirectoryEntry[] {
  const seen = new Set(current.map(entry => (entry.path.startsWith('/') ? entry.path : entry.path.toLowerCase())))
  const merged = [...current]
  for (const entry of incoming) {
    const key = (entry.path.startsWith('/') ? entry.path : entry.path.toLowerCase())
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  return merged
}

export function directoryBrowserReducer(state: DirectoryBrowserState, action: DirectoryBrowserAction): DirectoryBrowserState {
  switch (action.type) {
    case 'reset':
      // 换电脑：代号递增、缓存与展开状态清空；浏览区是否展开保持不变。
      return { ...createDirectoryBrowserState(action.hostId, { open: state.open }), epoch: state.epoch + 1 }
    case 'setOpen':
      return state.open === action.open ? state : { ...state, open: action.open }
    case 'locate':
      return { ...state, open: true, location: action.path ?? undefined }
    case 'request': {
      if (action.epoch !== state.epoch) return state
      const key = directoryKey(state.hostId, action.path)
      const current = state.cache[key] ?? emptyDirectoryEntry()
      return {
        ...state,
        cache: {
          ...state.cache,
          [key]: { ...current, status: 'loading', loadingMore: action.offset > 0, error: null, retryOffset: action.offset },
        },
      }
    }
    case 'success': {
      if (action.epoch !== state.epoch) return state
      const key = directoryKey(state.hostId, action.path)
      const current = state.cache[key]
      // 没发起过请求的目录（重置前的响应）不写入缓存。
      if (!current) return state
      const entries = action.offset === 0 ? action.page.entries : appendEntries(current.entries, action.page.entries)
      return {
        ...state,
        home: action.path === null ? action.page.home ?? state.home : state.home,
        cache: {
          ...state.cache,
          [key]: {
            status: 'done',
            entries,
            total: action.page.total,
            nextOffset: action.page.nextOffset,
            loadingMore: false,
            retryOffset: 0,
            error: null,
          },
        },
      }
    }
    case 'failure': {
      if (action.epoch !== state.epoch) return state
      const key = directoryKey(state.hostId, action.path)
      const current = state.cache[key]
      if (!current) return state
      return {
        ...state,
        cache: {
          ...state.cache,
          [key]: {
            ...current,
            // 已加载的条目继续显示，错误只落在列表末尾的下一行。
            status: current.entries.length > 0 ? 'done' : 'error',
            loadingMore: false,
            retryOffset: action.offset,
            error: action.error,
          },
        },
      }
    }
    case 'select': {
      const expanded = { ...state.expanded }
      const cache = { ...state.cache }
      if (expanded[action.path]) delete expanded[action.path]
      else {
        expanded[action.path] = true
        const key = directoryKey(state.hostId, action.path)
        if (!cache[key]) cache[key] = emptyDirectoryEntry()
      }
      return { ...state, expanded, cache }
    }
    case 'retry': {
      const key = directoryKey(state.hostId, action.path)
      const current = state.cache[key]
      if (!current) return state
      // 回到待加载，由调用方的加载副作用重新发起请求。
      return { ...state, cache: { ...state.cache, [key]: { ...current, status: 'idle', error: null } } }
    }
    default:
      return state
  }
}

export function directoryEntryAt(state: DirectoryBrowserState, path: string | null): DirectoryCacheEntry | undefined {
  return state.cache[directoryKey(state.hostId, path)]
}

export function isDirectoryExpanded(state: DirectoryBrowserState, path: string): boolean {
  return state.expanded[path] === true
}

/** 目录是否需要（重新）加载：根在看板展开且未请求过，或某个文件夹已展开但还没请求过 / 刚点过重试。 */
export function directoryNeedsLoad(state: DirectoryBrowserState, path: string | null): boolean {
  if (state.location) {
    if (!state.open || path !== state.location) return false
  } else {
    if (path === null && !state.open) return false
    if (path !== null && !state.expanded[path]) return false
  }
  const entry = directoryEntryAt(state, path)
  return !entry || entry.status === 'idle'
}

/* ------------------------------- 请求调度器 ------------------------------- */

export type DirectoryFetcher = (path: string | null, offset: number) => Promise<DirectoryPage>
export type DirectoryClock = {
  setTimeout: (handler: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}
export type DirectorySchedulerRequest = { path: string | null; offset: number; epoch: number }
export type DirectorySchedulerOptions = {
  fetchPage: DirectoryFetcher
  clock?: DirectoryClock
  onStart?: (request: DirectorySchedulerRequest) => void
  onSuccess?: (request: DirectorySchedulerRequest, page: DirectoryPage) => void
  onError?: (request: DirectorySchedulerRequest, error: DirectoryError) => void
}

const defaultClock: DirectoryClock = {
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
}

function sameRequest(a: DirectorySchedulerRequest, b: DirectorySchedulerRequest): boolean {
  return a.path === b.path && a.offset === b.offset
}

function rateLimited(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429
}

/**
 * 同一台电脑的目录请求串行执行：后端会拒绝并发。
 * 429 按 500ms / 1000ms / 2000ms 退避，最多重试三次；reset 后排队与在途请求都不再回调。
 */
export class DirectoryScheduler {
  private readonly options: DirectorySchedulerOptions
  private readonly clock: DirectoryClock
  private readonly retryDelays: readonly number[]
  private queue: DirectorySchedulerRequest[] = []
  private current: DirectorySchedulerRequest | null = null
  private running = false
  private generation = 0
  private waitTimer: unknown = null
  private wake: (() => void) | null = null

  constructor(options: DirectorySchedulerOptions) {
    this.options = options
    this.clock = options.clock ?? defaultClock
    this.retryDelays = DIRECTORY_RETRY_DELAYS
  }

  /** 排队；同一目录同一 offset 已经在排队或进行中时不重复发起。 */
  enqueue(request: DirectorySchedulerRequest): void {
    if (this.current && sameRequest(this.current, request)) return
    if (this.queue.some(item => sameRequest(item, request))) return
    this.queue.push(request)
    void this.run()
  }

  /** 丢弃排队与在途请求（切换电脑、卸载）。 */
  reset(): void {
    this.generation += 1
    this.queue = []
    this.current = null
    this.running = false
    const wake = this.wake
    this.wake = null
    if (this.waitTimer !== null) {
      this.clock.clearTimeout(this.waitTimer)
      this.waitTimer = null
    }
    wake?.()
  }

  private wait(ms: number): Promise<void> {
    return new Promise(resolve => {
      this.wake = resolve
      this.waitTimer = this.clock.setTimeout(() => {
        this.waitTimer = null
        this.wake = null
        resolve()
      }, ms)
    })
  }

  private async run(): Promise<void> {
    if (this.running) return
    this.running = true
    const generation = this.generation
    while (generation === this.generation && this.queue.length > 0) {
      const request = this.queue.shift()!
      this.current = request
      let attempt = 0
      for (;;) {
        this.options.onStart?.(request)
        try {
          const page = await this.options.fetchPage(request.path, request.offset)
          if (generation !== this.generation) return
          this.options.onSuccess?.(request, page)
          break
        } catch (error) {
          if (generation !== this.generation) return
          if (rateLimited(error) && attempt < this.retryDelays.length) {
            const delay = this.retryDelays[attempt] ?? 0
            attempt += 1
            await this.wait(delay)
            if (generation !== this.generation) return
            continue
          }
          this.options.onError?.(request, directoryErrorFrom(error))
          break
        }
      }
    }
    // 重置时 reset 已经把状态清好，这里只负责正常结束。
    if (generation === this.generation) {
      this.running = false
      this.current = null
    }
  }
}

/* ------------------------------- React hook ------------------------------- */

export type DirectoryBrowserController = {
  state: DirectoryBrowserState
  entry: (path: string | null) => DirectoryCacheEntry | undefined
  expanded: (path: string) => boolean
  toggle: () => void
  locate: (path: string | null) => void
  select: (path: string) => void
  retry: (path: string | null) => void
  loadMore: (path: string | null) => void
}

export function useDirectoryBrowser(options: {
  hostId: string
  /** 电脑在线才会真正发请求；离线时只保留界面状态。 */
  enabled: boolean
  /** 静态渲染测试注入的初始状态。 */
  initialState?: DirectoryBrowserState
  /** 注入请求函数（测试用）；默认调用平台接口。 */
  fetchPage?: DirectoryFetcher
}): DirectoryBrowserController {
  const { hostId, enabled } = options
  const [state, dispatch] = useReducer(
    directoryBrowserReducer,
    undefined,
    () => options.initialState ?? createDirectoryBrowserState(hostId),
  )
  const stateRef = useRef(state)
  stateRef.current = state
  const fetchRef = useRef(options.fetchPage)
  fetchRef.current = options.fetchPage
  const scheduler = useMemo(() => new DirectoryScheduler({
    fetchPage: (path, offset) => fetchRef.current ? fetchRef.current(path, offset) : listHostDirectories(hostId, path, offset),
    onSuccess: (request, page) => dispatch({ type: 'success', epoch: request.epoch, path: request.path, offset: request.offset, page }),
    onError: (request, error) => dispatch({ type: 'failure', epoch: request.epoch, path: request.path, offset: request.offset, error }),
  }), [hostId])

  // 换电脑：清缓存、代号递增；卸载：丢弃在途请求。
  useEffect(() => {
    if (stateRef.current.hostId === hostId) return
    dispatch({ type: 'reset', hostId })
  }, [hostId])
  useEffect(() => () => { scheduler.reset() }, [scheduler])

  // 展开浏览区或某个文件夹后，把需要加载的目录排进队列。
  useEffect(() => {
    if (!enabled || state.hostId !== hostId) return
    const visit = (path: string | null) => {
      if (!directoryNeedsLoad(state, path)) return
      const offset = directoryEntryAt(state, path)?.retryOffset ?? 0
      dispatch({ type: 'request', epoch: state.epoch, path, offset })
      scheduler.enqueue({ path, offset, epoch: state.epoch })
    }
    if (state.location) visit(state.location)
    else {
      if (state.open) visit(null)
      for (const path of Object.keys(state.expanded)) visit(path)
    }
  }, [state, hostId, enabled, scheduler])

  const toggle = useCallback(() => {
    dispatch({ type: 'setOpen', open: !stateRef.current.open })
  }, [])

  const locate = useCallback((path: string | null) => {
    dispatch({ type: 'locate', path })
  }, [])

  const select = useCallback((path: string) => {
    dispatch({ type: 'select', path })
  }, [])

  const retry = useCallback((path: string | null) => {
    dispatch({ type: 'retry', path })
  }, [])

  const loadMore = useCallback((path: string | null) => {
    if (!enabled || stateRef.current.hostId !== hostId) return
    const current = directoryEntryAt(stateRef.current, path)
    if (!current || current.status !== 'done' || current.loadingMore || current.nextOffset === null) return
    const offset = current.nextOffset
    dispatch({ type: 'request', epoch: stateRef.current.epoch, path, offset })
    scheduler.enqueue({ path, offset, epoch: stateRef.current.epoch })
  }, [enabled, hostId, scheduler])

  const entry = useCallback((path: string | null) => directoryEntryAt(stateRef.current, path), [])

  return {
    state,
    entry,
    expanded: path => state.expanded[path] === true,
    toggle,
    locate,
    select,
    retry,
    loadMore,
  }
}
