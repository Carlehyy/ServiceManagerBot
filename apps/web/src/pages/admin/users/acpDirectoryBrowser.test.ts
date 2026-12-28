import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  DIRECTORY_AUTO_LOAD_LIMIT,
  DIRECTORY_RETRY_DELAYS,
  DirectoryScheduler,
  LOAD_MORE_REACH,
  createDirectoryBrowserState,
  directoryAutoLoadAllowed,
  directoryBrowserReducer as reduce,
  directoryEntryAt,
  directoryErrorFrom,
  directoryKey,
  directoryNeedsLoad,
  directoryLocation,
  handleDirectoryEnter,
  failedDirectoryEntry,
  isDirectoryExpanded,
  loadMoreReached,
  loadedDirectoryEntry,
  loadingDirectoryEntry,
  normalizeDirectoryPath,
  sameDirectory,
  type DirectoryBrowserAction,
  type DirectoryBrowserState,
  type DirectoryEntry,
  type DirectoryPage,
  type DirectorySchedulerRequest,
} from './acpDirectoryBrowser'

describe('手输定位目录', () => {
  it('回车阻止表单默认提交，输入法确认与其他按键不定位', () => {
    const preventDefault = vi.fn()
    const locate = vi.fn()
    handleDirectoryEnter({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault }, locate)
    handleDirectoryEnter({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault }, locate)
    handleDirectoryEnter({ key: 'Tab', nativeEvent: { isComposing: false }, preventDefault }, locate)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(locate).toHaveBeenCalledTimes(1)
    expect(preventDefault.mock.invocationCallOrder[0]).toBeLessThan(locate.mock.invocationCallOrder[0]!)
  })

  it('识别 Windows、POSIX、相对路径和只能手填的 UNC', () => {
    expect(directoryLocation(' c:/work/项目/ ', false)).toEqual({ path: 'C:\\work\\项目' })
    expect(directoryLocation(' /work/项目/ ', true)).toEqual({ path: '/work/项目' })
    expect(directoryLocation('/', true)).toEqual({ path: '/' })
    expect(directoryLocation('..', true)).toHaveProperty('message')
    expect(directoryLocation('\\\\server\\share', false)).toEqual({ message: '共享路径只能手动输入，可继续保存。' })
  })

  it('只读取最新定位的目录，返回目录树后仍能展开之前的分支', () => {
    const state = run(createDirectoryBrowserState('dev'), { type: 'select', path: 'C:\\' },
      { type: 'locate', path: 'C:\\work' }, { type: 'locate', path: 'C:\\Users' })
    expect(state.open).toBe(true)
    expect(directoryNeedsLoad(state, 'C:\\Users')).toBe(true)
    expect(directoryNeedsLoad(state, 'C:\\work')).toBe(false)
    expect(directoryNeedsLoad(state, null)).toBe(false)
    const tree = run(state, { type: 'locate', path: null })
    expect(directoryNeedsLoad(tree, 'C:\\')).toBe(true)
    expect(directoryNeedsLoad(tree, null)).toBe(true)
    expect(run(state, { type: 'reset', hostId: 'other' }).location).toBeUndefined()
  })
})

const C_ROOT: DirectoryEntry = { name: 'C:', path: 'C:\\' }
const D_ROOT: DirectoryEntry = { name: 'D:', path: 'D:\\' }
const HOME = 'C:\\Users\\demo'

function page(entries: DirectoryEntry[], patch: Partial<DirectoryPage> = {}): DirectoryPage {
  return { path: null, home: null, entries, total: entries.length, nextOffset: null, ...patch }
}

function run(state: DirectoryBrowserState, ...actions: DirectoryBrowserAction[]): DirectoryBrowserState {
  return actions.reduce(reduce, state)
}

/** 注入的时钟：只在测试手动推进时触发，便于断言退避间隔。 */
function manualClock() {
  let nextId = 1
  let now = 0
  const timers = new Map<number, { at: number; run: () => void; delay: number }>()
  return {
    delays: [] as number[],
    clock: {
      setTimeout(handler: () => void, ms: number) {
        const id = nextId++
        timers.set(id, { at: now + ms, run: handler, delay: ms })
        return id
      },
      clearTimeout(handle: unknown) {
        timers.delete(handle as number)
      },
    },
    advance(ms: number) {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.run()
      }
    },
    pending() {
      return timers.size
    },
    /** 已排期的延时（毫秒），按排期顺序。 */
    scheduled() {
      return [...timers.values()].map(timer => timer.delay)
    },
  }
}

