import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Plus, Trash2 } from 'lucide-react'

type FieldMeta = { layer: string; hotReload: boolean; description: string; type?: string }
type Cfg = {
  note: string
  fields: Record<string, FieldMeta>
  values: Record<string, any>
  files?: { localPresent?: boolean; secretsPresent?: boolean }
}

function LayerBadge({ meta }: { meta: FieldMeta }) {
  if (meta.layer === 'L0' || !meta.hotReload) {
    return <Badge variant="destructive">L0 需重启</Badge>
  }
  return <Badge variant="secondary">{meta.layer} · 约5秒热加载</Badge>
}

function ValueEditor({ k, value, meta, onChange }: { k: string; value: any; meta: FieldMeta; onChange: (v: any) => void }) {
  if (value && typeof value === 'object' && value.secret) {
    return <span className="text-sm text-muted-foreground">{value.configured ? '已配置（不回显）' : '未配置'}</span>
  }
  if (meta.type === 'boolean' || typeof value === 'boolean') {
    return <input type="checkbox" checked={!!value} onChange={e => onChange(e.target.checked)} />
  }
  if (meta.type === 'object' || meta.type === 'array' || (value !== null && typeof value === 'object')) {
    return <Textarea className="font-mono text-xs min-h-24" value={JSON.stringify(value ?? (meta.type === 'array' ? [] : {}), null, 2)}
      onChange={e => {
        try { onChange(JSON.parse(e.target.value)) } catch { /* 编辑中允许暂不合法，失焦再校验由保存统一处理 */ }
      }}
      onBlur={e => {
        try { onChange(JSON.parse(e.target.value)) } catch { toast.error(`${k} 不是合法 JSON`) }
      }} />
  }
  if (meta.type === 'integer' || meta.type === 'number' || typeof value === 'number') {
    return <Input type="number" value={value ?? ''} onChange={e => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
  }
  return <Input value={value ?? ''} onChange={e => onChange(e.target.value)} />
}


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

const ACL_FIELD_KEYS = new Set([
  'sender_whitelist', 'sender_blacklist',
  'dm_whitelist', 'dm_blacklist',
  'group_whitelist', 'group_blacklist', 'group_ids',
  'group_member_whitelist', 'group_member_blacklist',
])

/** 按来源维护：私聊人员、群、群内人员。同一来源同一对象不可同时在白名单和黑名单。 */
function AccessControlCard({ cfg, onSaved }: { cfg: Cfg; onSaved: () => void }) {
  const [dmW, setDmW] = useState(listToText(cfg.values.dm_whitelist).split('\n').filter(Boolean))
  const [dmB, setDmB] = useState(() => textToList(listToText(cfg.values.dm_blacklist)))
  const [gW, setGW] = useState(() => textToList(listToText(cfg.values.group_whitelist)))
  const [gB, setGB] = useState(() => textToList(listToText(cfg.values.group_blacklist)))
  const [legacy, setLegacy] = useState(() => textToList(listToText(cfg.values.group_ids)))
  const [rows, setRows] = useState<MemberRow[]>(() => mapToRows(cfg.values.group_member_whitelist, cfg.values.group_member_blacklist))
  const [saving, setSaving] = useState(false)

  const orig = {
    dmW: textToList(listToText(cfg.values.dm_whitelist)),
    dmB: textToList(listToText(cfg.values.dm_blacklist)),
    gW: textToList(listToText(cfg.values.group_whitelist)),
    gB: textToList(listToText(cfg.values.group_blacklist)),
    legacy: textToList(listToText(cfg.values.group_ids)),
    rows: JSON.stringify(mapToRows(cfg.values.group_member_whitelist, cfg.values.group_member_blacklist)),
  }
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b)
  const dirty = !same(dmW, orig.dmW) || !same(dmB, orig.dmB) || !same(gW, orig.gW) || !same(gB, orig.gB)
    || !same(legacy, orig.legacy) || JSON.stringify(rows) !== orig.rows

  const maps = rowsToMaps(rows)
  const conflicts: string[] = []
  for (const id of listConflicts(dmW, dmB)) conflicts.push(`私聊名单同时包含 ${id}`)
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
      const r = await botApi<any>('PUT', '/config', {
        values: {
          dm_whitelist: dmW.map(x => x.trim()).filter(Boolean),
          dm_blacklist: dmB.map(x => x.trim()).filter(Boolean),
          group_whitelist: gW.map(x => x.trim()).filter(Boolean),
          group_blacklist: gB.map(x => x.trim()).filter(Boolean),
          group_ids: legacy.map(x => x.trim()).filter(Boolean),
          group_member_whitelist: maps.white,
          group_member_blacklist: maps.black,
        },
      })
      toast.success(r.message || '名单已保存')
      onSaved()
    } catch (e: any) { toast.error(e.message) }
    finally { setSaving(false) }
  }

  const updateRow = (i: number, patch: Partial<MemberRow>) => {
    setRows(rs => rs.map((r, idx) => idx === i ? { ...r, ...patch } : r))
  }

  return <Card>
    <CardContent className="py-4 space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">按来源的收消息名单</h2>
        <Badge variant="secondary">L1 · 约5秒热加载</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        私聊、群、某个群里的成员分开控制，互不影响：群权限不等于私聊权限。管理员（admin_acct）始终可以对话。
        同一来源的同一对象不能同时出现在白名单和黑名单，保存会被拒绝。运行时若有脏数据，黑名单优先。
      </p>

      <div className="space-y-2">
        <h3 className="font-medium">私聊人员</h3>
        <p className="text-xs text-muted-foreground">
          白名单为空时，除黑名单外都允许私聊。白名单非空时只回复名单中的工号。黑名单命中则回复「没有权限」，不贴「收到」，也不写入可写会话。
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <IdTable label="私聊白名单（工号）" hint="为空则除黑名单外都允许" values={dmW} onChange={setDmW} placeholder="工号" />
          <IdTable label="私聊黑名单（工号）" hint="命中则回复「没有权限」" values={dmB} onChange={setDmB} placeholder="工号" />
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="font-medium">群白名单 / 黑名单</h3>
        {groupAllowEmpty && (
          <Alert>
            <AlertDescription>
              当前群白名单（含兼容字段 group_ids）为空：所有群都将静默不回，包括「没有权限」也不会发送。上线前请先登记服务经理相关群。私聊不受此条影响。
            </AlertDescription>
          </Alert>
        )}
        <p className="text-xs text-muted-foreground">
          必须把群登记到白名单（或兼容字段 group_ids）后才会响应。空名单 = 所有群都不回。未登记或被拉黑的群保持静默。
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <IdTable label="群白名单（群 ID）" hint="为空则所有群都不回" values={gW} onChange={setGW} placeholder="群 ID" />
          <IdTable label="群黑名单（群 ID）" hint="命中则该群静默" values={gB} onChange={setGB} placeholder="群 ID" />
        </div>
        <details className="rounded-md border p-3">
          <summary className="cursor-pointer text-sm font-medium">兼容旧字段 group_ids（与群白名单取并集，可留空）</summary>
          <div className="mt-3">
            <IdTable label="group_ids" hint="历史字段，与群白名单合并生效" values={legacy} onChange={setLegacy} placeholder="群 ID" />
          </div>
        </details>
      </div>

      <div className="space-y-2">
        <h3 className="font-medium">群内人员名单</h3>
        <p className="text-xs text-muted-foreground">
          只对已允许的群生效。某群的成员白名单为空时，该群内除黑名单外都允许。成员被拒绝时回复「没有权限」（引用原消息），不写入可写会话。
        </p>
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
                  <select className="h-8 w-full rounded-md border bg-background px-2 text-sm" value={r.side} onChange={e => updateRow(i, { side: e.target.value as 'white' | 'black' })}>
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
      <div className="flex justify-end">
        <Button onClick={save} disabled={!dirty || saving || conflicts.length > 0}>保存名单</Button>
      </div>
    </CardContent>
  </Card>
}

