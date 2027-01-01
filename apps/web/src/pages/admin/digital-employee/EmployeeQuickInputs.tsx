import { lazy, Suspense, useRef, useState } from 'react'
import { RefreshCw, Settings2, Zap } from 'lucide-react'
import { Alert, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { island } from '@/lib/island'
import { EMPLOYEE_QUICK_INPUTS_PATH, type EmployeeQuickInputDraft, type EmployeeQuickInputsSnapshot } from '../../../../../smbot/src/admin/employee-quick-input-contract'
import { Spinner } from '@/components/spinner'

const EmployeeQuickInputSettings = lazy(() => import('./EmployeeQuickInputSettings').then(m => ({ default: m.EmployeeQuickInputSettings })))

type QuickInputsState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; snapshot: EmployeeQuickInputsSnapshot }

export function EmployeeQuickInputs({ username, disabled, onInsert, phone }: {
  phone?: boolean
  username: string
  disabled: boolean
  onInsert: (content: string) => boolean
}) {
  const [state, setState] = useState<QuickInputsState>({ status: 'loading' })
  const [open, setOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const request = useRef(0)
  const menuExit = useRef<'settings' | 'insert' | null>(null)

  async function load() {
    const current = ++request.current
    setState({ status: 'loading' })
    try {
      const snapshot = await api<EmployeeQuickInputsSnapshot>('GET', EMPLOYEE_QUICK_INPUTS_PATH + '?username=' + encodeURIComponent(username))
      if (current === request.current) setState({ status: 'ready', snapshot })
    } catch (error) {
      if (current === request.current)
        setState({ status: 'error', message: error instanceof Error ? error.message : '快捷内容加载失败' })
    }
  }

  async function save(revision: number, items: EmployeeQuickInputDraft[]) {
    const snapshot = await api<EmployeeQuickInputsSnapshot>('PUT', EMPLOYEE_QUICK_INPUTS_PATH, { username, revision, items })
    setState({ status: 'ready', snapshot })
  }

  function changeMenu(nextOpen: boolean) {
    setOpen(nextOpen)
    if (nextOpen) void load()
  }

  function closeMenu(event: Event) {
    const action = menuExit.current
    menuExit.current = null
    if (action) event.preventDefault()
    if (action === 'settings') setSettingsOpen(true)
  }

  const snapshot = state.status === 'ready' ? state.snapshot : null
  return <>
    <DropdownMenu modal={false} open={open} onOpenChange={changeMenu}>
      <DropdownMenuTrigger asChild
        onPointerDown={event => {
          // Finish the trigger click before exposing items to the pointer release.
          if (event.button === 0 && !event.ctrlKey) event.preventDefault()
        }}
        onClick={event => { if (!event.ctrlKey) changeMenu(!open) }}>
        <Button ref={trigger} type="button" variant={island || phone ? 'ghost' : 'outline'} size={phone ? 'sm' : 'icon-sm'} disabled={disabled}
          className={phone ? 'text-primary' : undefined} aria-label="快捷内容" title="快捷内容">
          <Zap aria-hidden />{phone && <span className="employee-quick-label">快捷输入</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-72 max-w-[calc(100vw-2rem)]" onCloseAutoFocus={closeMenu}>
        {state.status === 'loading' && <div role="status" aria-label="正在加载快捷内容" className="flex flex-col gap-2 p-2">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-3 w-40" />
        </div>}
        {state.status === 'error' && <>
          <Alert variant="destructive"><AlertTitle>{state.message}</AlertTitle></Alert>
          <DropdownMenuItem onSelect={event => { event.preventDefault(); void load() }}><RefreshCw />重试</DropdownMenuItem>
        </>}
        {snapshot?.items.length === 0 && <DropdownMenuLabel className="text-muted-foreground">还没有快捷内容</DropdownMenuLabel>}
        {snapshot?.items.map(item => <DropdownMenuItem key={item.id} textValue={item.title} disabled={disabled} onSelect={event => {
          if (onInsert(item.content)) menuExit.current = 'insert'
          else event.preventDefault()
        }}>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate font-medium">{item.title}</span>
            <span className="truncate text-xs text-muted-foreground">{item.content.split('\n', 1)[0]}</span>
          </span>
        </DropdownMenuItem>)}
        {snapshot && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => { menuExit.current = 'settings' }}><Settings2 />快捷内容设置</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
    {snapshot && <Suspense fallback={settingsOpen ? <Spinner className="fixed left-1/2 top-1/2" aria-label="正在加载快捷内容设置" /> : null}>
      <EmployeeQuickInputSettings open={settingsOpen} onClose={() => setSettingsOpen(false)}
        snapshot={snapshot} onSave={save} returnFocusTo={() => trigger.current} />
    </Suspense>}
  </>
}