/** 让异步队列里的微任务跑完。 */
function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

describe('Windows 路径工具', () => {
  it('规范化盘符与分隔符，去掉尾随反斜杠（盘符根除外）', () => {
    expect(normalizeDirectoryPath('C:\\work\\a')).toBe('C:\\work\\a')
    expect(normalizeDirectoryPath('c:/work/a/')).toBe('C:\\work\\a')
    expect(normalizeDirectoryPath('C:\\')).toBe('C:\\')
    expect(normalizeDirectoryPath('C:\\work\\\\a')).toBe('C:\\work\\a')
    expect(normalizeDirectoryPath('\\\\server\\share\\')).toBe('\\\\server\\share')
    expect(normalizeDirectoryPath('relative')).toBeNull()
    expect(normalizeDirectoryPath('C:')).toBeNull()
    expect(normalizeDirectoryPath('\\\\server')).toBeNull()
    expect(normalizeDirectoryPath('')).toBeNull()
  })

  it('缓存键按电脑区分根与目录；路径比较忽略大小写与尾随分隔符', () => {
    expect(directoryKey('dev', null)).toBe('dev|')
    expect(directoryKey('dev', 'C:\\work')).toBe('dev|C:\\work')
    expect(directoryKey('lab', 'C:\\work')).not.toBe(directoryKey('dev', 'C:\\work'))
    expect(sameDirectory('C:\\work', 'c:/work/')).toBe(true)
    expect(sameDirectory(null, null)).toBe(true)
    expect(sameDirectory('C:\\work', 'C:\\work\\a')).toBe(false)
    expect(sameDirectory('C:\\work', null)).toBe(false)
  })
})

