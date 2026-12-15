import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ChevronDown, Search } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import type { Cfg, FieldMeta } from '@/lib/botConfig'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EmptyState } from '@/components/layout'
import { cn } from '@/lib/utils'
import { USERS_OWNED_CONFIG_KEYS, sectionOf, type SectionId } from './sections'
import { layerBadge, splitFieldDescription } from './fieldPresentation'

/** 07 系统配置。字段归类与权限配置跳过清单见 ./sections.ts，保留 OWNERSHIP.md 所指的再导出。 */
export { USERS_OWNED_CONFIG_KEYS } from './sections'

/** 07 系统配置：小节 ①–④（身份与对话行为 / 功能参数 / Agent 与路径 / 密钥状态）。L2 文案与运行日志在 L2Section / RuntimePage。 */

/** 编辑器统一外观：浅灰填充、无边框，聚焦时描边（对齐设计稿）。 */
const EDITOR_CLASS = 'border-transparent bg-secondary shadow-none focus-visible:border-ring focus-visible:bg-card'

/** 未保存标记：品牌浅红底 + 深红字（沿用设计系统的 accent 配色，保证对比度）。 */
const UNSAVED_BADGE_CLASS = 'border-transparent bg-accent text-accent-foreground'

function ValueEditor({ id, describedBy, k, value, meta, onChange }: {
  id?: string; describedBy?: string; k: string; value: any; meta: FieldMeta; onChange: (v: any) => void
}) {
  if (value && typeof value === 'object' && value.secret) {
    return <p className="text-sm text-muted-foreground">{value.configured ? '已配置（不回显）' : '未配置'}</p>
  }
  if (meta.type === 'boolean' || typeof value === 'boolean') {
    return <Switch id={id} aria-describedby={describedBy} checked={!!value} onCheckedChange={onChange} aria-label={`${k} 开关`} />
  }
  if (meta.type === 'object' || meta.type === 'array' || (value !== null && typeof value === 'object')) {
    return <Textarea id={id} aria-describedby={describedBy} className={cn('font-mono text-xs md:text-xs min-h-24', EDITOR_CLASS)} value={JSON.stringify(value ?? (meta.type === 'array' ? [] : {}), null, 2)}
      onChange={e => {
        try { onChange(JSON.parse(e.target.value)) } catch { /* 编辑中允许暂不合法，失焦再校验由保存统一处理 */ }
      }}
      onBlur={e => {
        try { onChange(JSON.parse(e.target.value)) } catch { toast.error(`${k} 不是合法 JSON`) }
      }} />
  }
  if (meta.type === 'integer' || meta.type === 'number' || typeof value === 'number') {
    return <Input id={id} aria-describedby={describedBy} type="number" className={EDITOR_CLASS} value={value ?? ''} onChange={e => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
  }
  return <Input id={id} aria-describedby={describedBy} className={EDITOR_CLASS} value={value ?? ''} onChange={e => onChange(e.target.value)} />
}

const KEY_NOTES: Record<string, ReactNode> = {
  admin_acct: <>
    系统通知账号，也用于旧名单的缺省推导。请在
    <a href="/users" className="text-green-strong underline">用户配置</a>
    分配管理员角色。
  </>,
  group_id: <>
    默认群 ID，用于 chat_key 兜底。请在
    <a href="/users" className="text-green-strong underline">用户配置</a>
    设置启用的群。
  </>,
}

const SECTIONS: Record<SectionId, { title: string; desc: string }> = {
  identity: {
    title: '身份与对话行为',
    desc: '机器人身份、会话上下文与回复行为。除特别说明外，保存后约 5 秒热加载。',
  },
  feature: {
    title: '功能参数',
    desc: '值班、MR 检视及群行为等现行功能的参数。',
  },
  agentPath: {
    title: '路径与运行参数',
    desc: '带有「需重启」标记的字段，保存后需重启服务经理Bot 才能生效。角色与 ACP 助手的绑定在角色配置中管理。',
  },
}
const SECRET_DESC = '只读，不回显。'

/** 现有接口：GET /config 读取，PUT /config 只提交有改动的键（请求形状不变）。 */
export const fetchSystemConfig = () => botApi<Cfg>('GET', '/config')
export const putSystemConfig = (values: Record<string, any>) => botApi<any>('PUT', '/config', { values })

/**
 * 系统参数的读取 / 草稿 / 保存状态。提升到页面级，供页头「保存改动」与参数区共用；
 * 接口与提交规则不变：GET /config 读取，PUT /config 只提交有改动的键。
 */
export function useSystemConfig() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Record<string, any>>({})
  const [q, setQ] = useState('')
  const load = () => fetchSystemConfig()
    .then(d => { setCfg(d); setDraft({ ...d.values }); setError(null) })
    .catch((e: any) => { setError(e.message); toast.error(e.message) })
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
      const r = await putSystemConfig(values)
      toast.success(r.message || '已保存')
      if (r.restartRequired) toast.warning('含需重启字段：' + (r.restartKeys || []).join(', '))
      await load()
    } catch (e: any) { toast.error(e.message) }
  }

  const set = (k: string) => (v: any) => setDraft(d => ({ ...d, [k]: v }))
  return { cfg, error, draft, q, setQ, grouped, dirty, save, set, reload: load }
}
export type SystemConfigState = ReturnType<typeof useSystemConfig>

