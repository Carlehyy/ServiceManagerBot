/**
 * 用户配置页「人员名单」：一张表管全部消息入站——白名单可对话、黑名单静默拒收，群聊与私聊共用同一份工号名单。
 * 姓名与部门按工号在线解析、只用于展示（不写回策略）；目录不可用时回落为只显示工号，名单功能不受影响。
 *
 * 安全口径：所有操作只改草稿，保存统一走顶部「保存权限策略」；拉黑 / 移除会一并清掉该人的角色、
 * 收件人引用与后台绑定，有关联时先二次确认（后台绑定清除后当前界面没有重新绑定的入口）。
 */
import { useMemo, useState } from 'react'
import { Ban, ChevronDown, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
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

/** 待二次确认的操作：拉黑或移除一个带关联授权的人。 */
type Pending = { row: PersonRow; mode: 'block' | 'remove'; dependencies: string[] } | null

function initials(text: string): string {
  return (text.trim().charAt(0) || '?').toUpperCase()
}

export function PolicyPeopleTable({ draft, saved, operators, update }: {
  draft: AccessPolicy
  /** 已保存的策略快照，用来标记「待保存」。 */
  saved: AccessPolicy
  operators: readonly PolicyOperator[]
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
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

  const nameOf = (id: string) => people.get(id)?.name?.trim() || id
  const label = (id: string) => {
    const name = people.get(id)?.name?.trim()
    return name ? `${name}（${id}）` : id
  }
  // 改草稿时用策略里的原始键（大小写可能与归一后的行键不同），保证原位替换。
  const applyBlock = (id: string) => {
    update(p => blockPerson(p, personKey(p, id) ?? id))
    toast.warning(`已在草稿中拉黑 ${label(id)}，保存后生效`)
  }
  const applyRemove = (id: string) => {
    update(p => removePerson(p, personKey(p, id) ?? id))
    toast.success(`已从草稿移除 ${label(id)}，保存后生效`)
  }
  /** 拉黑 / 移除：有关联授权先确认，否则直接进草稿。 */
  const request = (mode: 'block' | 'remove', row: PersonRow) => {
    const dependencies = personDependencies(draft, operators, row.id)
    if (dependencies.length === 0) {
      if (mode === 'block') applyBlock(row.id)
      else applyRemove(row.id)
      return
    }
    setPending({ row, mode, dependencies })
  }
  const restore = (id: string) => {
    update(p => addToWhitelist(p, id)?.policy ?? p)
    toast.success(`已将 ${label(id)} 移回草稿白名单（游客），保存后生效`)
  }
  const unblock = (id: string) => {
    update(p => unblockPerson(p, id))
    toast.success(`已解除 ${label(id)} 的拉黑；需要恢复对话时再加入白名单`)
  }

  const directoryHint = (() => {
    if (directory.status === 'loading') return <span className="flex items-center gap-1.5"><Spinner className="size-3.5" />正在解析姓名…</span>
    if (directory.status === 'unsupported') return <span>当前实例未接入员工目录，只显示工号</span>
    if (directory.status === 'ready') {
      return <span>姓名与部门来自在线员工目录{unresolved > 0 && `，${unresolved} 人未查到，只显示工号`}</span>
    }
    return null
  })()

  return <div id="users-people" className="flex flex-col gap-4">
    <Collapsible className="group rounded-lg border bg-card">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost"
          className="h-auto w-full justify-start gap-2 rounded-lg px-4 py-2.5 text-left text-sm font-medium whitespace-normal text-muted-foreground hover:bg-transparent hover:text-foreground">
          收到消息后如何判定？（黑名单 / 白名单 / 名单外）
          <ChevronDown aria-hidden data-icon="inline-end" className="ml-auto size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t p-4">
        <p className="text-sm leading-6 text-muted-foreground">
          只有权限策略有效时才按工号判定，管理员也遵守相同规则。
          群消息还需要有效的群 ID、消息 ID 和可验证的单独 @。手动输入机器人名称或同时 @ 所有人都不会触发回复。
        </p>
        <dl className="mt-3 grid gap-3 md:grid-cols-3">
          <div className="rounded-md bg-destructive/7 p-3"><dt className="text-sm font-bold">黑名单 · 静默</dt><dd className="mt-1 text-xs leading-5 text-muted-foreground">优先拒绝。不回复，不进入会话。</dd></div>
          <div className="rounded-md bg-mint/65 p-3"><dt className="text-sm font-bold">白名单 · 可对话</dt><dd className="mt-1 text-xs leading-5 text-muted-foreground">允许建立会话，再按该人的角色处理。</dd></div>
          <div className="rounded-md bg-muted/40 p-3"><dt className="text-sm font-bold">名单外 · 仅提示</dt><dd className="mt-1 text-xs leading-5 text-muted-foreground">只回固定开通提示，不建会话、不调用助手。</dd></div>
        </dl>
      </CollapsibleContent>
    </Collapsible>

    <Card className="gap-4">
      <CardHeader>
        <CardTitle asChild className="text-base">
          <h2 className="flex flex-wrap items-center gap-2">
            人员名单
            <Badge variant="default">{whiteCount} 人在白名单</Badge>
            <Badge variant={blockedCount > 0 ? 'destructive' : 'outline'}>{blockedCount} 人在黑名单</Badge>
          </h2>
        </CardTitle>
        <CardDescription className="leading-6">
          新人默认为游客。保存白名单后，可在「角色配置」中分配角色。群聊需由网关验证单独 @ 机器人，无法验证时不回复。
        </CardDescription>
        <CardAction>
          <Button type="button" variant="accent" size="sm" onClick={() => setAdding(true)}><Plus data-icon="inline-start" />添加人员</Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          <Input className="h-8 w-full sm:w-60" value={query} onChange={e => setQuery(e.target.value)}
            placeholder="搜索姓名 / 工号 / 部门" aria-label="搜索人员" />
          <ToggleGroup type="single" value={filter} onValueChange={value => { if (value) setFilter(value as PersonFilter) }} className="gap-1">
            {FILTERS.map(([value, label]) => <ToggleGroupItem key={value} value={value} size="sm" variant="outline"
              className="h-6 min-w-0 px-2 text-xs data-[state=on]:border-transparent data-[state=on]:bg-primary data-[state=on]:text-primary-foreground">{label}</ToggleGroupItem>)}
          </ToggleGroup>
          <span className="ml-auto text-xs leading-5 text-muted-foreground">{directoryHint}</span>
        </div>
        {directory.status === 'unavailable' && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-3 text-xs">
          <span className="leading-5 text-muted-foreground" title={directory.error}>
            员工目录暂不可用，暂只显示工号{directory.errorCode === 'directory_unavailable' ? '。' : `：${directory.error}`}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={directory.refresh}>重试</Button>
          {directory.errorCode === 'directory_unavailable'
            && <DirectoryLoginPanel login={login} onBegin={() => void begin()} onCancel={() => void cancel()} />}
        </div>}

        <Table>
          <TableHeader><TableRow>
            <TableHead>人员</TableHead>
            <TableHead>部门</TableHead>
            <TableHead className="w-32">状态</TableHead>
            <TableHead className="w-56">操作</TableHead>
          </TableRow></TableHeader>
          <TableBody className="[&_tr:nth-child(even)]:bg-secondary/60">
            {visible.length === 0 && <TableRow><TableCell colSpan={4} className="text-sm text-muted-foreground">
              {rows.length === 0
                ? '名单暂无人员，点右上角「添加人员」搜索同事或输入工号'
                : query.trim() || filter !== 'all' ? '没有匹配的人员' : '名单暂无人员'}
            </TableCell></TableRow>}
            {visible.map(row => {
              const employee = people.get(row.id)
              const name = nameOf(row.id)
              return <TableRow key={row.id}>
                <TableCell>
                  <div className="flex items-center gap-3">
                    <Avatar className="size-9 bg-muted" aria-hidden>
                      <AvatarFallback className="bg-transparent text-xs font-bold">{initials(employee?.name || row.id)}</AvatarFallback>
                    </Avatar>
                    <div className="min-w-0">
                      {employee?.name?.trim()
                        ? <>
                          <p className="font-medium">{employee.name}</p>
                          <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{row.id}</p>
                        </>
                        : <p className="font-mono text-xs">{row.id}</p>}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{employee?.department?.trim() || '—'}</TableCell>
                <TableCell>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={row.status === 'blocked' ? 'destructive' : 'default'}>{row.status === 'blocked' ? '黑名单' : '白名单'}</Badge>
                    {row.unsaved && <Badge variant="outline">待保存</Badge>}
                  </span>
                </TableCell>
                <TableCell>
                  {row.status === 'blocked'
                    ? <div className="flex flex-wrap items-center gap-1">
                      <Button type="button" variant="outline" size="xs" onClick={() => restore(row.id)}>移回白名单</Button>
                      <Button type="button" variant="ghost" size="xs" className="text-destructive hover:bg-transparent hover:text-destructive"
                        onClick={() => unblock(row.id)} aria-label={`解除拉黑 ${name}`}>解除拉黑</Button>
                    </div>
                    : <div className="flex flex-wrap items-center gap-1">
                      <Button type="button" variant="outline" size="xs" onClick={() => request('block', row)} aria-label={`拉黑 ${name}`}>
                        <Ban data-icon="inline-start" />拉黑
                      </Button>
                      <Button type="button" variant="ghost" size="xs" className="text-destructive hover:bg-transparent hover:text-destructive"
                        onClick={() => request('remove', row)} aria-label={`移除 ${name}`}>
                        <Trash2 data-icon="inline-start" />移除
                      </Button>
                    </div>}
                </TableCell>
              </TableRow>
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>

    <AddPeopleDialog open={adding} onOpenChange={setAdding} draft={draft} operators={operators} update={update}
      searchState={searchState} directoryLogin={directoryLogin} onKnown={directory.remember} />

    <AlertDialog open={pending !== null} onOpenChange={open => { if (!open) setPending(null) }}>
      {pending && <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{pending.mode === 'remove' ? '移除' : '拉黑'} {label(pending.row.id)}？</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div>
              {pending.mode === 'remove'
                ? '移除后该同事回到名单外，只会收到固定提示。'
                : '拉黑后该同事在群聊和私聊里发来的消息都会静默拒收。'}
              将同时清除：
              <ul className="mt-1 list-disc pl-4">
                {pending.dependencies.map(item => <li key={item}>{item}</li>)}
              </ul>
              重新加入白名单不会恢复这些授权。
              {pending.dependencies.some(item => item.includes('工号绑定')) && '后台账号的工号绑定清除后，当前后台没有重新绑定的入口，请确认是否继续。'}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive-solid" onClick={() => {
            setPending(null)
            if (pending.mode === 'block') applyBlock(pending.row.id)
            else applyRemove(pending.row.id)
          }}>{pending.mode === 'remove' ? '确认移除' : '确认拉黑'}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>}
    </AlertDialog>
  </div>
}
