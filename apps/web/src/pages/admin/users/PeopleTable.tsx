/**
 * 消息网关页「人员名单」：一张表管全部消息入站——白名单可对话、黑名单静默拒收，群聊与私聊共用同一份工号名单。
 * 姓名与部门按工号在线解析、只用于展示（不写回策略）；目录不可用时回落为只显示工号，名单功能不受影响。
 *
 * 安全口径：所有操作只改草稿，保存入口由页面放在标题右侧（actions，仅在有未保存改动时渲染）；
 * 拉黑 / 移除会一并清掉该人的角色、收件人引用与后台绑定，有关联时先二次确认（后台绑定清除后当前界面没有重新绑定的入口）。
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Ban, CircleAlert, Plus, RotateCcw, Search, Trash2, Unlock } from 'lucide-react'
import { toast } from 'sonner'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { DirectoryLoginPanel, useDirectoryLogin } from '../push/DirectoryLogin'
import { useRecipientSearch } from '../push/RecipientSearch'
import { AddPeopleDialog } from './AddPeopleDialog'
import {
  addToWhitelist, filterPersonRows, personDependencies, personKey, personRows,
  type PersonFilter, type PersonRow,
} from './peopleDirectory'
import { blockPerson, removePerson, unblockPerson, type AccessPolicy, type PolicyOperator } from './policyFlow'
import { usePeopleDirectory } from './usePeopleDirectory'

const FILTERS = [['all', '全部'], ['whitelisted', '白名单'], ['blocked', '黑名单']] as const
const PEOPLE_GRID_I18N = { labels: { loading: '正在加载人员', empty: '暂无人员' } }

/** 待二次确认的操作：拉黑或移除一个带关联授权的人。 */
type Pending = { row: PersonRow; mode: 'block' | 'remove'; dependencies: string[] } | null

function initials(text: string): string {
  return (text.trim().charAt(0) || '?').toUpperCase()
}