describe('目录浏览状态机', () => {
  it('初始收起、缓存为空，代号从 0 开始', () => {
    const state = createDirectoryBrowserState('dev')
    expect(state).toMatchObject({ epoch: 0, hostId: 'dev', open: false, home: null })
    expect(state.cache).toEqual({})
    expect(state.expanded).toEqual({})
  })

  it('展开浏览区后根进入待加载，请求开始后标记加载中', () => {
    const opened = run(createDirectoryBrowserState('dev'), { type: 'setOpen', open: true })
    expect(opened.open).toBe(true)
    expect(directoryNeedsLoad(opened, null)).toBe(true)
    const loading = reduce(opened, { type: 'request', epoch: opened.epoch, path: null, offset: 0 })
    expect(directoryEntryAt(loading, null)).toMatchObject({ status: 'loading', entries: [], loadingMore: false })
    expect(directoryNeedsLoad(loading, null)).toBe(false)
  })

  it('根请求成功写入盘符列表与用户目录，收起后缓存保留', () => {
    const state = createDirectoryBrowserState('dev', { open: true })
    const done = run(state,
      { type: 'request', epoch: state.epoch, path: null, offset: 0 },
      { type: 'success', epoch: state.epoch, path: null, offset: 0, page: page([C_ROOT, D_ROOT], { home: HOME }) })
    expect(done.home).toBe(HOME)
    expect(directoryEntryAt(done, null)).toMatchObject({ status: 'done', entries: [C_ROOT, D_ROOT], total: 2, nextOffset: null })
    const closed = reduce(done, { type: 'setOpen', open: false })
    expect(closed.open).toBe(false)
    expect(directoryEntryAt(closed, null)?.entries).toEqual([C_ROOT, D_ROOT])
  })

  it('续页追加到已有条目之后并按路径去重', () => {
    const state = createDirectoryBrowserState('dev')
    const first = page([{ name: 'a', path: 'C:\\work\\a' }, { name: 'b', path: 'C:\\work\\b' }], { total: 4, nextOffset: 2 })
    const second = page([{ name: 'b', path: 'C:\\work\\b' }, { name: 'c', path: 'C:\\work\\c' }], { total: 4, nextOffset: null })
    const done = run(state,
      { type: 'request', epoch: state.epoch, path: 'C:\\work', offset: 0 },
      { type: 'success', epoch: state.epoch, path: 'C:\\work', offset: 0, page: first },
      { type: 'request', epoch: state.epoch, path: 'C:\\work', offset: 2 },
      { type: 'success', epoch: state.epoch, path: 'C:\\work', offset: 2, page: second })
    expect(directoryEntryAt(done, 'C:\\work')).toMatchObject({
      status: 'done', total: 4, nextOffset: null, loadingMore: false,
      entries: [{ name: 'a', path: 'C:\\work\\a' }, { name: 'b', path: 'C:\\work\\b' }, { name: 'c', path: 'C:\\work\\c' }],
    })
  })

  it('续页请求只标记“加载更多”，不清空已加载的条目', () => {
    const state = createDirectoryBrowserState('dev')
    const loaded = run(state,
      { type: 'request', epoch: state.epoch, path: 'C:\\work', offset: 0 },
      { type: 'success', epoch: state.epoch, path: 'C:\\work', offset: 0, page: page([C_ROOT], { total: 2, nextOffset: 200 }) })
    const more = reduce(loaded, { type: 'request', epoch: loaded.epoch, path: 'C:\\work', offset: 200 })
    expect(directoryEntryAt(more, 'C:\\work')).toMatchObject({ loadingMore: true, entries: [C_ROOT] })
  })

  it('首屏失败记录错误与重试位置，重试后回到待加载', () => {
    const state = createDirectoryBrowserState('dev')
    const failed = run(state,
      { type: 'request', epoch: state.epoch, path: 'C:\\work', offset: 0 },
      { type: 'failure', epoch: state.epoch, path: 'C:\\work', offset: 0, error: { tone: 'destructive', message: '这个目录不存在', code: 'directory_not_found', status: 404 } })
    expect(directoryEntryAt(failed, 'C:\\work')).toMatchObject({
      status: 'error', retryOffset: 0, error: { message: '这个目录不存在', tone: 'destructive' },
    })
    const retried = reduce(failed, { type: 'retry', path: 'C:\\work' })
    expect(directoryEntryAt(retried, 'C:\\work')).toMatchObject({ status: 'idle', error: null, retryOffset: 0 })
  })

  it('续页失败保留已加载条目，重试从下一页继续', () => {
    const state = createDirectoryBrowserState('dev')
    const loaded = run(state,
      { type: 'request', epoch: state.epoch, path: 'C:\\work', offset: 0 },
      { type: 'success', epoch: state.epoch, path: 'C:\\work', offset: 0, page: page([C_ROOT], { total: 2, nextOffset: 200 }) },
      { type: 'request', epoch: state.epoch, path: 'C:\\work', offset: 200 },
      { type: 'failure', epoch: state.epoch, path: 'C:\\work', offset: 200, error: { tone: 'destructive', message: '读取失败', code: 'daemon_error', status: 502 } })
    expect(directoryEntryAt(loaded, 'C:\\work')).toMatchObject({ status: 'done', loadingMore: false, entries: [C_ROOT], nextOffset: 200 })
    expect(directoryEntryAt(loaded, 'C:\\work')?.error?.message).toBe('读取失败')
    const retried = reduce(loaded, { type: 'retry', path: 'C:\\work' })
    expect(directoryEntryAt(retried, 'C:\\work')).toMatchObject({ status: 'idle', retryOffset: 200, error: null })
  })

  it('点选文件夹展开并标记待加载，再次点选收起；同级多分支可同时展开', () => {
    const state = createDirectoryBrowserState('dev')
    const first = reduce(state, { type: 'select', path: 'C:\\work' })
    expect(isDirectoryExpanded(first, 'C:\\work')).toBe(true)
    expect(directoryNeedsLoad(first, 'C:\\work')).toBe(true)
    expect(directoryEntryAt(first, 'C:\\work')?.status).toBe('idle')
    const second = reduce(first, { type: 'select', path: 'C:\\Users' })
    expect(isDirectoryExpanded(second, 'C:\\work')).toBe(true)
    expect(isDirectoryExpanded(second, 'C:\\Users')).toBe(true)
    const collapsed = reduce(second, { type: 'select', path: 'C:\\work' })
    expect(isDirectoryExpanded(collapsed, 'C:\\work')).toBe(false)
    // 收起不丢缓存：再次展开仍沿用已加载的列表。
    const loaded = run(collapsed,
      { type: 'request', epoch: collapsed.epoch, path: 'C:\\Users', offset: 0 },
      { type: 'success', epoch: collapsed.epoch, path: 'C:\\Users', offset: 0, page: page([C_ROOT]) })
    const reopened = reduce(loaded, { type: 'select', path: 'C:\\Users' })
    expect(directoryEntryAt(reopened, 'C:\\Users')?.entries).toEqual([C_ROOT])
    expect(directoryNeedsLoad(reopened, 'C:\\Users')).toBe(false)
  })

  it('重置清空缓存与展开状态、代号递增，浏览区展开保持不变', () => {
    const state = createDirectoryBrowserState('dev', { open: true })
    const loaded = run(state,
      { type: 'request', epoch: state.epoch, path: null, offset: 0 },
      { type: 'success', epoch: state.epoch, path: null, offset: 0, page: page([C_ROOT], { home: HOME }) },
      { type: 'select', path: 'C:\\' })
    const reset = reduce(loaded, { type: 'reset', hostId: 'lab' })
    expect(reset).toMatchObject({ epoch: loaded.epoch + 1, hostId: 'lab', open: true, home: null })
    expect(reset.cache).toEqual({})
    expect(reset.expanded).toEqual({})
  })

  it('重置后过时的请求 / 成功 / 失败响应被丢弃', () => {
    const state = createDirectoryBrowserState('dev', { open: true })
    const started = reduce(state, { type: 'request', epoch: state.epoch, path: null, offset: 0 })
    const reset = reduce(started, { type: 'reset', hostId: 'lab' })
    expect(reduce(reset, { type: 'request', epoch: started.epoch, path: null, offset: 0 }).cache).toEqual({})
    // 重置后同一台电脑重新请求：旧代号的成功结果不能写进新缓存。
    const fresh = reduce(reset, { type: 'request', epoch: reset.epoch, path: null, offset: 0 })
    const stale = run(fresh,
      { type: 'success', epoch: started.epoch, path: null, offset: 0, page: page([C_ROOT], { home: HOME }) },
      { type: 'failure', epoch: started.epoch, path: null, offset: 0, error: { tone: 'destructive', message: '旧错误', code: 'x', status: 500 } })
    expect(directoryEntryAt(stale, null)).toMatchObject({ status: 'loading', entries: [], error: null })
    expect(stale.home).toBeNull()
  })

  it('没有发起过请求的目录收到响应时不写入缓存', () => {
    const state = createDirectoryBrowserState('dev')
    const after = run(state,
      { type: 'success', epoch: state.epoch, path: 'C:\\ghost', offset: 0, page: page([C_ROOT]) },
      { type: 'failure', epoch: state.epoch, path: 'C:\\ghost', offset: 0, error: { tone: 'destructive', message: 'x', code: 'x', status: 500 } })
    expect(after.cache).toEqual({})
  })

  it('预置状态的工厂函数覆盖加载中、已加载与失败三种形态', () => {
    expect(loadingDirectoryEntry()).toMatchObject({ status: 'loading', entries: [], nextOffset: null })
    expect(loadedDirectoryEntry([C_ROOT], { total: 3, nextOffset: 200 }))
      .toMatchObject({ status: 'done', entries: [C_ROOT], total: 3, nextOffset: 200 })
    expect(failedDirectoryEntry({ tone: 'info', message: '未连接', code: 'daemon_host_offline', status: 409 }))
      .toMatchObject({ status: 'error', error: { tone: 'info', message: '未连接' }, retryOffset: 0 })
  })
})

