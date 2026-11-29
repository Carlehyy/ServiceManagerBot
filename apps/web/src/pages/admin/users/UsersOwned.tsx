import { useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Plus, Trash2 } from 'lucide-react'

/**
 * 本 Tab（04 用户配置）独占编辑的配置键清单（与 pages/admin/OWNERSHIP.md、
 * system/ConfigSection.tsx 的 USERS_OWNED_CONFIG_KEYS 对齐；系统配置表单必须跳过这些键）。
 */
export const USERS_TAB_CONFIG_KEYS = [
  'admins', 'team_members', 'role_policies', 'team_workspace_root',
  'dm_whitelist', 'dm_blacklist',
  'group_whitelist', 'group_blacklist', 'group_ids',
  'group_member_whitelist', 'group_member_blacklist',
  'sender_whitelist', 'sender_blacklist',
  'schedule_allowed', 'watcher_allowed',
] as const

/** GET /api/admin/config 视图在本 Tab 内的收窄类型（共享 lib 不动，本地定义）。 */
export type UsersCfgView = {
  ok?: boolean
  note?: string
  fields?: Record<string, { layer?: string; hotReload?: boolean; description?: string; type?: string }>
  values: Record<string, unknown>
}

/** schema 把两者声明为 string[]；容错读取（脏数据回落空数组，只影响展示不写回）。 */
export function readAccountList(values: Record<string, unknown>, key: string): string[] {
  const v = values[key]
  return Array.isArray(v) ? v.map(x => String(x ?? '').trim()).filter(Boolean) : []
}

function IdRows({ label, hint, values, onChange, placeholder }: {
  label: string
  hint?: string
  values: string[]
  onChange: (v: string[]) => void
  placeholder?: string
}) {
  const setAt = (i: number, v: string) => onChange(values.map((x, idx) => idx === i ? v : x))
  const remove = (i: number) => onChange(values.filter((_, idx) => idx !== i))
  return <div className="space-y-2">
    <Label>{label}</Label>
    {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>账号</TableHead>
          <TableHead className="w-16">操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {values.length === 0 && (
          <TableRow><TableCell colSpan={2} className="text-sm text-muted-foreground">暂无条目</TableCell></TableRow>
        )}
        {values.map((v, i) => (
          <TableRow key={i}>
            <TableCell><Input className="font-mono" placeholder={placeholder} value={v} onChange={e => setAt(i, e.target.value)} /></TableCell>
            <TableCell><Button type="button" variant="outline" size="sm" onClick={() => remove(i)}><Trash2 className="size-4" /></Button></TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    <Button type="button" variant="outline" size="sm" onClick={() => onChange([...values, ''])}><Plus className="size-4" />添加一行</Button>
  </div>
}

const sameList = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b)

/**
 * 命令许可名单（schedule_allowed / watcher_allowed）的兼容编辑入口。
 * schedule_allowed 是旧版权限推导来源，现已弃用：定时任务仅管理员可在后台「定时任务」页管理，
 * 该名单不再授权普通用户使用 /定时。watcher_allowed 语义未变。两者都不参与角色认定。
 * 读写走 GET/PUT /api/admin/config 的 values（payload 顶层只有 values 一个键）。
 */
export function CommandPermitsCard({ cfg, onSaved }: { cfg: UsersCfgView; onSaved: () => void }) {
  const origSchedule = readAccountList(cfg.values, 'schedule_allowed')
  const origWatcher = readAccountList(cfg.values, 'watcher_allowed')
  const [schedule, setSchedule] = useState<string[]>(origSchedule)
  const [watcher, setWatcher] = useState<string[]>(origWatcher)
  const [saving, setSaving] = useState(false)
  const clean = (xs: string[]) => xs.map(x => x.trim()).filter(Boolean)
  const dirty = !sameList(clean(schedule), origSchedule) || !sameList(clean(watcher), origWatcher)

  const save = async () => {
    setSaving(true)
    try {
      const r = await botApi<any>('PUT', '/config', {
        values: { schedule_allowed: clean(schedule), watcher_allowed: clean(watcher) },
      })
      toast.success(r.message || '命令许可名单已保存')
      if (r.restartRequired) toast.warning('含需重启字段：' + (r.restartKeys || []).join(', '))
      onSaved()
    } catch (e: any) { toast.error(e.message) }
    finally { setSaving(false) }
  }

  return <Card className="border-0 bg-transparent shadow-none">
    <CardContent className="space-y-5 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">命令许可名单</h3>
        <Badge variant="secondary">不参与角色认定</Badge>
        <Badge variant="warning">schedule_allowed 已弃用</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        <code>schedule_allowed</code> 是旧版权限推导来源，已弃用：定时任务改为仅管理员在「定时任务」页创建和管理，该名单不再授权普通用户使用 <code>/定时</code>。
        <code>watcher_allowed</code> 仍按原语义控制 <code>/监听</code>；两个名单都不参与角色认定。
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        <IdRows label="schedule_allowed（已弃用）" hint="旧版权限推导来源；/定时 仅管理员可用，本名单不再授权普通用户创建定时任务" values={schedule} onChange={setSchedule} placeholder="工号" />
        <IdRows label="watcher_allowed（/监听）" hint="允许创建/管理监听规则的工号" values={watcher} onChange={setWatcher} placeholder="工号" />
      </div>
      <div className="flex justify-end">
        <Button onClick={save} disabled={!dirty || saving}>保存命令许可</Button>
      </div>
    </CardContent>
  </Card>
}

/**
 * sender_whitelist / sender_blacklist 只读弃用块：schema 已标明运行时不再作为收消息名单
 * （eabot_config/config.schema.json L73-L84），因此本 Tab 不提供编辑器；此处仅在名单非空时
 * 展示存量条目并提示迁到 dm_* / group_member_*。绝不向后端写这两个键。
 */
export function DeprecatedSenderListsCard({ cfg }: { cfg: UsersCfgView }) {
  const white = readAccountList(cfg.values, 'sender_whitelist')
  const black = readAccountList(cfg.values, 'sender_blacklist')
  if (!white.length && !black.length) return null
  const Chips = ({ items }: { items: string[] }) => <div className="flex flex-wrap gap-1">
    {items.map((x, i) => <Badge key={i} variant="outline" className="font-mono text-xs">{x}</Badge>)}
  </div>
  return <Card>
    <CardContent className="py-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">旧版全局名单（已弃用，只读）</h3>
        <Badge variant="warning">已弃用</Badge>
      </div>
      <Alert variant="warning">
        <AlertDescription>
          <code>sender_whitelist</code> / <code>sender_blacklist</code> 已弃用且只读，不再参与消息接入；请迁移到私聊或群成员名单。
        </AlertDescription>
      </Alert>
      {white.length > 0 && <div className="space-y-1"><Label className="text-xs text-muted-foreground">sender_whitelist（{white.length} 条）</Label><Chips items={white} /></div>}
      {black.length > 0 && <div className="space-y-1"><Label className="text-xs text-muted-foreground">sender_blacklist（{black.length} 条）</Label><Chips items={black} /></div>}
    </CardContent>
  </Card>
}