/** 小节说明：沿用原分区说明（含「需重启」语义）。标题由标签页承担，这里只保留给读屏的结构化标题。 */
function SectionNote({ title, desc }: { title: string; desc: string }) {
  return <div>
    <h2 className="sr-only">{title}</h2>
    <p className="text-xs leading-5 text-muted-foreground">{desc}</p>
  </div>
}

/**
 * 字段行：响应式网格，键名 / 层级与未保存标记 / 编辑器各占独立网格单元，任何宽度下都不重叠、不截断。
 * 窄屏（键名 | 标记）换行后接说明与整行编辑器；≥ md 时为「键名 | 标记」+「说明 | 编辑器」两列。
 */
function FieldRow({ cfg, draft, k, dirty, onChange }: {
  cfg: Cfg; draft: Record<string, any>; k: string; dirty: boolean; onChange: (v: any) => void
}) {
  const meta = cfg.fields[k]
  const value = draft[k]
  const secret = !!(value && typeof value === 'object' && value.secret)
  const multiline = !secret && (meta.type === 'object' || meta.type === 'array' || (value !== null && typeof value === 'object'))
  const editorId = `cfg-field-${k}`
  const descId = `${editorId}-desc`
  const { lead, rest } = splitFieldDescription(meta.description)
  const hasDescription = !!lead
  const badge = layerBadge(meta)
  const note = KEY_NOTES[k]
  return <div className={cn(
    'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 py-4',
    'md:grid-cols-[minmax(0,1fr)_minmax(280px,min(480px,58%))] md:gap-x-6',
  )}>
    <Label htmlFor={secret ? undefined : editorId} className="min-w-0 justify-self-start self-center font-mono text-xs font-medium leading-4 uppercase break-all text-muted-foreground">{k}</Label>
    <div className="col-start-2 row-start-1 flex max-w-full flex-wrap justify-end gap-1.5">
      <Badge variant={badge.variant}>{badge.label}</Badge>
      {dirty && <Badge variant="secondary" className={UNSAVED_BADGE_CLASS}>未保存</Badge>}
    </div>
    <div id={hasDescription ? descId : undefined} className="col-span-2 min-w-0 md:col-span-1">
      {hasDescription && <p className="text-sm leading-5 font-medium text-foreground">{lead}</p>}
      {rest && <p className={cn('text-xs leading-5 text-muted-foreground', hasDescription && 'mt-0.5')}>{rest}</p>}
      {note && <p className="mt-1.5 border-l-2 border-border pl-2 text-xs leading-5 text-muted-foreground">{note}</p>}
    </div>
    <div className={cn('min-w-0', multiline ? 'col-span-2' : 'col-span-2 md:col-span-1')}>
      <ValueEditor id={secret ? undefined : editorId} describedBy={hasDescription ? descId : undefined} k={k} value={value} meta={meta} onChange={onChange} />
    </div>
  </div>
}

