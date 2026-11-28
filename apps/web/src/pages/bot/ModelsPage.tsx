import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Plus, Trash2, PlugZap, Download } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

/** 与后端一致：K = 1024 token。界面按 K 编辑，保存时换算成 token。 */
const K = 1024
type ModelRow = { id: string; name?: string; contextWindow: number; maxInput: number; maxOutput: number }
type Provider = { id: string; name: string; baseUrl: string; api: string; apiKeySet?: boolean; apiKeyMask?: string; apiKey?: string; models: ModelRow[] }
type DefaultRef = { provider: string; model: string } | null
type Resp = {
  config: { providers: Provider[]; defaultModel: DefaultRef }
  apis: string[]
  preset: { provider: Provider; defaultModel: DefaultRef }
  paths: { config: string; agentDir: string }
}
type TestResult = { ok: boolean; status?: number; latencyMs: number; models?: string[]; reply?: string; error?: string }

const toK = (n: number) => Math.round((n / K) * 100) / 100
const fromK = (s: string) => Math.round(Number(s) * K)

function ProviderCard({ p, apis, def, onChange, onRemove, onDefault }: {
  p: Provider; apis: string[]; def: DefaultRef
  onChange: (p: Provider) => void; onRemove: () => void; onDefault: (model: string) => void
}) {
  const [testing, setTesting] = useState('')
  const set = (patch: Partial<Provider>) => onChange({ ...p, ...patch })
  const setModel = (i: number, patch: Partial<ModelRow>) => set({ models: p.models.map((m, j) => j === i ? { ...m, ...patch } : m) })
  const test = async (model?: string) => {
    setTesting(model ?? '__models__')
    try {
      const r = await botApi<{ result: TestResult }>('POST', '/models/test', { providerId: p.id, model, baseUrl: p.baseUrl, api: p.api, apiKey: p.apiKey || undefined })
      const t = r.result
      if (t.ok) toast.success(model ? `${model} 可用（${t.latencyMs}ms）：${t.reply || '空回复'}` : `连接成功（${t.latencyMs}ms），服务端 ${t.models?.length ?? 0} 个模型`)
      else toast.error(`连接失败${t.status ? ` HTTP ${t.status}` : ''}：${t.error || ''}`)
    } catch (e: any) { toast.error(e.message) } finally { setTesting('') }
  }
  return <Card>
    <CardContent className="space-y-4 py-4">
      <div className="grid gap-3 md:grid-cols-[1fr_1fr_2fr_1fr_1fr_auto] md:items-end">
        <div className="space-y-1"><Label>ID</Label><Input className="font-mono" value={p.id} onChange={e => set({ id: e.target.value })} placeholder="codeagent-llm" /></div>
        <div className="space-y-1"><Label>名称</Label><Input value={p.name} onChange={e => set({ name: e.target.value })} /></div>
        <div className="space-y-1"><Label>API 地址</Label><Input className="font-mono" value={p.baseUrl} onChange={e => set({ baseUrl: e.target.value })} placeholder="http://host:port/v1" /></div>
        <div className="space-y-1"><Label>协议</Label>
          <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={p.api} onChange={e => set({ api: e.target.value })}>
            {apis.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
        <div className="space-y-1"><Label>密钥</Label>
          <Input type="password" autoComplete="new-password" value={p.apiKey ?? ''} onChange={e => set({ apiKey: e.target.value })}
            placeholder={p.apiKeySet ? `${p.apiKeyMask}（不回显，留空不改）` : '未配置'} />
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={() => test()} disabled={!!testing}><PlugZap className="size-4" />测试连接</Button>
          <Button type="button" variant="outline" onClick={onRemove}><Trash2 className="size-4" /></Button>
        </div>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>模型名</TableHead>
            <TableHead className="w-32">上下文窗口 (K)</TableHead>
            <TableHead className="w-32">最大输入 (K)</TableHead>
            <TableHead className="w-32">最大输出 (K)</TableHead>
            <TableHead className="w-16">默认</TableHead>
            <TableHead className="w-28">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {p.models.length === 0 && <TableRow><TableCell colSpan={6} className="text-sm text-muted-foreground">暂无模型</TableCell></TableRow>}
          {p.models.map((m, i) => <TableRow key={i}>
            <TableCell><Input className="font-mono" value={m.id} onChange={e => setModel(i, { id: e.target.value })} /></TableCell>
            <TableCell><Input type="number" value={toK(m.contextWindow)} onChange={e => setModel(i, { contextWindow: fromK(e.target.value) })} /></TableCell>
            <TableCell><Input type="number" value={toK(m.maxInput)} onChange={e => setModel(i, { maxInput: fromK(e.target.value) })} /></TableCell>
            <TableCell><Input type="number" value={toK(m.maxOutput)} onChange={e => setModel(i, { maxOutput: fromK(e.target.value) })} /></TableCell>
            <TableCell><input type="radio" name="default-model" checked={def?.provider === p.id && def?.model === m.id} onChange={() => onDefault(m.id)} /></TableCell>
            <TableCell className="flex gap-1">
              <Button type="button" variant="outline" size="sm" disabled={!!testing || !m.id} onClick={() => test(m.id)} title="发一次极小对话">{testing === m.id ? '…' : '测'}</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => set({ models: p.models.filter((_, j) => j !== i) })}><Trash2 className="size-4" /></Button>
            </TableCell>
          </TableRow>)}
        </TableBody>
      </Table>
      <Button type="button" variant="outline" size="sm" onClick={() => set({ models: [...p.models, { id: '', contextWindow: 128 * K, maxInput: 120 * K, maxOutput: 16 * K }] })}><Plus className="size-4" />添加模型</Button>
    </CardContent>
  </Card>
}

