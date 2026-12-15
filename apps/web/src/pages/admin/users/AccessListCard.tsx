import { useCallback, useEffect, useId, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg } from '@/lib/botConfig'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { Plus, Trash2 } from 'lucide-react'

/**
 * 启用群来自 group_whitelist 和旧 group_ids 的并集。仍启用的旧 ID 留在原字段供 Python 回退使用。
 * 群黑名单优先静默，成员名单只作用于已启用群。可信点名验证接入前，真实群消息保持静默。
 */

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
export function enabledGroups(values: Record<string, any>): string[] {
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

/** 名单映射的期望结构：{ "群 ID": ["工号", …] }。 */
const MEMBER_MAP_SHAPE = '{ "群 ID": ["工号", …] }'

export type MemberMap = Record<string, string[]>

/** 配置里的名单映射 → 可编辑 JSON 文本；非对象的原值也按原样展示，便于看见无效数据。 */
export function mapToText(raw: unknown): string {
  if (raw === undefined) return '{}'
  try { return JSON.stringify(raw, null, 2) ?? '' } catch { return '' }
}

/** JSON 文本 → 名单映射。结构不符（非对象、名单非数组、非字符串/空工号、空群键）报错，不做静默纠正。 */
export function parseMemberMap(text: string): { value?: MemberMap; error?: string } {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (e) {
    return { error: `不是合法 JSON：${e instanceof Error ? e.message : String(e)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: `必须是对象：${MEMBER_MAP_SHAPE}` }
  }
  for (const [gid, list] of Object.entries(parsed as Record<string, unknown>)) {
    if (!gid.trim()) return { error: '存在空的群 ID 键' }
    if (!Array.isArray(list)) return { error: `群 ${gid} 的名单必须是工号数组` }
    if (list.some(item => typeof item !== 'string' || !item.trim())) return { error: `群 ${gid} 的名单包含非字符串或空工号` }
  }
  return { value: parsed as MemberMap }
}

/** 编辑态校验结果：改动后无效 = 错误（阻止保存）；未改动的无效原值只提示，保存时按原值透传。 */
export type MapStatus = { level: 'error' | 'note'; message: string } | null
export function mapStatus(text: string, origText: string): MapStatus {
  const { error } = parseMemberMap(text)
  if (!error) return null
  return text === origText
    ? { level: 'note', message: `当前配置值非标准结构（${error}）；不改动就保存时按原值保留，不会覆盖。` }
    : { level: 'error', message: `${error}；修正前无法保存。` }
}

/** 与运行时同口径的宽松读取（acl/index.ts normalizeMap：非数组值按单项、ID 去空白小写），仅用于冲突检查。 */
function memberConflictPairs(w: unknown, b: unknown): string[] {
  const toMap = (m: unknown): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>()
    if (!m || typeof m !== 'object' || Array.isArray(m)) return out
    for (const [gid, ids] of Object.entries(m as Record<string, unknown>)) {
      const g = norm(gid)
      if (!g) continue
      const list = Array.isArray(ids) ? ids : [ids]
      out.set(g, new Set(list.map(p => norm(String(p ?? ''))).filter(Boolean)))
    }
    return out
  }
  const white = toMap(w)
  const black = toMap(b)
  const out: string[] = []
  for (const [gid, persons] of white) {
    const against = black.get(gid)
    if (!against) continue
    for (const p of persons) if (against.has(p)) out.push(`${gid}/${p}`)
  }
  return out.sort()
}

function groupList(value: unknown): string[] {
  return textToList(listToText(value))
}

function sameGroups(a: string[], b: string[]): boolean {
  return JSON.stringify(a.map(norm).filter(Boolean).sort()) === JSON.stringify(b.map(norm).filter(Boolean).sort())
}

/** 只提交改动的字段，由服务端合并并核对最新配置。 */
export function accessSavePayload(input: {
  groups: string[]
  blacklist: string[]
  memberWhiteText: string
  memberBlackText: string
  original: Cfg['values']
}): { values: Record<string, unknown> | null; errors: string[] } {
  const { original } = input
  const values: Record<string, unknown> = {}
  const enabled = input.groups.map(x => x.trim()).filter(Boolean)
  const black = input.blacklist.map(x => x.trim()).filter(Boolean)
  const groupsChanged = !sameGroups(enabled, enabledGroups(original))
  const blackChanged = !sameGroups(black, groupList(original.group_blacklist))
  const whiteChanged = input.memberWhiteText !== mapToText(original.group_member_whitelist)
  const memberBlackChanged = input.memberBlackText !== mapToText(original.group_member_blacklist)
  const errors: string[] = []

  if (groupsChanged) {
    const enabledIds = new Set(enabled.map(norm))
    const legacy = groupList(original.group_ids)
    const remainingLegacy = legacy.filter(id => enabledIds.has(norm(id)))
    const legacyIds = new Set(remainingLegacy.map(norm))
    const originalWhite = new Set(groupList(original.group_whitelist).map(norm))
    values.group_whitelist = enabled.filter(id => !legacyIds.has(norm(id)) || originalWhite.has(norm(id)))
    if (remainingLegacy.length !== legacy.length) values.group_ids = remainingLegacy
  }
  if (blackChanged) values.group_blacklist = black
  if (groupsChanged || blackChanged) {
    for (const id of listConflicts(enabled, black)) errors.push(`群名单同时包含 ${id}：同一群不能既启用又拉黑`)
  }

  const memberWhite = whiteChanged ? parseMemberMap(input.memberWhiteText) : null
  const memberBlack = memberBlackChanged ? parseMemberMap(input.memberBlackText) : null
  if (memberWhite?.error) errors.push(`群内成员白名单${memberWhite.error}`)
  if (memberBlack?.error) errors.push(`群内成员黑名单${memberBlack.error}`)
  if (!errors.length && (whiteChanged || memberBlackChanged)) {
    const white = memberWhite?.value ?? original.group_member_whitelist
    const blackMap = memberBlack?.value ?? original.group_member_blacklist
    for (const pair of memberConflictPairs(white, blackMap)) {
      errors.push(`群内人员名单同时包含 ${pair}：同一工号不能在同一群既白又黑`)
    }
  }
  if (memberWhite?.value) values.group_member_whitelist = memberWhite.value
  if (memberBlack?.value) values.group_member_blacklist = memberBlack.value
  return { values: errors.length ? null : values, errors }
}

/** 由名单值拼成的 key：值变化时强制重建 AccessControlCard。 */
export function accessListKey(values: Record<string, any>): string {
  return JSON.stringify([
    values.group_whitelist, values.group_blacklist, values.group_ids,
    values.group_member_whitelist, values.group_member_blacklist,
  ])
}

function GroupTable({ label, values, onChange }: { label: string; values: string[]; onChange: (v: string[]) => void }) {
  const setAt = (i: number, v: string) => onChange(values.map((x, idx) => idx === i ? v : x))
  const remove = (i: number) => onChange(values.filter((_, idx) => idx !== i))
  return <div className="flex flex-col gap-2">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>群 ID</TableHead>
          <TableHead className="w-16">操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {values.length === 0 && (
          <TableRow><TableCell colSpan={2} className="text-sm text-muted-foreground">暂无{label}</TableCell></TableRow>
        )}
        {values.map((v, i) => (
          <TableRow key={i}>
            <TableCell><Input className="font-mono" placeholder="群 ID" value={v} onChange={e => setAt(i, e.target.value)} aria-label={`${label} ID ${i + 1}`} /></TableCell>
            <TableCell><Button type="button" variant="outline" size="sm" onClick={() => remove(i)} aria-label={`删除${label} ${i + 1}`}><Trash2 className="size-4" /></Button></TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => onChange([...values, ''])}><Plus data-icon="inline-start" />添加{label}</Button>
  </div>
}

function MemberMapField({ label, ariaLabel, text, origText, onChange }: {
  label: string
  ariaLabel: string
  text: string
  origText: string
  onChange: (v: string) => void
}) {
  const status = mapStatus(text, origText)
  const controlId = useId()
  return <Field className="gap-1.5" data-invalid={status?.level === 'error' || undefined}>
    <FieldLabel htmlFor={controlId} className="text-xs font-normal text-muted-foreground">{label}</FieldLabel>
    <Textarea
      id={controlId}
      className="min-h-40 font-mono text-xs"
      spellCheck={false}
      aria-label={ariaLabel}
      aria-invalid={status?.level === 'error' || undefined}
      aria-describedby={status ? `${controlId}-status` : undefined}
      placeholder={MEMBER_MAP_SHAPE}
      value={text}
      onChange={e => onChange(e.target.value)}
    />
    {status && (status.level === 'error'
      ? <FieldError id={`${controlId}-status`} className="text-xs">{status.message}</FieldError>
      : <FieldDescription id={`${controlId}-status`} className="text-xs">{status.message}</FieldDescription>)}
  </Field>
}

export function AccessControlCard({ cfg, onSaved }: { cfg: Cfg; onSaved: () => Promise<void> }) {
  const [groups, setGroups] = useState<string[]>(() => enabledGroups(cfg.values))
  const [blacklist, setBlacklist] = useState<string[]>(() => groupList(cfg.values.group_blacklist))
  const [whiteText, setWhiteText] = useState(() => mapToText(cfg.values.group_member_whitelist))
  const [blackText, setBlackText] = useState(() => mapToText(cfg.values.group_member_blacklist))
  const [saving, setSaving] = useState(false)

  const origGroups = enabledGroups(cfg.values)
  const origBlacklist = groupList(cfg.values.group_blacklist)
  const origWhiteText = mapToText(cfg.values.group_member_whitelist)
  const origBlackText = mapToText(cfg.values.group_member_blacklist)
  const dirty = !sameGroups(groups, origGroups) || !sameGroups(blacklist, origBlacklist) || whiteText !== origWhiteText || blackText !== origBlackText
  const cleaned = groups.map(x => x.trim()).filter(Boolean)
  const empty = cleaned.length === 0

  const save = async () => {
    if (!dirty || saving) return
    const { values, errors } = accessSavePayload({
      groups, blacklist, memberWhiteText: whiteText, memberBlackText: blackText, original: cfg.values,
    })
    if (!values) { toast.error(errors[0]); return }
    setSaving(true)
    try {
      await botApi('PUT', '/config', { values })
      toast.success('群接入限制已保存')
      await onSaved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '群接入限制保存失败')
    } finally {
      setSaving(false)
    }
  }

  return <Card className="gap-4">
    <CardHeader>
      <CardTitle asChild className="text-base"><h2 className="flex flex-wrap items-center gap-2">启用群列表{dirty && <Badge variant="info">未保存</Badge>}</h2></CardTitle>
      <CardDescription className="leading-6">添加群 ID 即允许该群接入；不在列表中的群一律静默。群黑名单与群内成员名单仍按原口径生效，可在下方一并维护。群只决定接不接来源，能否使用仍看发件工号的名单与角色。</CardDescription>
      <CardAction>
        <Button type="button" size="sm" onClick={() => void save()} disabled={!dirty || saving}>
          {saving && <Spinner data-icon="inline-start" />}{saving ? '保存中…' : '保存群接入限制'}
        </Button>
      </CardAction>
    </CardHeader>
    <CardContent className="flex flex-col gap-4">
      {empty && <Alert variant="warning"><AlertDescription>未启用任何群，所有群都保持静默。私聊不受此处影响。</AlertDescription></Alert>}
      <Alert><AlertDescription>保存会保留群黑名单与群内人员名单：黑名单优先于启用列表，成员名单只作用于已启用的群。当前网关尚未接入可信点名验证，真实群消息仍保持静默。</AlertDescription></Alert>
      <div inert={saving} className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">启用的群</h3>
          <GroupTable label="启用的群" values={groups} onChange={setGroups} />
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">群黑名单</h3>
          <p className="text-xs text-muted-foreground">命中则该群静默；同一群不能既启用又拉黑，运行时脏数据以黑名单为准。</p>
          <GroupTable label="黑名单群" values={blacklist} onChange={setBlacklist} />
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">群内人员名单</h3>
          <p className="text-xs text-muted-foreground">只对已启用的群生效；某群白名单非空时仅名单内工号可用，黑名单命中一律静默。JSON 结构：{MEMBER_MAP_SHAPE}</p>
          <div className="grid gap-4 md:grid-cols-2">
            <MemberMapField label="成员白名单（group_member_whitelist）" ariaLabel="群成员白名单 JSON" text={whiteText} origText={origWhiteText} onChange={setWhiteText} />
            <MemberMapField label="成员黑名单（group_member_blacklist）" ariaLabel="群成员黑名单 JSON" text={blackText} origText={origBlackText} onChange={setBlackText} />
          </div>
        </div>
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

  return <div className="flex flex-col gap-5">
    {loadError && <Alert variant="destructive">
      <AlertTitle>群配置加载失败</AlertTitle>
      <AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新加载群配置</Button>
      </AlertDescription>
    </Alert>}
    {cfg ? <AccessControlCard key={accessListKey(cfg.values)} cfg={cfg} onSaved={load} /> : !loadError && <Skeleton className="h-48" />}
  </div>
}