export function BotConfigPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [draft, setDraft] = useState<Record<string, any>>({})
  const [q, setQ] = useState('')
  const [l2, setL2] = useState<{ path: string; size: number }[]>([])
  const [l2path, setL2path] = useState('')
  const [l2content, setL2content] = useState('')
  const load = () => botApi<Cfg>('GET', '/config').then(d => { setCfg(d); setDraft({ ...d.values }) }).catch((e: any) => toast.error(e.message))
  useEffect(() => { load(); botApi<{ files: { path: string; size: number }[] }>('GET', '/l2').then(d => setL2(d.files || [])).catch(() => {}) }, [])
  const keys = useMemo(() => {
    if (!cfg) return []
    const all = Object.keys(cfg.fields)
    const qq = q.trim().toLowerCase()
    return all.filter(k => {
      if (ACL_FIELD_KEYS.has(k)) return false
      if (qq && !(`${k} ${cfg.fields[k].description}`.toLowerCase().includes(qq))) return false
      return true
    }).sort((a, b) => {
      const la = cfg.fields[a].layer === 'L0' ? 0 : 1
      const lb = cfg.fields[b].layer === 'L0' ? 0 : 1
      return la - lb || a.localeCompare(b)
    })
  }, [cfg, q])
  const dirty = useMemo(() => {
    if (!cfg) return []
    return keys.filter(k => {
      if (cfg.values[k] && typeof cfg.values[k] === 'object' && cfg.values[k].secret) return false
      return JSON.stringify(draft[k]) !== JSON.stringify(cfg.values[k])
    })
  }, [cfg, draft, keys])

  const save = async () => {
    if (!dirty.length) { toast.message('没有改动'); return }
    const values: Record<string, any> = {}
    for (const k of dirty) values[k] = draft[k]
    try {
      const r = await botApi<any>('PUT', '/config', { values })
      toast.success(r.message || '已保存')
      if (r.restartRequired) toast.warning('含需重启字段：' + (r.restartKeys || []).join(', '))
      await load()
    } catch (e: any) { toast.error(e.message) }
  }

  const openL2 = async (path: string) => {
    try {
      const r = await botApi<{ content: string }>('GET', `/l2-file?path=${encodeURIComponent(path)}`)
      setL2path(path); setL2content(r.content)
    } catch (e: any) { toast.error(e.message) }
  }
  const saveL2 = async () => {
    try {
      const r = await botApi<any>('PUT', '/l2-file', { path: l2path, content: l2content })
      toast.success(r.message || '已保存')
    } catch (e: any) { toast.error(e.message) }
  }

  const aclKey = [
    listToText(cfg?.values.dm_whitelist), listToText(cfg?.values.dm_blacklist),
    listToText(cfg?.values.group_whitelist), listToText(cfg?.values.group_blacklist),
    listToText(cfg?.values.group_ids),
    JSON.stringify(cfg?.values.group_member_whitelist || {}),
    JSON.stringify(cfg?.values.group_member_blacklist || {}),
  ].join('|')

  return <>
    <PageHead title="配置" desc="L1 策略约 5 秒热加载；L0 路径/端口/凭据需在「运行」页确认后重启服务经理Bot。凭据只显示是否已配置。" />
    {!cfg ? <Skeleton className="h-64" /> : <Tabs defaultValue="l1">
      <TabsList>
        <TabsTrigger value="l1">策略与部署</TabsTrigger>
        <TabsTrigger value="l2">L2 文案（prompts / templates）</TabsTrigger>
      </TabsList>
      <TabsContent value="l1" className="space-y-4">
        <AccessControlCard key={aclKey} cfg={cfg} onSaved={load} />
        <Alert><AlertDescription>{cfg.note}{cfg.files?.localPresent ? ' 检测到 local.json，显示值为合并后的生效配置；保存只写入 config.json。' : ''}{cfg.files?.secretsPresent ? ' 已存在 secrets.json。' : ''}</AlertDescription></Alert>
        <div className="flex gap-3 items-center">
          <Input placeholder="搜索字段…" value={q} onChange={e => setQ(e.target.value)} className="max-w-xs" />
          <Button onClick={save} disabled={!dirty.length}>保存改动{dirty.length ? `（${dirty.length}）` : ''}</Button>
        </div>
        <div className="space-y-3">
          {keys.map(k => <Card key={k}><CardContent className="py-4 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Label className="font-mono text-sm">{k}</Label>
              <LayerBadge meta={cfg.fields[k]} />
              {dirty.includes(k) && <Badge>已改</Badge>}
            </div>
            {cfg.fields[k].description && <p className="text-xs text-muted-foreground">{cfg.fields[k].description}</p>}
            <ValueEditor k={k} value={draft[k]} meta={cfg.fields[k]} onChange={v => setDraft(d => ({ ...d, [k]: v }))} />
          </CardContent></Card>)}
        </div>
      </TabsContent>
      <TabsContent value="l2" className="space-y-4">
        <Alert><AlertDescription>仅能编辑已有的 prompts/ 与 templates/ 文件，保存后约 5 秒热加载。</AlertDescription></Alert>
        <div className="grid gap-4 md:grid-cols-[240px_1fr]">
          <div className="space-y-1 max-h-[70vh] overflow-auto text-sm">
            {l2.map(f => <button key={f.path} className={`block w-full text-left rounded px-2 py-1 hover:bg-muted ${l2path === f.path ? 'bg-mint' : ''}`}
              onClick={() => openL2(f.path)}>{f.path}</button>)}
          </div>
          <div className="space-y-2">
            {l2path ? <>
              <div className="flex items-center justify-between"><span className="font-mono text-sm">{l2path}</span><Button onClick={saveL2}>保存此文件</Button></div>
              <Textarea className="font-mono text-xs min-h-[60vh]" value={l2content} onChange={e => setL2content(e.target.value)} />
            </> : <p className="text-sm text-muted-foreground">选择左侧文件。</p>}
          </div>
        </div>
      </TabsContent>
    </Tabs>}
  </>
}