describe('目录错误映射', () => {
  it('电脑未连接与 Daemon 过旧用 info / warning，其余错误用 destructive', () => {
    expect(directoryErrorFrom(new ApiError('这台电脑未连接', 409, 'daemon_host_offline')))
      .toEqual({ tone: 'info', message: '这台电脑未连接', code: 'daemon_host_offline', status: 409 })
    const upgrade = directoryErrorFrom(new ApiError('Daemon 版本过旧', 409, 'daemon_upgrade_required'))
    expect(upgrade.tone).toBe('warning')
    expect(upgrade.message).toBe('Daemon 版本过旧')
    expect(directoryErrorFrom(new ApiError('目录不存在', 404, 'directory_not_found')))
      .toMatchObject({ tone: 'destructive', code: 'directory_not_found', message: '目录不存在' })
    expect(directoryErrorFrom(new ApiError('没有权限', 403, 'directory_denied')))
      .toMatchObject({ tone: 'destructive', code: 'directory_denied' })
    expect(directoryErrorFrom(new ApiError('路径无效', 400, 'directory_invalid')))
      .toMatchObject({ tone: 'destructive', code: 'directory_invalid' })
    expect(directoryErrorFrom(new ApiError('条目太多', 400, 'directory_too_large')))
      .toMatchObject({ tone: 'destructive', code: 'directory_too_large' })
    expect(directoryErrorFrom(new ApiError('网关错误', 502)).tone).toBe('destructive')
    expect(directoryErrorFrom(new ApiError('太频繁', 429)).status).toBe(429)
  })

  it('后端只给机器码或没有文案时换成中文说明', () => {
    expect(directoryErrorFrom(new ApiError('daemon_host_offline', 409, 'daemon_host_offline')).message)
      .toContain('这台电脑当前未连接')
    expect(directoryErrorFrom(new ApiError('daemon_upgrade_required', 409, 'daemon_upgrade_required')).message)
      .toContain('Daemon 版本过旧')
    expect(directoryErrorFrom(new ApiError('directory_not_found', 404, 'directory_not_found')).message)
      .toContain('目录不存在')
    expect(directoryErrorFrom(new ApiError('directory_denied', 403, 'directory_denied')).message)
      .toContain('没有权限')
    expect(directoryErrorFrom(new ApiError('HTTP 502', 502, undefined)).message).toContain('没有响应')
    expect(directoryErrorFrom(new Error('网络中断'))).toEqual({ tone: 'destructive', message: '网络中断', code: 'unknown', status: null })
    expect(directoryErrorFrom('weird')).toMatchObject({ code: 'unknown', message: '读取目录失败，请重试。' })
  })
})

