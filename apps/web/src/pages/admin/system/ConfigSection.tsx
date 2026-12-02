import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg, FieldMeta } from '@/lib/botConfig'
import { ADMIN_PERMISSION_LINKS } from '@/lib/router'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Search } from 'lucide-react'
import { SectionHead } from '@/components/layout'
import { USERS_OWNED_CONFIG_KEYS, sectionOf, type SectionId } from './sections'

/** 07 系统配置。字段归类与权限配置跳过清单见 ./sections.ts，保留 OWNERSHIP.md 所指的再导出。 */
export { USERS_OWNED_CONFIG_KEYS } from './sections'

/** 07 系统配置：小节 ①–④（身份与对话行为 / 功能参数 / Agent 与路径 / 密钥状态）。L2 文案与运行日志在 L2Section / RuntimePage。 */

function LayerBadge({ meta }: { meta: FieldMeta }) {
  if (meta.layer === 'L0' || !meta.hotReload) {
    return <Badge variant="warning">L0 需重启</Badge>
  }
  return <Badge variant="secondary">{meta.layer} · 约5秒热加载</Badge>
}

function ValueEditor({ k, value, meta, onChange }: { k: string; value: any; meta: FieldMeta; onChange: (v: any) => void }) {
  if (value && typeof value === 'object' && value.secret) {
    return <span className="text-sm text-muted-foreground">{value.configured ? '已配置（不回显）' : '未配置'}</span>
  }
  if (meta.type === 'boolean' || typeof value === 'boolean') {
    return <Switch checked={!!value} onCheckedChange={onChange} aria-label={`${k} 开关`} />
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

const KEY_NOTES: Record<string, ReactNode> = {
  admin_acct: <>
    系统通知账号，也用于旧名单的缺省推导。请在
    <a href={ADMIN_PERMISSION_LINKS.people} className="text-green-strong underline">权限配置 · 人员与角色</a>
    分配管理员角色。
  </>,
  group_id: <>
    默认群 ID，用于 chat_key 兜底。请在
    <a href={ADMIN_PERMISSION_LINKS.accessLists} className="text-green-strong underline">权限配置 · 接入范围</a>
    设置群聊响应名单。
  </>,
}

const SECTIONS: Record<SectionId, { title: string; desc: string }> = {
  identity: {
    title: '身份与对话行为',
    desc: '机器人身份、会话上下文与回复行为。除特别说明外，保存后约 5 秒热加载。',
  },
  feature: {
    title: '功能参数',
    desc: '值班提醒、MR 检视、监听器与群行为等现有功能参数，配置语义保持不变。',
  },
  agentPath: {
    title: 'Agent 与路径',
    desc: 'Agent 后端、权限模式与 L0 路径等配置。带有「需重启」标记的字段，保存后需重启服务经理Bot 才能生效。',
  },
}

function FieldCard({ cfg, draft, k, dirty, onChange }: {
  cfg: Cfg; draft: Record<string, any>; k: string; dirty: boolean; onChange: (v: any) => void
}) {
  return <div className="grid gap-4 border-b py-5 last:border-b-0 lg:grid-cols-[minmax(240px,0.85fr)_minmax(320px,1.15fr)] lg:items-start">
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <Label className="font-mono text-[13px] font-medium">{k}</Label>
        <LayerBadge meta={cfg.fields[k]} />
        {dirty && <Badge>未保存</Badge>}
      </div>
      {cfg.fields[k].description && <p className="mt-2 text-xs leading-5 text-muted-foreground">{cfg.fields[k].description}</p>}
      {KEY_NOTES[k] && <p className="mt-2 border-l-2 border-border pl-2 text-xs leading-5 text-muted-foreground">{KEY_NOTES[k]}</p>}
    </div>
    <div className="min-w-0 lg:pt-0.5"><ValueEditor k={k} value={draft[k]} meta={cfg.fields[k]} onChange={onChange} /></div>
  </div>
}

export function SystemConfigSection() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [draft, setDraft] = useState<Record<string, any>>({})
  const [q, setQ] = useState('')
  const load = () => botApi<Cfg>('GET', '/config').then(d => { setCfg(d); setDraft({ ...d.values }) }).catch((e: any) => toast.error(e.message))
  useEffect(() => { load() }, [])

  /** 应用 OWNERSHIP.md 的权限字段跳过清单后按小节归类。 */
  const grouped = useMemo(() => {
    const out: Record<SectionId | 'secret', string[]> = { identity: [], feature: [], agentPath: [], secret: [] }
    if (!cfg) return out
    const qq = q.trim().toLowerCase()
    for (const k of Object.keys(cfg.fields)) {
      if (USERS_OWNED_CONFIG_KEYS.has(k)) continue
      if (qq && !(`${k} ${cfg.fields[k].description}`.toLowerCase().includes(qq))) continue
      const sec = sectionOf(k, cfg.values[k])
      out[sec].push(k)
    }
    const order = (a: string, b: string) => {
      const la = cfg.fields[a].layer === 'L0' ? 0 : 1
      const lb = cfg.fields[b].layer === 'L0' ? 0 : 1
      return la - lb || a.localeCompare(b)
    }
    for (const sec of Object.keys(out) as (keyof typeof out)[]) out[sec].sort(order)
    return out
  }, [cfg, q])

  const dirty = useMemo(() => {
    if (!cfg) return []
    return (['identity', 'feature', 'agentPath'] as const).flatMap(sec => grouped[sec]).filter(k => {
      if (cfg.values[k] && typeof cfg.values[k] === 'object' && cfg.values[k].secret) return false
      return JSON.stringify(draft[k]) !== JSON.stringify(cfg.values[k])
    })
  }, [cfg, draft, grouped])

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

  if (!cfg) return <Skeleton className="h-64" />
  const set = (k: string) => (v: any) => setDraft(d => ({ ...d, [k]: v }))
  const editable: SectionId[] = ['identity', 'feature', 'agentPath']
  return <div className="space-y-5">
    <div className="flex flex-col gap-3 rounded-lg bg-card p-3 shadow-none sm:flex-row sm:items-center">
      <div className="relative flex-1 sm:max-w-sm"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input placeholder="搜索字段名或说明" value={q} onChange={e => setQ(e.target.value)} className="pl-9" /></div>
      <Button className="sm:ml-auto" onClick={save} disabled={!dirty.length}>保存改动{dirty.length ? `（${dirty.length}）` : ''}</Button>
    </div>
    <details className="rounded-lg border bg-card px-4 py-3 text-xs text-muted-foreground">
      <summary className="cursor-pointer font-medium">配置来源与生效说明</summary>
      <p className="mt-3 border-t pt-3 leading-5">{cfg.note}{cfg.files?.localPresent ? ' 检测到 local.json，显示值为合并后的生效配置；保存只写入 config.json。' : ''}{cfg.files?.secretsPresent ? ' 已存在 secrets.json。' : ''}</p>
    </details>

    <Tabs defaultValue="identity">
      <TabsList className="grid w-full grid-cols-2 overflow-visible sm:inline-flex sm:w-fit">
        {editable.map(sec => <TabsTrigger key={sec} value={sec}>{SECTIONS[sec].title}<Badge variant="secondary">{grouped[sec].length}</Badge></TabsTrigger>)}
        <TabsTrigger value="secret">密钥状态<Badge variant="secondary">{grouped.secret.length}</Badge></TabsTrigger>
      </TabsList>
      {editable.map(sec => <TabsContent key={sec} value={sec} className="mt-5 space-y-4">
        <SectionHead title={SECTIONS[sec].title} />
        {grouped[sec].length === 0 ? <div className="rounded-lg border border-dashed py-10 text-center text-xs text-muted-foreground">当前分组没有匹配字段</div> : <div className="rounded-lg bg-card px-4 shadow-none">{grouped[sec].map(k => <FieldCard key={k} cfg={cfg} draft={draft} k={k} dirty={dirty.includes(k)} onChange={set(k)} />)}</div>}
      </TabsContent>)}
      <TabsContent value="secret" className="mt-5 space-y-4">
        <SectionHead title="密钥状态" desc="只读，不回显。" />
        {grouped.secret.length === 0 ? <div className="rounded-lg border border-dashed py-10 text-center text-xs text-muted-foreground">没有匹配或已识别的密钥字段</div> : <div className="rounded-lg bg-card px-4 shadow-none">{grouped.secret.map(k => <FieldCard key={k} cfg={cfg} draft={draft} k={k} dirty={false} onChange={() => {}} />)}</div>}
      </TabsContent>
    </Tabs>
  </div>
}