export function BotModelsPage() {
  const [data, setData] = useState<Resp | null>(null)
  const [providers, setProviders] = useState<Provider[]>([])
  const [def, setDef] = useState<DefaultRef>(null)
  const [saving, setSaving] = useState(false)
  const load = () => botApi<Resp>('GET', '/models').then(d => { setData(d); setProviders(d.config.providers); setDef(d.config.defaultModel) }).catch((e: any) => toast.error(e.message))
  useEffect(() => { load() }, [])
  const save = async () => {
    setSaving(true)
    try {
      await botApi('PUT', '/models', { providers, defaultModel: def })
      toast.success('已保存，并已更新 Pi 受控目录的 models.json')
      await load()
    } catch (e: any) { toast.error(e.message) } finally { setSaving(false) }
  }
  const importPreset = () => {
    if (!data) return
    if (providers.some(p => p.id === data.preset.provider.id)) { toast.info('预置 provider 已存在'); return }
    setProviders([...providers, { ...data.preset.provider, apiKey: '' }])
    if (!def) setDef(data.preset.defaultModel)
  }
  if (!data) return null
  return <div className="space-y-4">
    <PageHead title="模型配置" desc="自定义模型 API（参照 DeepSeek Harness）。保存后写入 Pi 受控目录，Pi 后端用默认模型建会话。K 按 1024 token 换算；Pi 的 contextWindow 取「最大输入」。"
      right={<div className="flex gap-2">
        <Button variant="outline" onClick={importPreset}><Download className="size-4" />导入预置内网模型</Button>
        <Button variant="outline" onClick={() => setProviders([...providers, { id: '', name: '', baseUrl: '', api: 'openai-completions', models: [] }])}><Plus className="size-4" />添加 provider</Button>
        <Button onClick={save} disabled={saving}>保存</Button>
      </div>} />
    <Alert><AlertDescription>
      默认模型：{def ? <Badge variant="secondary" className="font-mono">{def.provider}/{def.model}</Badge> : <span className="text-destructive">未设置（Pi 将拒绝启动）</span>}
      <span className="ml-3 text-muted-foreground">Pi 目录：<span className="font-mono">{data.paths.agentDir}</span>。调用与测试均直连（API 主机自动加入 NO_PROXY）。</span>
    </AlertDescription></Alert>
    {providers.length === 0 && <p className="text-sm text-muted-foreground">还没有 provider，可点「导入预置内网模型」。</p>}
    {providers.map((p, i) => <ProviderCard key={i} p={p} apis={data.apis} def={def}
      onChange={np => { setProviders(ps => ps.map((x, j) => j === i ? np : x)); if (def?.provider === p.id && np.id !== p.id) setDef({ ...def, provider: np.id }) }}
      onRemove={() => { setProviders(ps => ps.filter((_, j) => j !== i)); if (def?.provider === p.id) setDef(null) }}
      onDefault={model => setDef({ provider: p.id, model })} />)}
  </div>
}