describe('续页判定', () => {
  // 浏览区高 218px：上沿 100、下沿 318；入口的位置用它的上沿表示。
  const area = { top: 100, bottom: 318 }

  it('入口还在浏览区下方（超出余量）时不触发，不预加载', () => {
    expect(loadMoreReached({ top: 318 + LOAD_MORE_REACH + 1 }, area)).toBe(false)
    expect(loadMoreReached({ top: 5000 }, area)).toBe(false)
  })

  it('入口上沿进入下沿下方的 48px 余量内即触发（按钮还没露出来）', () => {
    expect(LOAD_MORE_REACH).toBe(48)
    expect(loadMoreReached({ top: 318 + LOAD_MORE_REACH }, area)).toBe(true)
    expect(loadMoreReached({ top: 319 }, area)).toBe(true)
  })

  it('入口在浏览区内触发', () => {
    expect(loadMoreReached({ top: 318 }, area)).toBe(true)
    expect(loadMoreReached({ top: 200 }, area)).toBe(true)
    expect(loadMoreReached({ top: 100 }, area)).toBe(true)
  })

  it('入口被一步越过（停在浏览区上沿之外，不论多远）同样触发', () => {
    expect(loadMoreReached({ top: 99 }, area)).toBe(true)
    // 真机复现时的位置：入口在滚动内容 14232px 处，拖到底后浏览区上沿在 18010px。
    expect(loadMoreReached({ top: 14232 - 18010 }, { top: 0, bottom: 218 })).toBe(true)
  })

  it('浏览区没有高度（隐藏或尚未布局）时不判定', () => {
    expect(loadMoreReached({ top: 0 }, { top: 0, bottom: 0 })).toBe(false)
  })

  it('一个目录自动续页到 1000 条为止，之后只响应点击', () => {
    expect(DIRECTORY_AUTO_LOAD_LIMIT).toBe(1000)
    expect(directoryAutoLoadAllowed(200)).toBe(true)
    expect(directoryAutoLoadAllowed(999)).toBe(true)
    expect(directoryAutoLoadAllowed(1000)).toBe(false)
    expect(directoryAutoLoadAllowed(14000)).toBe(false)
  })
})

