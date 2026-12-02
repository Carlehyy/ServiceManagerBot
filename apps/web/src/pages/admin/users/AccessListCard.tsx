import { useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { ADMIN_PERMISSION_HASHES } from '@/lib/router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Plus, Trash2 } from 'lucide-react'

/** 从原 ConfigPage 拆出的接入名单块；现收敛为「用户配置 · 群接入名单」小节（私聊人员白/黑名单已并入访问策略 policy.people/blocked）。 */

function listToText(v: any): string {
  return (Array.isArray(v) ? v : []).map((x: any) => String(x ?? '').trim()).filter(Boolean).join('\n')
}
function textToList(s: string): string[] {
  return s.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
}
function norm(s: string): string {
  return s.trim().toLowerCase()
}
function listConflicts(white: string[], black: string[]): string[] {
  const w = new Set(white.map(norm).filter(Boolean))
  const seen = new Set<string>()
  const out: string[] = []
  for (const x of black) {
    const n = norm(x)
    if (n && w.has(n) && !seen.has(n)) { seen.add(n); out.push(n) }
  }
  return out
}
type MemberRow = { groupId: string; account: string; side: 'white' | 'black' }
function mapToRows(whiteMap: any, blackMap: any): MemberRow[] {
  const w = (whiteMap && typeof whiteMap === 'object' && !Array.isArray(whiteMap)) ? whiteMap : {}
  const b = (blackMap && typeof blackMap === 'object' && !Array.isArray(blackMap)) ? blackMap : {}
  const out: MemberRow[] = []
  for (const [id, list] of Object.entries(w)) {
    for (const a of (Array.isArray(list) ? list : [])) {
      const account = String(a ?? '').trim()
      if (account) out.push({ groupId: id, account, side: 'white' })
    }
  }
  for (const [id, list] of Object.entries(b)) {
    for (const a of (Array.isArray(list) ? list : [])) {
      const account = String(a ?? '').trim()
      if (account) out.push({ groupId: id, account, side: 'black' })
    }
  }
  return out
}
function rowsToMaps(rows: MemberRow[]): { white: Record<string, string[]>; black: Record<string, string[]>; errors: string[] } {
  const white: Record<string, string[]> = {}
  const black: Record<string, string[]> = {}
  const errors: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const gid = r.groupId.trim()
    const account = r.account.trim()
    if (!gid && !account) continue
    if (!gid) { errors.push('有成员名单未填写群 ID'); continue }
    if (!account) { errors.push(`群 ${gid} 有成员未填写工号`); continue }
    const key = `${norm(gid)}|${norm(account)}|${r.side}`
    if (seen.has(key)) { errors.push(`群 ${gid} 的${r.side === 'white' ? '白' : '黑'}名单重复填写 ${account}`); continue }
    seen.add(key)
    const target = r.side === 'white' ? white : black
    ;(target[gid] ??= []).push(account)
  }
  return { white, black, errors }
}

