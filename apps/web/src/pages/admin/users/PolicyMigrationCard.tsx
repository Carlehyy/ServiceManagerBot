import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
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

/**
 * 旧名单迁移预览（04 用户配置 · 角色区）：
 * 逐项显式勾选、只增不自动扩大——勾人 → 写入 policy.people（一律游客，记录显式保留）；
 * 建议角色仅作展示参考，迁入后到「人员指派与拉黑」显式指派；
 * 勾拉黑 → 入黑名单并联动清除指派/收件人/绑定；群白/黑名单与存量任务仅预览，
 * 群名单继续由「群接入名单」维护，本策略不改群名单。
 */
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
        toast.warning(`${id} 在黑名单中：请先在「人员指派与拉黑」解除拉黑，再勾选迁移`)
        return
      }
      update(p => assignPersonRole(p, id, migrationApplyRole()))
      toast.success(`已迁入 ${id}（一律游客）——保存后可在「人员指派与拉黑」显式指派角色`)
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

  return <Card className="border-0 bg-transparent shadow-none">
    <CardContent className="space-y-4 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">旧名单迁移预览</h2>
        <Badge variant={view.configured ? 'secondary' : 'warning'}>{view.configured ? '未迁移条目' : '首次保存'}</Badge>
      </div>
      {!view.configured && (
        <Alert variant="warning">
          <AlertDescription>
            尚未保存过访问策略：首次保存前真实 Bot 入口保持静默；保存（哪怕全空）后名单外人员才收到固定提示。
            勾选下方条目可把旧名单迁入策略（人员一律迁为游客，不自动扩大），不勾选即不迁移；后续新入白名单默认游客。
          </AlertDescription>
        </Alert>
      )}
      <p className="text-xs leading-5 text-muted-foreground">
        迁移按条目显式勾选，勾选即写入下方策略草稿（随「保存策略」生效）；建议角色仅作参考，迁入后到「人员指派与拉黑」显式指派。
        群白 / 黑名单继续在「群接入名单」原样维护，本策略不改群名单。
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
          <Label className="text-sm font-bold">群白 / 黑名单（仅预览，原样保留）</Label>
          <div className="space-y-1 text-xs text-muted-foreground">
            <div>白名单（{migration.groups.allowed.length} 个）：{migration.groups.allowed.length ? <span className="font-mono">{migration.groups.allowed.join('、')}</span> : '—'}</div>
            <div>黑名单（{migration.groups.blocked.length} 个）：{migration.groups.blocked.length ? <span className="font-mono">{migration.groups.blocked.join('、')}</span> : '—'}</div>
            <p>继续在「群接入名单」维护，不随本策略迁移或改动。</p>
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

      {migration.note && <Alert><AlertDescription>{migration.note}</AlertDescription></Alert>}
    </CardContent>
  </Card>
}
