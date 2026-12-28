import { useEffect, useRef, useState, type Ref } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, Folder, FolderOpen } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import {
  LOAD_MORE_REACH, createDirectoryBrowserState, directoryAutoLoadAllowed, directoryLocation, handleDirectoryEnter, loadMoreReached, sameDirectory, useDirectoryBrowser,
  type DirectoryBrowserController, type DirectoryBrowserState, type DirectoryError, type DirectoryErrorTone, type DirectoryFetcher,
} from './acpDirectoryBrowser'

/** 每级缩进的像素数：层级用内联 marginLeft 表达，避免动态拼接 Tailwind 类名。 */
const INDENT = 16
/**
 * 浏览区的高度：最外层容器给定 256px，Frame / FramePanel / 滚动区逐层收缩（每层都允许被压缩），
 * 滚动只发生在最内层，内容再多也不会把弹窗整棵撑长。
 */
const BROWSER_HEIGHT = 'h-64'
const FAILURE_TITLE: Record<DirectoryErrorTone, string> = {
  destructive: '读取目录失败',
  info: '这台电脑未连接',
  warning: 'Daemon 版本过旧',
}
const OFFLINE_HINT = '这台电脑当前未连接，连上后可以浏览；也可以直接输入完整路径。'
const BUSY_HINT = '这台电脑正在检测或安装环境，完成后再浏览；也可以直接输入完整路径。'
/**
 * 续页入口的交叉观察范围：滚动区向下扩 LOAD_MORE_REACH（列表露出按钮之前就续页）、向上扩一屏。
 * 根必须是滚动区自己：默认的根是整个视口，而滚动区会先把上沿之外的「加载更多」裁掉，余量对上方不生效。
 * 交叉观察只管“进入”：一步越过入口的情况由滚动监听按“到没到”补上（见 loadMoreReached）。
 */
const LOAD_MORE_ROOT_MARGIN = `100% 0px ${LOAD_MORE_REACH}px 0px`
/** 自动续页到达上限后，按钮上的说明：之后的每一页都要手动点。 */
const MANUAL_LOAD_HINT = '这个文件夹的条目较多，后面的条目需要手动加载'

export interface AcpCwdInputProps {
  id: string
  value: string
  onChange: (value: string) => void
  /** 所选电脑；空串表示还没选，此时输入与浏览都不可用（与新增弹窗原有的行为一致）。 */
  hostId: string
  /** 电脑是否在线：离线时禁用浏览，输入框仍可手输。 */
  posix?: boolean
  online: boolean
  /** 这台电脑正在做环境检测 / 安装等其它占用 Daemon 的操作：浏览按钮禁用，仍可手输。 */
  busy?: boolean
  disabled?: boolean
  /** 透传给输入框，沿用调用方原有的 font-mono。 */
  className?: string
  placeholder?: string
  spellCheck?: boolean
  'aria-invalid'?: boolean
  'aria-describedby'?: string
  /** 静态渲染测试用的初始状态；生产行为下不传。 */
  initialState?: DirectoryBrowserState
  /** 静态渲染测试用：浏览区初始展开。 */
  defaultOpen?: boolean
  /** 注入请求函数，默认走平台接口。 */
  fetchPage?: DirectoryFetcher
}

/** 加载中：在真实行位置铺骨架，并通过 role="status" 播报。 */
function DirectoryLoading({ depth, rows = 3 }: { depth: number; rows?: number }) {
  return <div role="status" aria-live="polite" className="flex min-w-0 flex-col gap-1" style={{ marginLeft: depth * INDENT }}>
    <span className="sr-only">正在读取目录…</span>
    {Array.from({ length: rows }, (_, index) => <Skeleton key={index} className="h-7 w-full" />)}
  </div>
}

/** 失败：就地在目录位置显示后端文案与重试按钮；离线 / 需升级用 info / warning 语气。 */
function DirectoryFailure({ path, error, depth, canRetry, onRetry }: {
  path: string | null
  error: DirectoryError
  depth: number
  /** 离线或整体禁用时不再发请求，重试按钮随之禁用，避免一直转圈。 */
  canRetry: boolean
  onRetry: (path: string | null) => void
}) {
  return <div className="flex min-w-0 flex-col" style={{ marginLeft: depth * INDENT }}>
    <Alert variant={error.tone}>
      <AlertTitle>{FAILURE_TITLE[error.tone]}</AlertTitle>
      <AlertDescription className="wrap-anywhere">{error.message}</AlertDescription>
      <AlertAction>
        <Button type="button" variant="outline" size="sm" disabled={!canRetry} onClick={() => onRetry(path)}>重试</Button>
      </AlertAction>
    </Alert>
  </div>
}

/**
 * 列表末尾的续页入口：滚到或一步越过都自动续页，也可以直接点；只触发一次。
 * 交叉观察负责布局变化把入口带进可视区的情形（收起上方的分支等），滚动监听负责“到没到”。
 * auto 为 false（这个目录已自动续到上限）时不再自动触发，按钮照常可以点。
 */
