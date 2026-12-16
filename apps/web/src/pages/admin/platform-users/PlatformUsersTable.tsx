import { KeyRound } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { PlatformAccount } from './platformUsersApi'
import { accountLabel } from './ResetPlatformUserPasswordDialog'

export function PlatformUsersTable({ users, resettingId, onReset }: {
  users: readonly PlatformAccount[]
  resettingId: number | null
  onReset: (account: PlatformAccount) => void
}) {
  return <Table className="min-w-[760px]">
    <TableCaption className="sr-only">平台登录账号列表</TableCaption>
    <TableHeader><TableRow>
      <TableHead>工号</TableHead>
      <TableHead>姓名</TableHead>
      <TableHead>邮箱</TableHead>
      <TableHead>角色</TableHead>
      <TableHead>密码状态</TableHead>
      <TableHead className="w-36 text-right">操作</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {users.map(account => <TableRow key={account.id}>
        <TableCell className="font-mono text-xs font-medium">{account.username}</TableCell>
        <TableCell className="max-w-40 whitespace-normal break-words">{account.name || '—'}</TableCell>
        <TableCell className="max-w-64 whitespace-normal break-all text-muted-foreground">{account.email || '—'}</TableCell>
        {/* 角色与“正常”都是事实和预期中的状态，用中性轮廓徽章；只有待修改密码需要提醒。 */}
        <TableCell><Badge variant="outline">{account.role === 'admin' ? '管理员' : '普通用户'}</Badge></TableCell>
        <TableCell><Badge variant={account.mustChangePassword ? 'warning-light' : 'outline'}>{account.mustChangePassword ? '待修改密码' : '正常'}</Badge></TableCell>
        <TableCell className="text-right">
          {account.role === 'admin'
            ? <span className="text-xs text-muted-foreground" aria-label="管理员账号不提供重置操作">—</span>
            : <Button type="button" variant="ghost" size="sm" disabled={resettingId !== null}
              aria-label={`重置密码：${accountLabel(account)}`} onClick={() => onReset(account)}>
              <KeyRound data-icon="inline-start" />重置密码
            </Button>}
        </TableCell>
      </TableRow>)}
    </TableBody>
  </Table>
}
