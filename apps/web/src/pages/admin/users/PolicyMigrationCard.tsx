import { ChevronDown } from 'lucide-react'
import { toast } from 'sonner'
import { ADMIN_PERMISSION_HASHES } from '@/lib/router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  GUEST_ROLE_ID,
  assignPersonRole,
  blockPerson,
  migrationApplyRole,
  normId,
  removePerson,
  unblockPerson,
} from './policyFlow'
import type { PolicyDraftProps } from './PolicyEditor'

/** 人员逐项迁入为游客；拉黑同时撤销关联授权。群名单和存量任务仅预览。 */
export function PolicyMigrationCard({ draft, view, update }: PolicyDraftProps) {
  const migration = view.migration
  const hasContent = migration.people.length > 0
    || migration.blocked.length > 0
    || migration.groups.allowed.length > 0
    || migration.groups.blocked.length > 0
    || migration.tasks.length > 0
  if (view.configured && !hasContent) return null

  const personChecked = (id: string): boolean => Boolean(draft.people[id])
  const togglePerson = (id: string, on: boolean) => {
    if (on) {
      if (draft.blocked.some(x => normId(x) === normId(id))) {
        toast.warning(`${id} 在黑名单中，请先在上方解除拉黑再勾选迁移`)
        return
      }
      update(p => assignPersonRole(p, id, migrationApplyRole()))
      toast.success(`已将 ${id} 以游客加入草稿，保存后可重新指派角色`)
    } else {
      const current = draft.people[id]
      if (current === undefined) return
      if (current === GUEST_ROLE_ID) {
        update(p => removePerson(p, id))
        toast.message(`已取消迁入 ${id}（其游客记录一并移除）`)
      } else {
        toast.message(`${id} 已显式指派角色（${current}），取消勾选不会自动移除`)
      }
    }
  }
  const blockedChecked = (id: string): boolean => draft.blocked.some(x => normId(x) === normId(id))
  const toggleBlocked = (id: string, on: boolean) => {
    if (on) {
      update(p => blockPerson(p, id))
      toast.warning(`已迁入拉黑 ${id}，并清除其角色指派 / 角色收件人引用 / 后台账号绑定（若存在）`)
    } else {
      update(p => unblockPerson(p, id))
      toast.message(`已取消拉黑 ${id}`)
    }
  }

  return <details className="group rounded-lg border bg-card">
    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 rounded-lg px-4 py-3.5 text-sm font-bold focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
      <ChevronDown className="size-4 -rotate-90 transition-transform group-open:rotate-0" aria-hidden />
      旧名单迁移预览
      {!view.configured && <Badge variant="warning">保存前核对旧黑名单</Badge>}
    </summary>
    <div className="space-y-4 border-t p-4">
      {!view.configured && (
        <Alert variant="warning">
          <AlertDescription>目前没有生效的权限策略，机器人入口保持静默。旧黑名单可能已预填在草稿中，请核对要保留的条目；草稿中的拉黑要保存后才生效。</AlertDescription>
        </Alert>
      )}
      <p className="text-sm leading-6 text-muted-foreground">
        勾选条目会更新人员名单草稿，点击「保存权限策略」后生效。旧白名单人员一律以游客迁入；建议角色不自动授予，保存后可在上方白名单中指派。
      </p>

      <div className="space-y-2">
        <Label className="text-sm font-bold">人员（旧名单 → 一律迁为游客）</Label>
        {migration.people.length === 0 ? (
          <p className="text-xs text-muted-foreground">没有可迁移的人员条目。</p>
        ) : <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-12">迁入</TableHead>
              <TableHead>工号</TableHead>
              <TableHead>来源</TableHead>
              <TableHead className="w-56">建议角色（仅参考）</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {migration.people.map(person => <TableRow key={person.id}>
              <TableCell>
                <Checkbox
                  checked={personChecked(person.id)}
                  onCheckedChange={checked => togglePerson(person.id, checked === true)}
                  aria-label={`迁入 ${person.id}`}
                />
              </TableCell>
              <TableCell className="font-mono text-xs">{person.id}</TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {person.sources.length > 0
                    ? person.sources.map(source => <Badge key={source} variant="outline" className="font-mono text-[10px]">{source}</Badge>)
                    : <span className="text-xs text-muted-foreground">—</span>}
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  <Badge variant="secondary">迁入后：游客</Badge>
                  {person.suggestedRole && person.suggestedRole !== GUEST_ROLE_ID && (
                    <span className="text-muted-foreground">建议 {person.suggestedRole}（待显式指派）</span>
                  )}
                </div>
              </TableCell>
            </TableRow>)}
          </TableBody>
        </Table>}
      </div>

      <div className="space-y-2">
        <Label className="text-sm font-bold">拉黑（旧黑名单）</Label>
        {migration.blocked.length === 0 ? (
          <p className="text-xs text-muted-foreground">没有可迁移的拉黑条目。</p>
        ) : <div className="flex flex-wrap gap-x-5 gap-y-2">
          {migration.blocked.map(id => <label key={id} className="flex items-center gap-2 text-sm">
            <Checkbox checked={blockedChecked(id)} onCheckedChange={checked => toggleBlocked(id, checked === true)} aria-label={`迁入拉黑 ${id}`} />
            <span className="font-mono text-xs">{id}</span>
          </label>)}
        </div>}
        <p className="text-xs text-muted-foreground">勾选拉黑会同时清掉该工号的角色指派、角色收件人引用与后台账号绑定。</p>
      </div>

      {(migration.groups.allowed.length > 0 || migration.groups.blocked.length > 0) && (
        <div className="space-y-2">
          <Label className="text-sm font-bold">群白名单与黑名单（仅预览）</Label>
          <div className="space-y-1 text-xs text-muted-foreground">
            <div>白名单（{migration.groups.allowed.length} 个）：{migration.groups.allowed.length ? <span className="font-mono">{migration.groups.allowed.join('、')}</span> : '—'}</div>
            <div>黑名单（{migration.groups.blocked.length} 个）：{migration.groups.blocked.length ? <span className="font-mono">{migration.groups.blocked.join('、')}</span> : '—'}</div>
            <p>群接入在<a href={ADMIN_PERMISSION_HASHES.people} className="mx-1 font-medium underline underline-offset-3">用户配置</a>的「启用群列表」中单独维护，不随权限策略迁移。</p>
          </div>
        </div>
      )}

      {migration.tasks.length > 0 && (
        <div className="space-y-2">
          <Label className="text-sm font-bold">存量定时任务（仅预览）</Label>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>任务</TableHead>
                <TableHead>标题</TableHead>
                <TableHead>原因</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {migration.tasks.map(task => <TableRow key={task.id}>
                <TableCell className="font-mono text-xs">{task.id}</TableCell>
                <TableCell className="text-xs">{task.label || '—'}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{task.reason || '—'}</TableCell>
              </TableRow>)}
            </TableBody>
          </Table>
        </div>
      )}

    </div>
  </details>
}
