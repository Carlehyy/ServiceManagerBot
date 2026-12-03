import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Plus, Trash2 } from 'lucide-react'

/** 群接入收敛为「启用群列表」：添加群 ID 即启用。不再保留群黑名单、群内成员黑白名单等多层结构。真实群消息仍保持静默。 */

function listToText(v: any): string {
  return (Array.isArray(v) ? v : []).map((x: any) => String(x ?? '').trim()).filter(Boolean).join('\n')
}
function textToList(s: string): string[] {
  return s.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
}
function norm(s: string): string {
  return s.trim().toLowerCase()
}

/** 合并启用群与旧 group_ids，去重（大小写不敏感）。 */
function enabledGroups(values: Record<string, any>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of [...textToList(listToText(values.group_whitelist)), ...textToList(listToText(values.group_ids))]) {
    const n = norm(id)
    if (!n || seen.has(n)) continue
    seen.add(n)
    out.push(id)
  }
  return out
}

/** 由名单值拼成的 key：值变化时强制重建 AccessControlCard。 */
export function accessListKey(values: Record<string, any>): string {
  return [
    listToText(values.group_whitelist), listToText(values.group_blacklist), listToText(values.group_ids),
    JSON.stringify(values.group_member_whitelist || {}), JSON.stringify(values.group_member_blacklist || {}),
  ].join('|')
}

function GroupTable({ values, onChange }: { values: string[]; onChange: (v: string[]) => void }) {
  const setAt = (i: number, v: string) => onChange(values.map((x, idx) => idx === i ? v : x))
  const remove = (i: number) => onChange(values.filter((_, idx) => idx !== i))
  return <div className="space-y-2">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>群 ID</TableHead>
          <TableHead className="w-16">操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {values.length === 0 && (
          <TableRow><TableCell colSpan={2} className="text-sm text-muted-foreground">暂无启用的群</TableCell></TableRow>
        )}
        {values.map((v, i) => (
          <TableRow key={i}>
            <TableCell><Input className="font-mono" placeholder="群 ID" value={v} onChange={e => setAt(i, e.target.value)} aria-label={`群 ID ${i + 1}`} /></TableCell>
            <TableCell><Button type="button" variant="outline" size="sm" onClick={() => remove(i)} aria-label={`删除群 ${i + 1}`}><Trash2 className="size-4" /></Button></TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    <Button type="button" variant="outline" size="sm" onClick={() => onChange([...values, ''])}><Plus className="size-4" />添加群</Button>
  </div>
}

export function AccessControlCard({ cfg, onSaved }: { cfg: Cfg; onSaved: () => Promise<void> }) {
  const [groups, setGroups] = useState<string[]>(() => enabledGroups(cfg.values))
  const [saving, setSaving] = useState(false)

  const orig = enabledGroups(cfg.values)
  const same = (a: string[], b: string[]) => JSON.stringify(a.map(norm).filter(Boolean).sort()) === JSON.stringify(b.map(norm).filter(Boolean).sort())
  const dirty = !same(groups, orig)
  const cleaned = groups.map(x => x.trim()).filter(Boolean)
  const empty = cleaned.length === 0

  const save = async () => {
    setSaving(true)
    try {
      // 只保留启用群列表：旧 group_ids 并入，群黑名单与群内成员名单不再生效。
      const values = {
        group_whitelist: cleaned,
        group_blacklist: [] as string[],
        group_ids: [] as string[],
        group_member_whitelist: {} as Record<string, string[]>,
        group_member_blacklist: {} as Record<string, string[]>,
      }
      await botApi('PUT', '/config', { values })
      setGroups(cleaned)
      toast.success('启用群列表已保存')
      await onSaved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '启用群列表保存失败')
    } finally {
      setSaving(false)
    }
  }

  return <Card className="gap-0">
    <CardContent className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold">启用群列表</h2>
            {dirty && <Badge variant="info">未保存</Badge>}
          </div>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">添加群 ID 即允许该群接入；不在列表中的群一律静默。群只决定接不接来源，能否使用仍看发件工号的名单与角色。</p>
        </div>
        <Button type="button" size="sm" onClick={() => void save()} disabled={!dirty || saving}>
          {saving ? '保存中…' : '保存启用群列表'}
        </Button>
      </div>
      {empty && <Alert variant="warning"><AlertDescription>未启用任何群，所有群都保持静默。私聊不受此处影响。</AlertDescription></Alert>}
      <Alert><AlertDescription>保存后仅保留启用群列表，旧的群黑名单与群内成员名单不再生效。当前网关尚未接入可信点名验证，真实群消息仍保持静默。</AlertDescription></Alert>
      <div inert={saving}>
        <Label className="mb-2 block">启用的群</Label>
        <GroupTable values={groups} onChange={setGroups} />
      </div>
    </CardContent>
  </Card>
}

/** 用户配置分区里的「群接入」小节：加载配置并渲染启用群列表。 */
export function AccessPanel() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [loadError, setLoadError] = useState(false)
  const load = useCallback(async () => {
    setLoadError(false)
    try {
      setCfg(await botApi<Cfg>('GET', '/config'))
    } catch (error) {
      setLoadError(true)
      toast.error(error instanceof Error ? error.message : '群配置加载失败')
    }
  }, [])
  useEffect(() => { void load() }, [load])

  return <div className="space-y-5">
    {loadError && <Alert variant="destructive">
      <AlertTitle>群配置加载失败</AlertTitle>
      <AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新加载群配置</Button>
      </AlertDescription>
    </Alert>}
    {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : !loadError && <Skeleton className="h-48" />}
  </div>
}
