import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, ChevronUp, Download, Ellipsis, GitBranch, Menu, Quote, RotateCcw, Settings2, Sun, TriangleAlert } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { Alert, AlertTitle } from '@/components/reui/alert'
import { ThemeMenuItems } from '@/components/theme-toggle'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useSidebar } from '@/components/ui/sidebar'
import { ModelItems } from './EmployeeTools'

export type MobileMessage = {
  readPrompt: (element: HTMLElement) => void
  target?: { id: string }
  conflict?: boolean
  turnTime?: string
}

/** 只收起提问正文。附件、引用入口和复制使用的原始消息独立于展示高度。 */
export function MobilePrompt({ children, readPrompt, target }: MobileMessage & { children: ReactNode }) {
  const id = useId()
  const ref = useRef<HTMLDivElement>(null)
  const prompt = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(!!target)
  // 定位高亮消失后仍能继续读原文。
  useLayoutEffect(() => { if (target) setOpen(true) }, [target])
  useLayoutEffect(() => {
    const text = ref.current!
    const measure = () => {
      if (!text.clientWidth) return
      const line = parseFloat(getComputedStyle(text).lineHeight)
      // 翻页时父组件会在同一轮布局中恢复阅读位置，不能等下一次渲染才插入按钮。
      prompt.current?.toggleAttribute('data-overflow', text.scrollHeight > 5 * line + 1)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(text)
    return () => observer.disconnect()
  }, [])
  return <div ref={prompt} className="employee-question">
    <div className="employee-prompt" data-folded={!open}>
      <div id={id} ref={ref}>{children}</div>
    </div>
    <div className="employee-fold-action justify-center">
      <Button type="button" variant="outline" size="sm" className="rounded-full" aria-label={open ? '收起原文' : '展开原文'}
        aria-expanded={open} aria-controls={id} onClick={() => {
        readPrompt(ref.current!)
        setOpen(value => !value)
      }}>
        {open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
      </Button>
    </div>
  </div>
}

/** 引用需要把焦点交给输入框，菜单关闭时不能把它抢回触发按钮。 */
export function MobileMessageMenu({ mine, time, quote, branch, regenerate, retryDisabled }: {
  mine: boolean
  time: ReactNode
  quote?: () => void
  branch?: () => void
  regenerate?: () => void
  retryDisabled?: boolean
}) {
  const quoting = useRef(false)
  const label = mine ? '提问操作' : '回复操作'
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" size="icon" variant="ghost" aria-label={label} title={label}><Ellipsis /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent aria-label={label} align={mine ? 'end' : 'start'} collisionPadding={10} className="w-44"
      onCloseAutoFocus={event => {
        if (quoting.current) event.preventDefault()
        quoting.current = false
      }}>
      {mine && <DropdownMenuLabel>{time}</DropdownMenuLabel>}
      {mine && quote && <DropdownMenuItem onSelect={() => { quoting.current = true; quote() }}><Quote />引用消息</DropdownMenuItem>}
      {branch && <DropdownMenuItem onSelect={branch}><GitBranch />从此处分支</DropdownMenuItem>}
      {regenerate && <DropdownMenuItem disabled={retryDisabled} onSelect={regenerate}><RotateCcw />重新生成</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>
}

function NavigationItem({ defer }: { defer: (action: () => void) => void }) {
  const { setOpenMobile } = useSidebar()
  return <DropdownMenuItem onSelect={() => defer(() => setOpenMobile(true))}><Menu />打开导航</DropdownMenuItem>
}

/** 触屏上的二级菜单原位切换，避免服务商、档位和导出格式挤到屏幕外。 */
export function MobileChatMenu({ children, disabled, model, formats, deleteItem, defer, onClose }: {
  children: ReactNode
  disabled: boolean
  model?: ComponentProps<typeof ModelItems>
  formats?: ReactNode
  deleteItem?: ReactNode
  defer: (action: () => void) => void
  onClose: (event: Event) => void
}) {
  const [page, setPage] = useState<'model' | 'theme' | 'export'>()
  const back = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { back.current?.focus({ preventScroll: true }) }, [page])
  return <DropdownMenu onOpenChange={open => { if (open) setPage(undefined) }}>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="icon-lg" disabled={disabled} aria-label="会话操作"><Ellipsis className="size-5" /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent aria-label="会话操作" align="end" collisionPadding={10} className="w-64 max-w-[90vw]" onCloseAutoFocus={onClose}>
      {page ? <>
        <DropdownMenuItem ref={back} onSelect={event => { event.preventDefault(); setPage(undefined) }}>
          <ArrowLeft />返回会话操作
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {page === 'theme' ? <ThemeMenuItems /> : page === 'export' ? formats : model && <ModelItems {...model} />}
      </> : <>
        {model && <DropdownMenuItem disabled={model.disabled} onSelect={event => { event.preventDefault(); setPage('model') }}>
          <Settings2 />切换模型<ChevronRight className="ml-auto" />
        </DropdownMenuItem>}
        {children}
        {formats && <DropdownMenuItem onSelect={event => { event.preventDefault(); setPage('export') }}>
          <Download />导出会话<ChevronRight className="ml-auto" />
        </DropdownMenuItem>}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={event => { event.preventDefault(); setPage('theme') }}>
          <Sun />切换主题<ChevronRight className="ml-auto" />
        </DropdownMenuItem>
        <NavigationItem defer={defer} />
        {deleteItem}
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function MobileSession({ open, onOpenChange, conflict, reason, onLocate, sync }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  conflict: boolean
  reason?: string
  onLocate?: () => void
  sync: ReactNode
}) {
  return <>
    {conflict && <Alert variant="warning" role="status" className="employee-conflict">
      <TriangleAlert />
      <AlertTitle className="flex items-center justify-between gap-1">
        <span>记录待核对，发送已暂停</span>
        <Button type="button" variant="link" size="sm" onClick={() => onOpenChange(true)}>处理<ChevronRight /></Button>
      </AlertTitle>
    </Alert>}
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{conflict ? '无法确认会话记录一致' : '桌面消息同步'}</DialogTitle>
          <DialogDescription>{conflict
            ? reason || '请核对桌面记录，或从已确认的回复创建分支。草稿会保留。'
            : '仅设置当前会话。停止同步后，已有的消息仍会保留。'}</DialogDescription>
        </DialogHeader>
        {sync}
        <DialogFooter>
          {onLocate && <DialogClose asChild>
            <Button type="button" variant="outline" onClick={onLocate}>查看上次回复</Button>
          </DialogClose>}
          <DialogClose asChild><Button type="button">返回会话</Button></DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
