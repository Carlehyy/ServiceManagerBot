import { AccountAvatar } from '@/components/account-avatar'
import { KeyRound, Pause, Play } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { accountLabel, isReservedAccount, managedAccounts, type PlatformAccount } from './platformUsersApi'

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

export function filterAccounts(users: readonly PlatformAccount[], query: string) {
  const term = query.trim().toLowerCase()
  return managedAccounts(users).filter(user => !term ||
    [user.username, user.name, user.email].some(value => value?.toLowerCase().includes(term)))
}

/**
 * 用户管理的账号列表：管理员添加的普通成员。保留账号 admin 不占一行；
 * 「管理员」标记只在旧数据里已有 admin 角色的账号上出现（创建接口已不再出管理员）。
 */
export function PlatformUsersTable({ users, currentUsername = '', pending = null, onReset, onToggleEnabled }: {
  users: readonly PlatformAccount[]
  currentUsername?: string
  pending?: AccountActionPending | null
  onReset: (account: PlatformAccount) => void
  onToggleEnabled: (account: PlatformAccount) => void
}) {
  const locked = pending !== null
  return <Table className="account-list">
    <TableCaption className="sr-only">平台登录账号列表</TableCaption>
    <TableHeader><TableRow>
      <TableHead>工号</TableHead>
      <TableHead>姓名</TableHead>
      <TableHead>邮箱</TableHead>
      <TableHead>状态</TableHead>
      <TableHead>密码状态</TableHead>
      <TableHead className="w-60 text-right">操作</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {managedAccounts(users).map(account => {
        const label = accountLabel(account)
        const actions = accountActions(account, currentUsername)
        return <TableRow key={account.id} data-account-id={account.id}>
          <TableCell className="font-mono text-xs font-medium">{account.username}</TableCell>
          <TableCell className="max-w-44 whitespace-normal break-words">
            <div className="flex flex-wrap items-center gap-1.5">
              <AccountAvatar name={account.name || account.username} avatarRef={account.avatarRef} size="sm" />
              <span>{account.name || '—'}</span>
              {account.role === 'admin' && <Badge variant="outline">管理员</Badge>}
              {actions === 'self' && <Badge variant="outline">当前账号</Badge>}
            </div>
          </TableCell>
          <TableCell className="max-w-64 whitespace-normal break-all text-muted-foreground">{account.email || '—'}</TableCell>
          {/* 已启用与密码正常都是逐行重复的事实状态；颜色只留给停用和待修改密码。 */}
          <TableCell><Badge variant={account.enabled ? 'outline' : 'destructive-light'}>{account.enabled ? '已启用' : '已停用'}</Badge></TableCell>
          <TableCell><span className="text-xs text-muted-foreground lg:hidden">密码 </span><Badge variant={account.mustChangePassword ? 'warning-light' : 'outline'}>{account.mustChangePassword ? '待修改密码' : '正常'}</Badge></TableCell>
          <TableCell className="text-right">
            {actions !== 'open'
              ? <span className="text-xs text-muted-foreground"
                title={actions === 'reserved' ? '保留账号：不在此页重置或停用' : '当前登录账号：请经账户菜单的「修改密码」维护自己的密码'}>
                {actions === 'reserved' ? '保留账号' : '—'}
              </span>
              : <span className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" disabled={locked} aria-label={`重置密码：${label}`} onClick={() => onReset(account)}>
                  <KeyRound data-icon="inline-start" />重置密码
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={locked} aria-label={`${account.enabled ? '停用' : '启用'}：${label}`}
                  className={account.enabled ? 'text-destructive hover:text-destructive' : undefined}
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