function IdTable({ label, hint, values, onChange, placeholder }: { label: string; hint?: string; values: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const setAt = (i: number, v: string) => onChange(values.map((x, idx) => idx === i ? v : x))
  const remove = (i: number) => onChange(values.filter((_, idx) => idx !== i))
  return <div className="space-y-2">
    <Label>{label}</Label>
    {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>条目</TableHead>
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

/** 由名单值拼成的 key：值变化时强制重建 AccessControlCard（沿用原实现）。私聊人员白/黑名单已并入访问策略（policy.people/blocked），本卡只管群。 */
export function accessListKey(values: Record<string, any>): string {
  return [
    listToText(values.group_whitelist), listToText(values.group_blacklist),
    listToText(values.group_ids),
    JSON.stringify(values.group_member_whitelist || {}),
    JSON.stringify(values.group_member_blacklist || {}),
  ].join('|')
}

/** 按来源维护：群与群内人员。私聊人员白/黑名单已并入「角色与策略」（policy.people / policy.blocked），本卡不再提供旧键编辑入口。 */
export function AccessControlCard({ cfg, onSaved }: { cfg: Cfg; onSaved: () => Promise<void> }) {
  const [gW, setGW] = useState(() => textToList(listToText(cfg.values.group_whitelist)))
  const [gB, setGB] = useState(() => textToList(listToText(cfg.values.group_blacklist)))
  const [legacy, setLegacy] = useState(() => textToList(listToText(cfg.values.group_ids)))
  const [rows, setRows] = useState<MemberRow[]>(() => mapToRows(cfg.values.group_member_whitelist, cfg.values.group_member_blacklist))
  const [saving, setSaving] = useState(false)

  const orig = {
    gW: textToList(listToText(cfg.values.group_whitelist)),
    gB: textToList(listToText(cfg.values.group_blacklist)),
    legacy: textToList(listToText(cfg.values.group_ids)),
    rows: JSON.stringify(mapToRows(cfg.values.group_member_whitelist, cfg.values.group_member_blacklist)),
  }
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b)
  const dirty = !same(gW, orig.gW) || !same(gB, orig.gB)
    || !same(legacy, orig.legacy) || JSON.stringify(rows) !== orig.rows

  const maps = rowsToMaps(rows)
  const conflicts: string[] = []
  for (const id of listConflicts(gW, gB)) conflicts.push(`群名单同时包含 ${id}`)
  for (const id of listConflicts(gW.concat(legacy), gB)) {
    const msg = `群名单同时包含 ${id}`
    if (!conflicts.includes(msg)) conflicts.push(msg)
  }
  const byGroup: Record<string, { white: string[]; black: string[] }> = {}
  for (const r of rows) {
    if (!r.groupId.trim() || !r.account.trim()) continue
    const g = (byGroup[r.groupId.trim()] ??= { white: [], black: [] })
    g[r.side].push(r.account)
  }
  for (const [gid, lists] of Object.entries(byGroup)) {
    for (const id of listConflicts(lists.white, lists.black)) {
      conflicts.push(`群 ${gid} 的成员名单同时包含 ${id}`)
    }
  }
  conflicts.push(...maps.errors)
  const groupAllowEmpty = gW.length === 0 && legacy.length === 0

  const save = async () => {
    if (conflicts.length) { toast.error(conflicts[0]); return }
    setSaving(true)
    try {
      const values = {
        group_whitelist: gW.map(x => x.trim()).filter(Boolean),
        group_blacklist: gB.map(x => x.trim()).filter(Boolean),
        group_ids: legacy.map(x => x.trim()).filter(Boolean),
        group_member_whitelist: maps.white,
        group_member_blacklist: maps.black,
      }
      await botApi('PUT', '/config', { values })
      setGW(values.group_whitelist)
      setGB(values.group_blacklist)
      setLegacy(values.group_ids)
      setRows(mapToRows(maps.white, maps.black))
      toast.success('群名单已保存')
      await onSaved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '群名单保存失败')
    } finally {
      setSaving(false)
    }
  }

  const updateRow = (i: number, patch: Partial<MemberRow>) => {
    setRows(rs => rs.map((r, idx) => idx === i ? { ...r, ...patch } : r))
  }

  return <Card className="gap-0">
    <CardContent className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold">群名单</h2>
            {dirty && <Badge variant="info">群名单未保存</Badge>}
          </div>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">只配置哪些群和群成员可以通过群门禁，与人员、角色和推送权限分开保存。</p>
        </div>
        <Button type="button" size="sm" onClick={() => void save()} disabled={!dirty || saving || conflicts.length > 0}>
          {saving ? '保存中…' : '保存群名单'}
        </Button>
      </div>

      <div inert={saving} className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-bold">1. 群白名单与黑名单</h3>
        {groupAllowEmpty && (
          <Alert variant="warning">
            <AlertDescription>{dirty ? '按当前草稿，所有群都保持静默。' : '未登记开放群，所有群都保持静默。'}私聊不受此处影响。</AlertDescription>
          </Alert>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <IdTable label="群白名单（群 ID）" hint="只允许登记的群通过；包含下方旧字段中的群。" values={gW} onChange={setGW} placeholder="群 ID" />
          <IdTable label="群黑名单（群 ID）" hint="命中则静默，优先于群白名单。" values={gB} onChange={setGB} placeholder="群 ID" />
        </div>
        <details className="rounded-md border p-3">
          <summary className="cursor-pointer text-sm font-medium">兼容旧字段 group_ids（与群白名单取并集，可留空）</summary>
          <div className="mt-3">
            <IdTable label="group_ids" hint="历史字段，与群白名单合并生效" values={legacy} onChange={setLegacy} placeholder="群 ID" />
          </div>
        </details>
      </div>

      <div inert={saving} className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-bold">2. 群内人员名单</h3>
        <p className="text-sm leading-6 text-muted-foreground">只对已开放的群生效。某群设置了成员白名单，就只允许名单内成员通过这一关；未设置则不作这层限制。成员黑名单优先。</p>
        <p className="text-sm leading-6 text-muted-foreground">群内人员名单只加限制，不授予权限。通过群门禁后，仍按<a href={ADMIN_PERMISSION_HASHES.people} className="mx-1 font-medium underline underline-offset-3">人员与角色</a>中的全局人员名单判断。</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>群 ID</TableHead>
              <TableHead>工号</TableHead>
              <TableHead className="w-28">名单</TableHead>
              <TableHead className="w-16">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow><TableCell colSpan={4} className="text-sm text-muted-foreground">暂无条目</TableCell></TableRow>
            )}
            {rows.map((r, i) => (
              <TableRow key={i}>
                <TableCell><Input className="font-mono" placeholder="群 ID" value={r.groupId} onChange={e => updateRow(i, { groupId: e.target.value })} /></TableCell>
                <TableCell><Input className="font-mono" placeholder="工号" value={r.account} onChange={e => updateRow(i, { account: e.target.value })} /></TableCell>
                <TableCell>
                  <select className="h-8 w-full rounded-full border border-input bg-card px-2 text-sm" value={r.side} onChange={e => updateRow(i, { side: e.target.value as 'white' | 'black' })}>
                    <option value="white">白名单</option>
                    <option value="black">黑名单</option>
                  </select>
                </TableCell>
                <TableCell><Button type="button" variant="outline" size="sm" onClick={() => setRows(rs => rs.filter((_, idx) => idx !== i))}><Trash2 className="size-4" /></Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <Button type="button" variant="outline" size="sm" onClick={() => setRows(rs => [...rs, { groupId: '', account: '', side: 'white' }])}><Plus className="size-4" />添加一行</Button>
      </div>

      {conflicts.length > 0 && (
        <Alert>
          <AlertDescription>
            {conflicts.map((c, i) => <div key={i}>{c}</div>)}
          </AlertDescription>
        </Alert>
      )}
    </CardContent>
  </Card>
}
