import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import type { Cfg, FieldMeta } from '@/lib/botConfig'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

/** 从原 ConfigPage 拆出的「系统配置」块（00 机械搬迁，行为不变）：剩余 L1 字段表单 + L2 文案编辑。 */

/** 归「用户配置」编辑的键：系统配置表单必须跳过（清单见 pages/admin/OWNERSHIP.md，04/07 遵守） */
export const USERS_OWNED_CONFIG_KEYS = new Set([
  'admins', 'team_members', 'role_policies', 'team_workspace_root',
  'dm_whitelist', 'dm_blacklist',
  'group_whitelist', 'group_blacklist', 'group_ids',
  'group_member_whitelist', 'group_member_blacklist',
  'sender_whitelist', 'sender_blacklist',
  'schedule_allowed', 'watcher_allowed',
])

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

export function SystemConfigSection() {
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
      if (USERS_OWNED_CONFIG_KEYS.has(k)) return false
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

  if (!cfg) return <Skeleton className="h-64" />
  return <div className="space-y-8">
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">策略与部署（系统级 L1 字段）</h2>
      <p className="text-sm text-muted-foreground">
        L1 策略约 5 秒热加载；L0 路径/端口/凭据需在本页下方「运行状态」区确认后重启服务经理Bot。凭据只显示是否已配置。
        名单与角色相关键（接入名单、岗位与权限等）在「用户配置」维护，此处不再提供编辑。
      </p>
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
    </section>

    <section className="space-y-4">
      <h2 className="text-lg font-semibold">L2 文案（prompts / templates）</h2>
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
    </section>
  </div>
}