export function PolicyPeopleTable({ draft, saved, operators, update, actions }: {
  draft: AccessPolicy
  /** 已保存的策略快照，用来标记「待保存」。 */
  saved: AccessPolicy
  operators: readonly PolicyOperator[]
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
  /** 标题右侧、「添加人员」左边的操作区：消息网关页把保存入口放在这里。 */
  actions?: ReactNode
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PersonFilter>('all')
  const [adding, setAdding] = useState(false)
  const [pending, setPending] = useState<Pending>(null)
  const rows = useMemo(() => personRows(draft, saved), [draft, saved])
  const accounts = useMemo(() => rows.map(row => row.id), [rows])
  const directory = usePeopleDirectory(accounts)
  const searchState = useRecipientSearch()
  const directoryLogin = useDirectoryLogin(() => {
    directory.refresh()
    searchState.refresh()
  })
  const { login, begin, cancel } = directoryLogin
  const people = directory.people
  const visible = useMemo(() => filterPersonRows(rows, { filter, text: query }, people), [rows, filter, query, people])
  const whiteCount = rows.filter(row => row.status === 'whitelisted').length
  const blockedCount = rows.length - whiteCount
  // 目录可用但没查到的人（离职、无完整账号）：只显示工号，数目提示在工具条上。
  const unresolved = directory.status === 'ready' ? rows.filter(row => !people.has(row.id)).length : 0

  const nameOf = useCallback((id: string) => people.get(id)?.name?.trim() || id, [people])
  const label = useCallback((id: string) => {
    const name = people.get(id)?.name?.trim()
    return name ? `${name}（${id}）` : id
  }, [people])
  // 改草稿时用策略里的原始键（大小写可能与归一后的行键不同），保证原位替换。
  const applyBlock = useCallback((id: string) => {
    update(p => blockPerson(p, personKey(p, id) ?? id))
    toast.warning(`已在草稿中拉黑 ${label(id)}，保存后生效`)
  }, [label, update])
  const applyRemove = useCallback((id: string) => {
    update(p => removePerson(p, personKey(p, id) ?? id))
    toast.success(`已从草稿移除 ${label(id)}，保存后生效`)
  }, [label, update])
  /** 拉黑 / 移除：有关联授权先确认，否则直接进草稿。 */
  const request = useCallback((mode: 'block' | 'remove', row: PersonRow) => {
    const dependencies = personDependencies(draft, operators, row.id)
    if (dependencies.length === 0) {
      if (mode === 'block') applyBlock(row.id)
      else applyRemove(row.id)
      return
    }
    setPending({ row, mode, dependencies })
  }, [applyBlock, applyRemove, draft, operators])
  const restore = useCallback((id: string) => {
    update(p => addToWhitelist(p, id)?.policy ?? p)
    toast.success(`已将 ${label(id)} 移回草稿白名单（游客），保存后生效`)
  }, [label, update])
  const unblock = useCallback((id: string) => {
    update(p => unblockPerson(p, id))
    toast.success(`已解除 ${label(id)} 的拉黑；需要恢复对话时再加入白名单`)
  }, [label, update])

  const directoryHint = (() => {
    if (directory.status === 'loading') return <span className="flex items-center gap-1.5"><Spinner />正在解析姓名…</span>
    if (directory.status === 'unsupported') return <span>当前实例未接入员工目录，只显示工号</span>
    if (directory.status === 'ready') {
      return <span>姓名与部门来自在线员工目录{unresolved > 0 && `，${unresolved} 人未查到，只显示工号`}</span>
    }
    return null
  })()

  const columns = useMemo<ColumnDef<DataGridFeatures, PersonRow>[]>(() => [
    {
      id: 'person',
      header: ({ column }) => <DataGridColumnHeader column={column} title="人员" />,
      cell: ({ row }) => {
        const employee = people.get(row.original.id)
        return <div className="flex items-center gap-3">
          <Avatar size="lg" aria-hidden>
            <AvatarFallback className="bg-transparent font-medium">{initials(employee?.name || row.original.id)}</AvatarFallback>
          </Avatar>
          <div className="flex min-w-0 flex-col gap-0.5">
            {employee?.name?.trim()
              ? <>
                <p className="font-medium">{employee.name}</p>
                <p className="truncate font-mono text-xs text-muted-foreground">{row.original.id}</p>
              </>
              : <p className="font-mono text-xs">{row.original.id}</p>}
          </div>
        </div>
      },
    },
    {
      id: 'department',
      header: ({ column }) => <DataGridColumnHeader column={column} title="部门" />,
      meta: { cellClassName: 'text-xs text-muted-foreground' },
      cell: ({ row }) => people.get(row.original.id)?.department?.trim() || '—',
    },
    {
      id: 'status',
      header: ({ column }) => <DataGridColumnHeader column={column} title="状态" />,
      meta: { headerClassName: 'w-32', cellClassName: 'w-32' },
      cell: ({ row }) => <span className="flex flex-wrap items-center gap-1.5">
        <Badge variant={row.original.status === 'blocked' ? 'destructive-light' : 'outline'}>{row.original.status === 'blocked' ? '黑名单' : '白名单'}</Badge>
        {row.original.unsaved && <span className="text-xs text-muted-foreground">待保存</span>}
      </span>,
    },
    {
      id: 'actions',
      header: ({ column }) => <DataGridColumnHeader column={column} title="操作" />,
      meta: { headerClassName: 'w-56', cellClassName: 'w-56' },
      cell: ({ row }) => {
        const person = row.original
        const name = nameOf(person.id)
        return person.status === 'blocked'
          ? <div className="flex flex-wrap items-center gap-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => restore(person.id)} aria-label={`移回白名单 ${name}`}>
              <RotateCcw data-icon="inline-start" />移回白名单
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => unblock(person.id)} aria-label={`解除拉黑 ${name}`}>
              <Unlock data-icon="inline-start" />解除拉黑
            </Button>
          </div>
          : <div className="flex flex-wrap items-center gap-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => request('block', person)} aria-label={`拉黑 ${name}`}>
              <Ban data-icon="inline-start" />拉黑
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => request('remove', person)} aria-label={`移除 ${name}`}>
              <Trash2 data-icon="inline-start" />移除
            </Button>
          </div>
      },
    },
  ], [nameOf, people, request, restore, unblock])
  const table = useTable({
    features: dataGridFeatures,
    data: visible,
    columns,
    getRowId: (row) => row.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: visible.length,
  })

  return <div id="users-people" className="flex flex-col gap-4">
    <Frame spacing="default">
      <FrameHeader className="gap-4">
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <FrameTitle role="heading" aria-level={2}>人员名单</FrameTitle>
              <Badge variant="outline">{whiteCount} 人在白名单</Badge>
              <Badge variant="outline">{blockedCount} 人在黑名单</Badge>
            </div>
            <FrameDescription>
              新人默认为游客，保存后生效。群聊需由网关验证单独 @ 机器人，无法验证时不回复。
            </FrameDescription>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {actions}
            <Button type="button" size="sm" onClick={() => setAdding(true)}><Plus data-icon="inline-start" />添加人员</Button>
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <InputGroup className="w-full sm:w-60">
              <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
              <InputGroupInput value={query} onChange={e => setQuery(e.target.value)}
                placeholder="搜索姓名 / 工号 / 部门" aria-label="搜索人员" />
            </InputGroup>
            <ToggleGroup type="single" value={filter} variant="outline" spacing={1} aria-label="人员状态筛选"
              onValueChange={value => { if (value) setFilter(value as PersonFilter) }}>
              {FILTERS.map(([value, itemLabel]) => <ToggleGroupItem key={value} value={value}>{itemLabel}</ToggleGroupItem>)}
            </ToggleGroup>
          </div>
          {directoryHint && <span className="text-xs text-muted-foreground">{directoryHint}</span>}
        </div>
      </FrameHeader>

      {directory.status === 'unavailable' && <FramePanel>
        <Alert variant="warning">
          <AlertTitle>员工目录暂不可用</AlertTitle>
          <AlertDescription>
            <span title={directory.error}>暂只显示工号{directory.errorCode === 'directory_unavailable' ? '。' : `：${directory.error}`}</span>
          </AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={directory.refresh}>重试</Button>
            {directory.errorCode === 'directory_unavailable'
              && <DirectoryLoginPanel login={login} onBegin={() => void begin()} onCancel={() => void cancel()} />}
          </AlertAction>
        </Alert>
      </FramePanel>}

      {visible.length === 0 ? <FramePanel>
        {rows.length === 0
          ? <EmptyState
            title="暂无人员"
            desc="名单暂无人员，点右上角「添加人员」搜索同事或输入工号"
            action={<Button type="button" size="sm" onClick={() => setAdding(true)}><Plus data-icon="inline-start" />添加人员</Button>}
          />
          : <EmptyState
            title="没有匹配的人员"
            desc="请调整搜索词或状态筛选。"
            action={<Button type="button" size="sm" variant="outline" onClick={() => { setQuery(''); setFilter('all') }}>清除筛选</Button>}
          />}
      </FramePanel> : <FramePanel className="p-0">
        <DataGrid
          table={table}
          recordCount={visible.length}
          i18n={PEOPLE_GRID_I18N}
          tableLayout={{ width: 'auto' }}
          tableClassNames={{ base: 'min-w-[640px]' }}
        >
          <DataGridScrollArea orientation="horizontal" role="region" aria-label="人员名单"><DataGridTable /></DataGridScrollArea>
        </DataGrid>
      </FramePanel>}
    </Frame>

    <AddPeopleDialog open={adding} onOpenChange={setAdding} draft={draft} operators={operators} update={update}
      searchState={searchState} directoryLogin={directoryLogin} onKnown={directory.remember} />

    <AlertDialog open={pending !== null} onOpenChange={open => { if (!open) setPending(null) }}>
      {pending && <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive">
            {pending.mode === 'remove' ? <Trash2 aria-hidden /> : <CircleAlert aria-hidden />}
          </AlertDialogMedia>
          <AlertDialogTitle>{pending.mode === 'remove' ? '移除' : '拉黑'} {label(pending.row.id)}？</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2 text-left">
              <p>{pending.mode === 'remove'
                ? '移除后该同事回到名单外，只会收到固定提示。'
                : '拉黑后该同事在群聊和私聊里发来的消息都会静默拒收。'}</p>
              <div>
                将同时清除：
                <ul className="list-disc pl-4">
                  {pending.dependencies.map(item => <li key={item}>{item}</li>)}
                </ul>
              </div>
              <p>重新加入白名单不会恢复这些授权。
                {pending.dependencies.some(item => item.includes('工号绑定')) && '后台账号的工号绑定清除后，当前后台没有重新绑定的入口，请确认是否继续。'}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => {
            setPending(null)
            if (pending.mode === 'block') applyBlock(pending.row.id)
            else applyRemove(pending.row.id)
          }}>
            {pending.mode === 'remove' ? <Trash2 data-icon="inline-start" aria-hidden /> : <CircleAlert data-icon="inline-start" aria-hidden />}
            {pending.mode === 'remove' ? '确认移除' : '确认拉黑'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>}
    </AlertDialog>
  </div>
}
