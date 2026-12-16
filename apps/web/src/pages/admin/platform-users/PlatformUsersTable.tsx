import { KeyRound, Pause, Play } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { accountLabel, isReservedAccount, type PlatformAccount } from './platformUsersApi'

export type AccountActionKind = 'reset' | 'disable' | 'enable'

/** 正在提交的行内操作：进行中禁用所有行的操作入口，防止过渡期重复提交。 */
export interface AccountActionPending {
  kind: AccountActionKind
  id: number
}

/** 行内操作是否对某个账号开放：保留账号与当前登录账号都不在此页重置或停用。 */
export function accountActions(account: Pick<PlatformAccount, 'username'>, currentUsername: string): 'reserved' | 'self' | 'open' {
  if (isReservedAccount(account)) return 'reserved'
  if (currentUsername && account.username === currentUsername) return 'self'
  return 'open'
}

export function PlatformUsersTable({ users, currentUsername = '', pending = null, onReset, onToggleEnabled }: {
  users: readonly PlatformAccount[]
  currentUsername?: string
  pending?: AccountActionPending | null
  onReset: (account: PlatformAccount) => void
  onToggleEnabled: (account: PlatformAccount) => void
}) {
  const locked = pending !== null
  return <Table className="min-w-[880px]">
    <TableCaption className="sr-only">平台登录账号列表</TableCaption>
    <TableHeader><TableRow>
      <TableHead>工号</TableHead>
      <TableHead>姓名</TableHead>
      <TableHead>邮箱</TableHead>
      <TableHead>角色</TableHead>
      <TableHead>状态</TableHead>
      <TableHead>密码状态</TableHead>
      <TableHead className="w-60 text-right">操作</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {users.map(account => {
        const label = accountLabel(account)
        const actions = accountActions(account, currentUsername)
        return <TableRow key={account.id} data-account-id={account.id}>
          <TableCell className="font-mono text-xs font-medium">{account.username}</TableCell>
          <TableCell className="max-w-44 whitespace-normal break-words">
            {account.name || '—'}
            {actions === 'self' && <Badge variant="outline" className="ml-2">当前账号</Badge>}
          </TableCell>
          <TableCell className="max-w-64 whitespace-normal break-all text-muted-foreground">{account.email || '—'}</TableCell>
          <TableCell><Badge variant={account.role === 'admin' ? 'info' : 'secondary'}>{account.role === 'admin' ? '管理员' : '普通成员'}</Badge></TableCell>
          <TableCell><Badge variant={account.enabled ? 'default' : 'destructive'}>{account.enabled ? '已启用' : '已停用'}</Badge></TableCell>
          <TableCell><Badge variant={account.mustChangePassword ? 'warning' : 'outline'}>{account.mustChangePassword ? '待修改密码' : '正常'}</Badge></TableCell>
          <TableCell className="text-right">
            {actions !== 'open'
              ? <span className="text-xs text-muted-foreground"
                title={actions === 'reserved' ? '保留账号：不在此页重置或停用' : '当前登录账号：请经顶栏账户菜单的「修改密码」维护自己的密码'}>
                {actions === 'reserved' ? '保留账号' : '—'}
              </span>
              : <span className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="sm" disabled={locked} aria-label={`重置密码：${label}`} onClick={() => onReset(account)}>
                  <KeyRound data-icon="inline-start" />重置密码
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={locked} aria-label={`${account.enabled ? '停用' : '启用'}：${label}`}
                  className={account.enabled ? 'border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive' : undefined}
                  onClick={() => onToggleEnabled(account)}>
                  {account.enabled ? <Pause data-icon="inline-start" /> : <Play data-icon="inline-start" />}{account.enabled ? '停用' : '启用'}
                </Button>
              </span>}
          </TableCell>
        </TableRow>
      })}
    </TableBody>
  </Table>
}
