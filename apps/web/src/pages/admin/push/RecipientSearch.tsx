/**
 * 员工目录检索（姓名 / 工号 / WeLink 账号）：防抖 + AbortSignal，结果由服务端截断。
 * 目录是在线查询（只返回在职人员）；结果附带部门用于区分同名人员；收件人只来自该目录检索，
 * 与机器人访问名单（Bot ACL）互不掺和。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Search, UserRoundSearch, X } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { searchPushRecipients, type PushEmployee } from './pushApi'

export const RECIPIENT_MIN_QUERY = 2
/** 后端 search 关键词长度上限（归一后 2-80 字符）；输入框直接限长避免越界报错。 */
export const RECIPIENT_MAX_QUERY = 80
const SEARCH_DEBOUNCE_MS = 250

export type RecipientSearchState = {
  status: 'idle' | 'loading' | 'done' | 'error'
  employees: PushEmployee[]
  truncated: boolean
  error: string
  /** 服务端错误码（如 directory_unavailable）；界面据此给出「登录员工目录」入口。 */
  errorCode: string
}

export function useRecipientSearch() {
  const [query, setQuery] = useState('')
  const [version, setVersion] = useState(0)
  const [state, setState] = useState<RecipientSearchState>({ status: 'idle', employees: [], truncated: false, error: '', errorCode: '' })

  useEffect(() => {
    const q = query.trim()
    if (q.length < RECIPIENT_MIN_QUERY) {
      setState({ status: 'idle', employees: [], truncated: false, error: '', errorCode: '' })
      return
    }
    const controller = new AbortController()
    setState(prev => ({ ...prev, status: 'loading', error: '', errorCode: '' }))
    const timer = setTimeout(() => {
      searchPushRecipients(q, controller.signal)
        .then(result => {
          if (controller.signal.aborted) return
          setState({ status: 'done', employees: result.employees, truncated: result.truncated, error: '', errorCode: '' })
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          setState({
            status: 'error', employees: [], truncated: false,
            error: error instanceof Error ? error.message : '检索失败',
            errorCode: error instanceof ApiError ? error.code ?? '' : '',
          })
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, version])

  const refresh = useCallback(() => setVersion(current => current + 1), [])
  return { query, setQuery, state, refresh }
}

/** 检索输入框：单处使用（发送 Tab），密钥弹窗用 controlled 版本。 */
export function RecipientSearchInput({ value, onChange, placeholder, disabled, id }: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  disabled?: boolean
  id?: string
}) {
  return <InputGroup>
    <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
    <InputGroupInput id={id} value={value} disabled={disabled} maxLength={RECIPIENT_MAX_QUERY}
      aria-label={placeholder ?? '姓名 / 工号 / WeLink 账号'}
      placeholder={placeholder ?? '姓名 / 工号 / WeLink 账号'}
      onChange={e => onChange(e.target.value)} />
  </InputGroup>
}

function RecipientResultsLoading() {
  return <div role="status" aria-live="polite" className="flex flex-col gap-3">
    <span className="sr-only">正在检索通讯录…</span>
    {[0, 1, 2].map(item => <div key={item} className="flex items-center gap-3">
      <Skeleton className="size-8 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5"><Skeleton className="h-4 w-28" /><Skeleton className="h-3 w-44 max-w-full" /></div>
    </div>)}
  </div>
}

/**
 * 检索结果列表：一次一条流（单选高亮），由 onPick 决定单选或多选行为；
 * 传入 trailing 时每行右侧改放自定义操作（如「白名单 / 黑名单」），整行不再可点。
 */
export function RecipientResults({ query, state, selectedAccounts, onPick, maxRows, action, trailing, onRetry }: {
  query: string
  state: RecipientSearchState
  selectedAccounts?: string[]
  onPick?: (employee: PushEmployee) => void
  maxRows?: boolean
  /** 检索失败时附加的操作（如「登录员工目录」）。 */
  action?: ReactNode
  /** 每行右侧的操作区；提供后整行不再作为按钮。 */
  trailing?: (employee: PushEmployee) => ReactNode
  onRetry?: () => void
}) {
  if (query.trim().length < RECIPIENT_MIN_QUERY) {
    return <EmptyState icon={<Search />} title="检索在职同事"
      desc={`输入至少 ${RECIPIENT_MIN_QUERY} 个字符，可用姓名、工号或 WeLink 账号在线检索。`} />
  }
  if (state.status === 'loading') return <RecipientResultsLoading />
  if (state.status === 'error') {
    return <div className="flex flex-col gap-2">
      <Alert variant="destructive">
        <AlertTitle>员工目录检索失败</AlertTitle>
        <AlertDescription>{state.error || '检索失败'}</AlertDescription>
        {onRetry && <AlertAction><Button type="button" variant="outline" size="sm" onClick={onRetry}>重试</Button></AlertAction>}
      </Alert>
      {action}
    </div>
  }
  if (state.status === 'idle') return null
  if (state.employees.length === 0) {
    return <EmptyState icon={<UserRoundSearch />} title={`没有匹配「${query.trim()}」的在职同事`} desc="请检查关键词，或改用姓名、工号与 WeLink 账号检索。" />
  }
  const selected = new Set(selectedAccounts ?? [])
  return <div className={cn('overflow-hidden rounded-lg border', maxRows && 'max-h-72 overflow-y-auto')}>
    <ul className="divide-y">
      {state.employees.map(employee => {
        const active = selected.has(employee.account)
        const detail = [employee.employeeNo, employee.account, employee.department].filter(Boolean).join(' · ') || '—'
        const label = [employee.name || '（未命名）', detail].join('，')
        const body = <>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{employee.name || '（未命名）'}</span>
          <span className="min-w-0 flex-[2] truncate text-xs text-muted-foreground">{detail}</span>
          {active && <Check aria-hidden />}
        </>
        return <li key={employee.account || employee.employeeNo || employee.name}>
          {trailing
            ? <div className={cn('flex w-full items-center gap-3 px-3 py-2 text-left whitespace-normal', active && 'bg-accent text-accent-foreground')} aria-label={label}>
              {body}{trailing(employee)}
            </div>
            : <Button type="button" variant="ghost" size="sm" aria-label={label} title={label} aria-pressed={active} onClick={() => onPick?.(employee)}
              className={cn('w-full justify-start gap-3 text-left font-normal', active && 'bg-accent text-accent-foreground hover:bg-accent hover:text-accent-foreground')}>{body}</Button>}
        </li>
      })}
    </ul>
    {state.truncated && <p className="border-t bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">结果过多已截断，请输入更精确的关键词</p>}
  </div>
}

/** 已选收件人的信息卡内容：姓名 / 员工号 / WeLink 账号 / 部门。 */
export function RecipientSummary({ employee }: { employee: PushEmployee }) {
  return <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-sm">
    <dt className="text-xs text-muted-foreground">姓名</dt>
    <dd className="truncate font-medium">{employee.name || '—'}</dd>
    <dt className="text-xs text-muted-foreground">员工号</dt>
    <dd className="truncate font-mono text-xs">{employee.employeeNo || '—'}</dd>
    <dt className="text-xs text-muted-foreground">WeLink 账号</dt>
    <dd className="truncate font-mono text-xs">{employee.account || '—'}</dd>
    {employee.department && <>
      <dt className="text-xs text-muted-foreground">部门</dt>
      <dd className="truncate text-xs">{employee.department}</dd>
    </>}
  </dl>
}

/** 白名单已选 chips（密钥弹窗用）：展示姓名并按账号去重。 */
export function RecipientChips({ employees, onRemove }: { employees: PushEmployee[]; onRemove: (account: string) => void }) {
  if (employees.length === 0) return <p className="text-xs text-muted-foreground">尚未选择白名单收件人</p>
  return <ul className="flex flex-wrap gap-1.5">
    {employees.map(employee => <li key={`${employee.account}|${employee.employeeNo}`}>
      <Button type="button" variant="outline" size="xs" onClick={() => onRemove(employee.account)}
        aria-label={`移除 ${employee.name || employee.account}`}>
        {employee.name || employee.account}
        <X data-icon="inline-end" aria-hidden />
      </Button>
    </li>)}
  </ul>
}