describe('目录请求调度器', () => {
  function request(path: string | null, offset = 0, epoch = 0): DirectorySchedulerRequest {
    return { path, offset, epoch }
  }

  it('同一时刻只有一个在途请求，按加入顺序串行', async () => {
    const pending: Array<ReturnType<typeof deferred<DirectoryPage>>> = []
    const fetchPage = vi.fn(() => {
      const next = deferred<DirectoryPage>()
      pending.push(next)
      return next.promise
    })
    const scheduler = new DirectoryScheduler({ fetchPage })
    scheduler.enqueue(request(null))
    scheduler.enqueue(request('C:\\'))
    scheduler.enqueue(request('C:\\work'))
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(fetchPage).toHaveBeenLastCalledWith(null, 0)
    pending[0]!.resolve(page([C_ROOT]))
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(fetchPage).toHaveBeenLastCalledWith('C:\\', 0)
    pending[1]!.resolve(page([]))
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(3)
    expect(fetchPage).toHaveBeenLastCalledWith('C:\\work', 0)
    pending[2]!.resolve(page([]))
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(3)
  })

  it('429 按 500ms / 1000ms / 2000ms 退避后重试，成功后只通知一次结果', async () => {
    const clock = manualClock()
    const fetchPage = vi.fn()
      .mockRejectedValueOnce(new ApiError('太频繁', 429))
      .mockRejectedValueOnce(new ApiError('太频繁', 429))
      .mockRejectedValueOnce(new ApiError('太频繁', 429))
      .mockResolvedValueOnce(page([C_ROOT]))
    const onStart = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const scheduler = new DirectoryScheduler({ fetchPage, clock: clock.clock, onStart, onSuccess, onError })
    scheduler.enqueue(request(null))
    expect(DIRECTORY_RETRY_DELAYS).toEqual([500, 1000, 2000])
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(clock.scheduled()).toEqual([500])
    clock.advance(500)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(clock.scheduled()).toEqual([1000])
    clock.advance(1000)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(3)
    expect(clock.scheduled()).toEqual([2000])
    clock.advance(2000)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(4)
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onSuccess.mock.calls[0]![1].entries).toEqual([C_ROOT])
    expect(onError).not.toHaveBeenCalled()
    expect(onStart).toHaveBeenCalledTimes(4)
  })

  it('非 429 失败立即通知界面，不排期重试', async () => {
    const clock = manualClock()
    const error = new ApiError('目录不存在', 404, 'directory_not_found')
    const fetchPage = vi.fn().mockRejectedValue(error)
    const onError = vi.fn()
    const onSuccess = vi.fn()
    const scheduler = new DirectoryScheduler({ fetchPage, clock: clock.clock, onError, onSuccess })
    scheduler.enqueue(request('C:\\work'))
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(clock.scheduled()).toEqual([])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![1]).toMatchObject({ tone: 'destructive', message: '目录不存在' })
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('三次退避都失败后只通知一次错误，不再排期', async () => {
    const clock = manualClock()
    const fetchPage = vi.fn().mockRejectedValue(new ApiError('太频繁', 429))
    const onError = vi.fn()
    const scheduler = new DirectoryScheduler({ fetchPage, clock: clock.clock, onError })
    scheduler.enqueue(request(null))
    await flush()
    clock.advance(500)
    await flush()
    clock.advance(1000)
    await flush()
    clock.advance(2000)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(4)
    expect(clock.scheduled()).toEqual([])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![1].status).toBe(429)
  })

  it('重置会丢弃排队中的请求与在途响应，重置后可以继续请求', async () => {
    const pending = deferred<DirectoryPage>()
    const fetchPage = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(page([D_ROOT]))
    const clock = manualClock()
    const onSuccess = vi.fn()
    const onStart = vi.fn()
    const scheduler = new DirectoryScheduler({ fetchPage, clock: clock.clock, onSuccess, onStart })
    scheduler.enqueue(request(null))
    scheduler.enqueue(request('C:\\'))
    scheduler.reset()
    pending.resolve(page([C_ROOT]))
    await flush()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    scheduler.enqueue(request(null, 0, 1))
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onSuccess.mock.calls[0]![0].epoch).toBe(1)
  })

  it('429 退避期间重置会取消定时器且不再回调', async () => {
    const clock = manualClock()
    const fetchPage = vi.fn().mockRejectedValue(new ApiError('太频繁', 429))
    const onError = vi.fn()
    const onSuccess = vi.fn()
    const scheduler = new DirectoryScheduler({ fetchPage, clock: clock.clock, onError, onSuccess })
    scheduler.enqueue(request(null))
    await flush()
    expect(clock.pending()).toBe(1)
    scheduler.reset()
    expect(clock.pending()).toBe(0)
    clock.advance(500)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('排队或进行中的相同请求只执行一次，完成后的新请求照常执行', async () => {
    const pending = deferred<DirectoryPage>()
    const fetchPage = vi.fn().mockReturnValue(pending.promise)
    const scheduler = new DirectoryScheduler({ fetchPage })
    scheduler.enqueue(request('C:\\work', 200))
    scheduler.enqueue(request('C:\\work', 200))
    expect(fetchPage).toHaveBeenCalledTimes(1)
    pending.resolve(page([]))
    await flush()
    scheduler.enqueue(request('C:\\work', 200))
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })
})
