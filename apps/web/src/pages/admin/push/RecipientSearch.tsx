/**
 * 员工目录检索（姓名 / 工号 / WeLink 账号）：防抖 + AbortSignal，结果由服务端截断。
 * 目录是在线查询（只返回在职人员）；结果附带部门用于区分同名人员；收件人只来自该目录检索，
 * 与机器人访问名单（Bot ACL）互不掺和。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Search, UserRoundSearch } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { searchPushRecipients, type PushEmployee } from './pushApi'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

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
  return <div className="relative">
    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
    <Input id={id} className="pl-9" value={value} disabled={disabled} maxLength={RECIPIENT_MAX_QUERY}
      aria-label={id ? undefined : placeholder ?? '姓名 / 工号 / WeLink 账号'}
      placeholder={placeholder ?? '姓名 / 工号 / WeLink 账号'}
      onChange={e => onChange(e.target.value)} />
  </div>
}

/**
 * 检索结果列表：一次一条流（单选高亮），由 onPick 决定单选或多选行为；
 * 传入 trailing 时每行右侧改放自定义操作（如「白名单 / 黑名单」），整行不再可点。
 */
export function RecipientResults({ query, state, selectedAccounts, onPick, maxRows, action, trailing }: {
  query: string
  state: RecipientSearchState
  selectedAccounts?: string[]
  onPick?: (employee: PushEmployee) => void
  maxRows?: boolean
  /** 检索失败时附加的操作（如「登录员工目录」）。 */
  action?: ReactNode
  /** 每行右侧的操作区；提供后整行不再作为按钮。 */
  trailing?: (employee: PushEmployee) => ReactNode
}) {
  if (query.trim().length < RECIPIENT_MIN_QUERY) {
    return <p className="rounded-lg border border-dashed p-3 text-xs leading-5 text-muted-foreground">
      输入至少 {RECIPIENT_MIN_QUERY} 个字符在线检索员工目录（只返回在职人员）；可用姓名、工号或 WeLink 账号。
    </p>
  }
  if (state.status === 'loading') {
    return <p className="flex items-center gap-2 rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
      <Spinner className="size-3.5" />正在检索通讯录…
    </p>
  }
  if (state.status === 'error') {
    return <div className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
      <p>{state.error || '检索失败'}</p>
      {action}
    </div>
  }
  if (state.status === 'idle') return null
  if (state.employees.length === 0) {
    return <p className="flex items-center gap-2 rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
      <UserRoundSearch className="size-4" aria-hidden />没有匹配「{query.trim()}」的在职同事
    </p>
  }
  const selected = new Set(selectedAccounts ?? [])
  return <div className={cn('overflow-hidden rounded-lg border', maxRows && 'max-h-72 overflow-y-auto')}>
    <ul className="divide-y">
      {state.employees.map(employee => {
        const active = selected.has(employee.account)
        const body = <>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{employee.name || '（未命名）'}</span>
            <span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">
              {[employee.employeeNo, employee.account].filter(Boolean).join(' · ') || '—'}
            </span>
            {employee.department && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{employee.department}</span>}
          </span>
          {employee.account && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">WeLink</span>}
          {active && <Check className="size-4 shrink-0 text-green-strong" aria-hidden />}
        </>
        return <li key={employee.account || employee.employeeNo || employee.name}>
          {trailing
            ? <div className={cn('flex w-full items-center gap-3 px-3 py-2 text-left whitespace-normal', active && 'bg-mint')}>
              {body}{trailing(employee)}
            </div>
            : <Button type="button" variant="ghost" aria-pressed={active} onClick={() => onPick?.(employee)}
              className={cn(
                'h-auto w-full items-center justify-start gap-3 rounded-none px-3 py-2 text-left font-normal whitespace-normal',
                active ? 'bg-mint hover:bg-mint' : 'hover:bg-muted',
              )}>{body}</Button>}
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
      <Button type="button" variant="secondary" size="xs" className="font-mono" onClick={() => onRemove(employee.account)}
        aria-label={`移除 ${employee.name || employee.account}`}>
        {employee.name || employee.account}
        <span className="text-muted-foreground" aria-hidden>×</span>
      </Button>
    </li>)}
  </ul>
}