function LoadMoreRow({ path, depth, auto, loadMore }: {
  path: string | null
  depth: number
  auto: boolean
  loadMore: (path: string | null) => void
}) {
  const sentinel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = sentinel.current
    if (!node || !auto) return
    // 找不到滚动区时退回到视口：交叉观察传 null（默认根），滚动监听挂在 window 上（捕获阶段能收到任意滚动区的事件）。
    const root = node.closest<HTMLElement>('[data-browser-scroll]')
    const area: Element = root ?? document.documentElement
    const scrollSource: Element | Window = root ?? window
    let fired = false
    const reached = () => loadMoreReached(node.getBoundingClientRect(), area.getBoundingClientRect())
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) fire()
    }, { root, rootMargin: LOAD_MORE_ROOT_MARGIN })
    const fire = () => {
      if (fired) return
      fired = true
      observer?.disconnect()
      scrollSource.removeEventListener('scroll', onScroll, true)
      loadMore(path)
    }
    const onScroll = () => { if (reached()) fire() }
    observer?.observe(node)
    scrollSource.addEventListener('scroll', onScroll, { passive: true, capture: true })
    // 挂载时先判定一次：上一页追加后新入口直接落在浏览区下沿之上时，既没有滚动事件，交叉观察也不会回调。
    onScroll()
    return () => {
      observer?.disconnect()
      scrollSource.removeEventListener('scroll', onScroll, true)
    }
  }, [auto, loadMore, path])
  return <div ref={sentinel} className="flex min-w-0" style={{ marginLeft: depth * INDENT }}>
    <Button type="button" variant="outline" size="sm" title={auto ? undefined : MANUAL_LOAD_HINT} onClick={() => loadMore(path)}>加载更多</Button>
  </div>
}

/** 一个目录的下一级：已加载的文件夹行、空态、行内错误与续页入口。 */
function DirectoryContent({ path, depth, emptyText, browser, value, canRetry, onChange }: {
  path: string | null
  depth: number
  emptyText: string
  browser: DirectoryBrowserController
  value: string
  canRetry: boolean
  onChange: (value: string) => void
}) {
  const entry = browser.entry(path)
  // 刚展开、尚未发起请求（idle）与首屏加载同样先铺骨架，避免先闪一行“没有子文件夹”。
  if (!entry || (entry.entries.length === 0 && (entry.status === 'idle' || entry.status === 'loading'))) {
    return <DirectoryLoading depth={depth} />
  }
  const empty = entry.entries.length === 0 && !entry.error
  return <>
    {path === null && browser.state.home
      && <DirectoryBranch path={browser.state.home} name="用户目录" detail={browser.state.home} depth={depth}
        browser={browser} value={value} canRetry={canRetry} onChange={onChange} />}
    {entry.entries.map(item => <DirectoryBranch key={item.path} path={item.path} name={item.name} depth={depth}
      browser={browser} value={value} canRetry={canRetry} onChange={onChange} />)}
    {empty && <p className="text-xs text-muted-foreground" style={{ marginLeft: depth * INDENT }}>{emptyText}</p>}
    {entry.error && <DirectoryFailure path={path} error={entry.error} depth={depth} canRetry={canRetry} onRetry={browser.retry} />}
    {!entry.error && entry.nextOffset !== null && (entry.loadingMore
      ? <DirectoryLoading depth={depth} rows={1} />
      : <LoadMoreRow path={path} depth={depth} auto={directoryAutoLoadAllowed(entry.entries.length)} loadMore={browser.loadMore} />)}
  </>
}