export function SystemConfigSection({ config }: { config: SystemConfigState }) {
  const { cfg, error, draft, q, setQ, grouped, dirty, set, reload } = config
  if (!cfg) return error
    ? <EmptyState title="配置读取失败" desc={error} action={<Button variant="outline" onClick={reload}>重试</Button>} />
    : <Skeleton className="h-64 rounded-2xl" />
  const editable: SectionId[] = ['identity', 'feature', 'agentPath']
  const searching = !!q.trim()
  const countBadge = (n: number) => searching ? <Badge variant="secondary" className="border-transparent bg-secondary text-secondary-foreground">{n}</Badge> : null
  return <Card className="py-4 sm:py-(--card-spacing)"><CardContent className="px-4 sm:px-(--card-spacing)">
    <div className="flex flex-col gap-4">
      <InputGroup className="h-10 w-full rounded-full border-0 bg-secondary sm:max-w-[420px] has-[>[data-slot=input-group-control]:focus-visible]:ring-2 has-[>[data-slot=input-group-control]:focus-visible]:ring-ring/25">
        <InputGroupAddon className="pl-4 pr-0"><Search aria-hidden /></InputGroupAddon>
        <InputGroupInput placeholder="搜索字段名或说明" aria-label="搜索字段名或说明" value={q} onChange={e => setQ(e.target.value)}
          className="h-full pl-2.5" />
      </InputGroup>

      <Tabs defaultValue="identity">
        <TabsList variant="line" className="w-full max-w-full">
          {editable.map(sec => <TabsTrigger key={sec} value={sec} className="h-10">{SECTIONS[sec].title}{countBadge(grouped[sec].length)}</TabsTrigger>)}
          <TabsTrigger value="secret" className="h-10">密钥状态{countBadge(grouped.secret.length)}</TabsTrigger>
        </TabsList>
        {editable.map(sec => <TabsContent key={sec} value={sec} className="pt-2">
          <SectionNote title={SECTIONS[sec].title} desc={SECTIONS[sec].desc} />
          {grouped[sec].length === 0
            ? <EmptyState title="当前分组没有匹配字段" desc={searching ? '换一个关键词，或清空搜索查看全部分组。' : undefined} icon={<Search className="size-4" />} />
            : <div>{grouped[sec].map(k => <FieldRow key={k} cfg={cfg} draft={draft} k={k} dirty={dirty.includes(k)} onChange={set(k)} />)}</div>}
        </TabsContent>)}
        <TabsContent value="secret" className="pt-2">
          <SectionNote title="密钥状态" desc={SECRET_DESC} />
          {grouped.secret.length === 0
            ? <EmptyState title="没有匹配或已识别的密钥字段" desc={searching ? '换一个关键词，或清空搜索查看全部分组。' : undefined} icon={<Search className="size-4" />} />
            : <div>{grouped.secret.map(k => <FieldRow key={k} cfg={cfg} draft={draft} k={k} dirty={false} onChange={() => {}} />)}</div>}
        </TabsContent>
      </Tabs>

      <Collapsible className="group rounded-xl border border-border/80 bg-secondary/45 px-4 py-3 text-xs text-muted-foreground">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" className="h-auto w-full justify-between gap-2 p-0 text-xs font-medium text-foreground hover:bg-transparent">
            配置来源与生效说明
            <ChevronDown aria-hidden data-icon="inline-end" className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3 border-t pt-3 leading-5">
          <p>{cfg.note}{cfg.files?.localPresent ? ' 检测到 local.json，显示值为合并后的生效配置；保存只写入 config.json。' : ''}{cfg.files?.secretsPresent ? ' 已存在 secrets.json。' : ''}</p>
        </CollapsibleContent>
      </Collapsible>
    </div>
  </CardContent></Card>
}