/** 一行文件夹：点选回填输入框并展开下一级，再次点选收起；已展开的分支可以同时存在多个。 */
function DirectoryBranch({ path, name, detail, depth, browser, value, canRetry, onChange }: {
  path: string
  name: string
  detail?: string
  depth: number
  browser: DirectoryBrowserController
  value: string
  canRetry: boolean
  onChange: (value: string) => void
}) {
  const located = Boolean(browser.state.location)
  const expanded = !located && browser.expanded(path)
  const current = sameDirectory(value, path)
  return <div className="flex min-w-0 flex-col gap-1">
    <Button type="button" variant="ghost" size="sm" aria-expanded={located ? undefined : expanded}
      aria-current={current ? 'true' : undefined}
      className={cn('min-w-0 justify-start gap-1.5', current && 'bg-muted')}
      style={{ marginLeft: depth * INDENT }}
      onClick={() => { onChange(path); if (located) browser.locate(path); else browser.select(path) }}>
      {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      {expanded ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}
      <span title={name} className={cn('min-w-0 truncate', current && 'font-semibold')}>{name}</span>
      {detail && <span title={detail} className="min-w-0 truncate text-xs text-muted-foreground">{detail}</span>}
    </Button>
    {expanded && <DirectoryContent path={path} depth={depth + 1} emptyText="没有子文件夹" browser={browser} value={value}
      canRetry={canRetry} onChange={onChange} />}
  </div>
}

/** 浏览区：确定高度、内部滚动；外层弹窗也可能是滚动区，所以用 overscroll-contain 隔开。 */
function CwdBrowser({ id, value, canRetry, onChange, browser, panelRef }: {
  id: string
  value: string
  canRetry: boolean
  onChange: (value: string) => void
  browser: DirectoryBrowserController
  panelRef: Ref<HTMLDivElement>
}) {
  const path = browser.state.location ?? null
  return <div ref={panelRef} id={id} className={cn('flex min-w-0 flex-col text-foreground', BROWSER_HEIGHT)}>
    {/* Frame 是风格拥有的部件，守卫不允许在它上面写 min-h-*；用内联 minHeight 表达“允许被压缩到父级高度”，
        否则 min-height:auto 会按内容高度撑开，滚动区就失效了。FramePanel 自带 overflow-hidden，自动最小高度为 0，无需再加。 */}
    <Frame spacing="sm" className="min-w-0 flex-1" style={{ minHeight: 0 }}>
      <FramePanel className="flex min-w-0 flex-col gap-2">
        {path ? <div className="flex min-w-0 items-center justify-between gap-2">
          <p className="min-w-0 break-all font-mono text-xs text-muted-foreground">{path}</p>
          <Button type="button" variant="ghost" size="xs" onClick={() => browser.locate(null)}>此电脑</Button>
        </div> : <p className="text-xs text-muted-foreground">此电脑</p>}
        {/* data-browser-scroll 标记滚动区：续页入口以它为交叉观察的根与“到没到”的比对基准。 */}
        <div key={path} data-browser-scroll="" className="no-scrollbar! flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain">
          <DirectoryContent path={path} depth={0} emptyText={path ? '没有子文件夹' : '没有可浏览的目录'} browser={browser} value={value}
            canRetry={canRetry} onChange={onChange} />
        </div>
      </FramePanel>
    </Frame>
  </div>
}

/**
 * 远程工作目录输入框：保留手输，并提供一个懒加载的目录浏览器。
 * 网络共享路径只能手输；电脑离线或正被环境检测 / 安装占用时只有浏览按钮禁用、仍可手输，未选电脑时整项禁用。
 */
export function AcpCwdInput({
  id, value, onChange, hostId, online, posix = false, busy = false, disabled = false, className, placeholder, spellCheck,
  'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy,
  initialState, defaultOpen = false, fetchPage,
}: AcpCwdInputProps) {
  const [locationNotice, setLocationNotice] = useState<{ hostId: string; value: string; message: string }>()
  const panel = useRef<HTMLDivElement>(null)
  const browser = useDirectoryBrowser({
    hostId,
    // busy 表示 Daemon 正被环境检测 / 安装占用，此时不发目录请求，避免必然出现的 429。
    enabled: online && !disabled && !busy,
    initialState: initialState ?? (defaultOpen ? createDirectoryBrowserState(hostId, { open: true }) : undefined),
    fetchPage,
  })
  const locked = disabled || !hostId
  const open = browser.state.hostId === hostId && browser.state.open
  const panelId = `${id}-browser`
  const hintId = `${id}-hint`
  const locationMessage = locationNotice?.hostId === hostId && locationNotice.value === value ? locationNotice.message : ''
  const hint = !hostId ? '' : !online ? OFFLINE_HINT : busy ? BUSY_HINT : locationMessage
  // 说明行属于输入框的补充描述：并入调用方传入的值，不覆盖它。
  const describedBy = [ariaDescribedBy, hint ? hintId : ''].filter(Boolean).join(' ') || undefined
  const canRetry = online && !disabled && !busy
  const reveal = () => requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  const locate = () => {
    if (locked || !canRetry) return
    const result = directoryLocation(value, posix)
    if ('message' in result) setLocationNotice({ hostId, value, message: result.message })
    else {
      setLocationNotice(undefined)
      browser.locate(result.path)
      reveal()
    }
  }
  const change = (path: string) => { setLocationNotice(undefined); onChange(path) }
  return <div className="flex min-w-0 flex-col gap-2">
    <InputGroup>
      <InputGroupInput id={id} value={value} disabled={locked} className={className} spellCheck={spellCheck}
        placeholder={posix ? '/path/to/project' : placeholder} aria-invalid={ariaInvalid} aria-describedby={describedBy}
        onKeyDown={event => handleDirectoryEnter(event, locate)} autoComplete="off" onChange={event => change(event.target.value)} />
      <InputGroupAddon align="inline-end">
        {!!value.trim() && canRetry && !locked && <InputGroupButton type="button" onClick={locate}>定位</InputGroupButton>}
        <InputGroupButton type="button" disabled={locked || !online || busy} aria-expanded={open} aria-controls={panelId}
          onClick={() => { browser.toggle(); if (!open) reveal() }}>
          浏览{open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
    {hint && <p id={hintId} role={locationMessage ? 'status' : undefined} className="text-xs text-muted-foreground">{hint}</p>}
    {/* 电脑在刷新后消失时 hostId 为空：不渲染浏览区，避免留下一直转圈的骨架。 */}
    {open && hostId && <CwdBrowser id={panelId} value={value} canRetry={canRetry} onChange={change} browser={browser} panelRef={panel} />}
  </div>
}
