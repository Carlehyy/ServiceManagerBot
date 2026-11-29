import { Fragment, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Plus, Trash2, PlugZap, Download, RefreshCw, Search, ChevronDown, ChevronRight, KeyRound, Server } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { EmptyState, PageHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'

/** 与后端一致：K = 1024 token。界面按 K 编辑，保存时换算成 token。 */
const K = 1024

/** 与后端 THINKING_LEVELS 一致的兜底（GET meta 缺失时使用）；键空间含 max。 */
const FALLBACK_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
/** 与后端 ASKABLE_APIS 一致：可走 HTTP 模型列表接口询问的协议。 */
const FALLBACK_ASKABLE_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
const FALLBACK_UNSUPPORTED_REASON = '该协议无法询问，需手工填写'
/** 发现结果缺数值字段时的兜底（与「添加模型」默认一致）。 */
const DEFAULT_CTX = 128 * K
const DEFAULT_IN = 120 * K
const DEFAULT_OUT = 16 * K

type InputKind = 'text' | 'image'
type ModelRow = {
  id: string
  name?: string
  contextWindow: number
  maxInput: number
  maxOutput: number
  /** Pi 输入类型：后端要求至少含 text。 */
  input?: InputKind[]
  /** 推理开关（Pi Model.reasoning）。 */
  reasoning?: boolean
  /** 可用推理档位（键空间含 max）。 */
  reasoningEfforts?: string[]
  /** 每模型默认档位，必须 ∈ reasoningEfforts。 */
  defaultEffort?: string
  /** 仅 openai-completions 生效：写 Pi compat.supportsReasoningEffort。 */
  supportsReasoningEffort?: boolean
}
type Provider = { id: string; name: string; baseUrl: string; api: string; apiKeySet?: boolean; apiKeyMask?: string; apiKey?: string; models: ModelRow[] }
type DefaultRef = { provider: string; model: string } | null
/** GET /models 的 meta：后端下发的档位键空间 / 可询问协议 / 不可询问原因。 */
type Meta = { thinkingLevels: string[]; askableApis: string[]; unsupportedReason: string }
type Resp = {
  config: { providers: Provider[]; defaultModel: DefaultRef }
  apis: string[]
  preset: { provider: Provider; defaultModel: DefaultRef }
  paths: { config: string; agentDir: string }
  meta?: Meta
}
type TestResult = { ok: boolean; status?: number; latencyMs: number; models?: string[]; reply?: string; error?: string }
/** 发现接口 POST /models/discover 返回的单个模型（数值字段可能缺失，前端兜底）。 */
type DiscoveredModel = {
  id: string
  name: string
  contextWindow?: number
  maxInput?: number
  maxOutput?: number
  input?: string[]
  reasoning?: boolean
}
/** 发现接口响应（与后端 DiscoveryResult 对齐）。 */
type DiscoveryResult = {
  ok: boolean
  discovered: boolean
  reason?: string | null
  models: DiscoveredModel[]
  status?: number
  latencyMs: number
  error?: string | null
}

const toK = (n: number) => Math.round((n / K) * 100) / 100
const fromK = (s: string) => Math.round(Number(s) * K)

function ProviderCard({ p, apis, def, meta, onChange, onRemove, onDefault }: {
  p: Provider
  apis: string[]
  def: DefaultRef
  meta: Meta
  onChange: (p: Provider) => void
  onRemove: () => void
  onDefault: (model: string) => void
}) {
  const [testing, setTesting] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [openDetail, setOpenDetail] = useState<number | null>(null)

  const levels: string[] = meta.thinkingLevels?.length ? meta.thinkingLevels : [...FALLBACK_THINKING_LEVELS]
  const askable = (meta.askableApis?.length ? meta.askableApis : [...FALLBACK_ASKABLE_APIS]).includes(p.api)
  const unsupportedReason = meta.unsupportedReason || FALLBACK_UNSUPPORTED_REASON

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

  /** 拉取可用模型（仅可询问协议；密钥空则后端沿用已存密钥，仍只写不回显）。 */
  const discover = async () => {
    setDiscovering(true)
    try {
      const r = await botApi<{ discovery: DiscoveryResult }>('POST', '/models/discover', { providerId: p.id, baseUrl: p.baseUrl, api: p.api, apiKey: p.apiKey || undefined })
      const d = r.discovery
      setDiscovery(d)
      setPicked(new Set())
      if (!d.ok) toast.error(`获取失败${d.status ? ` HTTP ${d.status}` : ''}：${d.reason || ''}${d.error ? `（${String(d.error).slice(0, 200)}）` : ''}`)
      else if (!d.discovered) toast.info(d.reason || unsupportedReason)
      else toast.success(`已获取 ${d.models.length} 个模型（${d.latencyMs}ms），勾选后点「添加所选」写入`)
    } catch (e: any) { toast.error(e.message) } finally { setDiscovering(false) }
  }

  const existing = new Set(p.models.map(m => m.id))
  const q = query.trim().toLowerCase()
  const filtered = (discovery?.models ?? []).filter(m =>
    !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q))

  /** 发现结果 → 模型行（网关给的 id/名称/窗口/最大输出/输入类型/推理预填，缺失字段兜底）。 */
  const toRow = (d: DiscoveredModel): ModelRow => {
    const contextWindow = d.contextWindow ?? DEFAULT_CTX
    const maxOutput = d.maxOutput ?? DEFAULT_OUT
    const maxInput = d.maxInput ?? Math.max(1, Math.min(DEFAULT_IN, contextWindow))
    const input = Array.from(new Set(['text', ...(d.input ?? [])])) as InputKind[]
    const row: ModelRow = { id: d.id, name: d.name || d.id, contextWindow, maxInput, maxOutput, input }
    if (d.reasoning === true) {
      row.reasoning = true
      row.reasoningEfforts = [...levels]
      row.defaultEffort = levels.includes('medium') ? 'medium' : levels[levels.length - 1]
      if (p.api === 'openai-completions') row.supportsReasoningEffort = true
    }
    return row
  }

  /** 添加所选：按 id 去重，已存在的行保留用户改过的值，不覆盖。 */
  const addSelected = () => {
    if (!discovery) return
    const add = discovery.models.filter(m => picked.has(m.id) && !existing.has(m.id))
    if (!add.length) { toast.info('没有可添加的模型（已存在的按 id 去重，保留原值）'); return }
    set({ models: [...p.models, ...add.map(toRow)] })
    toast.success(`已添加 ${add.length} 个模型`)
    setPicked(new Set())
  }

  const toggleImage = (m: ModelRow, i: number) =>
    setModel(i, { input: (m.input ?? ['text']).includes('image') ? (m.input ?? ['text']).filter(x => x !== 'image') : ['text', 'image'] })

  const toggleReasoning = (m: ModelRow, i: number) => {
    if (m.reasoning === true) {
      setModel(i, { reasoning: undefined, reasoningEfforts: undefined, defaultEffort: undefined, supportsReasoningEffort: undefined })
    } else {
      const patch: Partial<ModelRow> = {
        reasoning: true,
        reasoningEfforts: [...levels],
        defaultEffort: levels.includes('medium') ? 'medium' : levels[levels.length - 1],
      }
      if (p.api === 'openai-completions') patch.supportsReasoningEffort = true
      setModel(i, patch)
    }
  }

  const toggleEffort = (m: ModelRow, i: number, lv: string) => {
    const cur = m.reasoningEfforts ?? [...levels]
    if (cur.includes(lv)) {
      if (cur.length <= 1) { toast.error('推理档位至少保留一个'); return }
      const efforts = levels.filter(l => l !== lv && cur.includes(l))
      const def = efforts.includes(m.defaultEffort || 'medium') ? (m.defaultEffort || 'medium') : efforts[efforts.length - 1]
      setModel(i, { reasoningEfforts: efforts, defaultEffort: def })
    } else {
      const efforts = levels.filter(l => cur.includes(l) || l === lv)
      setModel(i, { reasoningEfforts: efforts })
    }
  }

  return <Card className="border-0 shadow-none">
    <CardContent className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div className="flex items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground"><Server className="size-[18px]" /></span>
          <div><h2 className="text-base font-bold">{p.name || '未命名 API'}</h2><p className="mt-0.5 font-mono text-[13px] text-muted-foreground">{p.id || '尚未设置 ID'} · {p.models.length} 个模型</p></div>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={p.apiKeySet ? 'default' : 'warning'}><KeyRound />{p.apiKeySet ? '密钥已配置' : '密钥未配置'}</Badge>
          <Button type="button" variant="destructive" size="sm" onClick={onRemove} title="移除此 API 及其模型"><Trash2 />移除 API</Button>
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <div className="space-y-1.5"><Label>API ID</Label><Input className="font-mono" value={p.id} onChange={e => set({ id: e.target.value })} placeholder="codeagent-llm" /></div>
        <div className="space-y-1.5"><Label>显示名称</Label><Input value={p.name} onChange={e => set({ name: e.target.value })} placeholder="便于识别的名称" /></div>
        <div className="space-y-1.5 md:col-span-2"><Label>API 地址</Label><Input className="font-mono" value={p.baseUrl} onChange={e => set({ baseUrl: e.target.value })} placeholder="http://host:port/v1" /></div>
        <div className="space-y-1.5"><Label>接口协议</Label>
          <select className="h-9 w-full rounded-full border border-input bg-card px-3 text-sm" value={p.api} onChange={e => set({ api: e.target.value })}>{apis.map(a => <option key={a} value={a}>{a}</option>)}</select>
        </div>
        <div className="space-y-1.5 md:col-span-2 xl:col-span-3"><Label>API 密钥</Label>
          <Input type="password" autoComplete="new-password" value={p.apiKey ?? ''} onChange={e => set({ apiKey: e.target.value })} placeholder={p.apiKeySet ? `${p.apiKeyMask}（不回显，留空则不修改）` : '输入密钥，保存后不回显'} />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
        <p className="text-xs text-muted-foreground">密钥只写不回显；连接测试与模型获取不会修改模型列表。</p>
        <div className="flex flex-wrap items-center gap-2">
          {askable ? <Button type="button" variant="outline" size="sm" onClick={discover} disabled={discovering}><RefreshCw className={discovering ? 'animate-spin' : ''} />获取可用模型</Button> : <span className="text-xs text-muted-foreground" title={unsupportedReason}>{unsupportedReason}，请手工添加模型</span>}
          <Button type="button" variant="outline" size="sm" onClick={() => test()} disabled={!!testing}><PlugZap />测试连接</Button>
        </div>
      </div>

      {discovery && <div className="space-y-2 rounded-md border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Search className="size-4 text-muted-foreground" />
          <Input className="max-w-64" placeholder="按 id / 名称过滤" value={query} onChange={e => setQuery(e.target.value)} />
          <span className="text-xs text-muted-foreground">
            {discovery.discovered
              ? `服务端 ${discovery.models.length} 个模型（${discovery.latencyMs}ms）`
              : discovery.reason || unsupportedReason}
          </span>
          <div className="ml-auto flex gap-2">
            <Button type="button" size="sm" onClick={addSelected} disabled={picked.size === 0}>添加所选（{picked.size}）</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setDiscovery(null)}>关闭</Button>
          </div>
        </div>
        {discovery.discovered && <div className="max-h-72 overflow-y-auto rounded-md border">
          <Table className="min-w-[860px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10" />
                <TableHead>模型 ID</TableHead>
                <TableHead>名称</TableHead>
                <TableHead className="w-24">上下文 (K)</TableHead>
                <TableHead className="w-24">最大输出 (K)</TableHead>
                <TableHead className="w-24">输入类型</TableHead>
                <TableHead className="w-14">推理</TableHead>
                <TableHead className="w-20">状态</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.length === 0 && <TableRow><TableCell colSpan={8} className="text-sm text-muted-foreground">没有匹配的模型</TableCell></TableRow>}
              {filtered.map(dm => {
                const has = existing.has(dm.id)
                return <TableRow key={dm.id}>
                  <TableCell>
                    <Checkbox checked={picked.has(dm.id)} disabled={has}
                      onCheckedChange={v => {
                        const np = new Set(picked)
                        if (v === true) np.add(dm.id); else np.delete(dm.id)
                        setPicked(np)
                      }} />
                  </TableCell>
                  <TableCell className="font-mono text-xs">{dm.id}</TableCell>
                  <TableCell className="text-sm">{dm.name}</TableCell>
                  <TableCell className="text-sm">{dm.contextWindow != null ? toK(dm.contextWindow) : '—'}</TableCell>
                  <TableCell className="text-sm">{dm.maxOutput != null ? toK(dm.maxOutput) : '—'}</TableCell>
                  <TableCell className="text-sm">{(dm.input && dm.input.length ? dm.input : ['text']).join('+')}</TableCell>
                  <TableCell className="text-sm">{dm.reasoning === true ? '是' : '—'}</TableCell>
                  <TableCell>{has ? <Badge variant="secondary">已存在</Badge> : <span className="text-xs text-muted-foreground">可添加</span>}</TableCell>
                </TableRow>
              })}
            </TableBody>
          </Table>
        </div>}
        <p className="text-xs text-muted-foreground">勾选后点「添加所选」才写入模型行；已存在的模型按 id 去重，保留你已改过的值，不会被覆盖。</p>
      </div>}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div><h3 className="text-sm font-bold">模型列表</h3><p className="mt-1 text-[13px] leading-5 text-muted-foreground">设置上下文与输出上限，展开单项配置输入类型和推理档位。</p></div>
        <Badge variant="outline">1 K = 1024 token</Badge>
      </div>
      <Table className="min-w-[1040px]">
        <TableHeader>
          <TableRow>
            <TableHead>模型 ID</TableHead>
            <TableHead className="w-32">上下文窗口 (K)</TableHead>
            <TableHead className="w-32">最大输入 (K)</TableHead>
            <TableHead className="w-32">最大输出 (K)</TableHead>
            <TableHead className="w-16">默认</TableHead>
            <TableHead className="w-48">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {p.models.length === 0 && <TableRow><TableCell colSpan={6} className="text-sm text-muted-foreground">暂无模型</TableCell></TableRow>}
          {p.models.map((m, i) => {
            const detail = openDetail === i
            return <Fragment key={i}>
              <TableRow>
                <TableCell>
                  <Input className="min-w-64 font-mono" value={m.id} onChange={e => setModel(i, { id: e.target.value })} />
                  {m.name && m.name !== m.id && <div className="mt-1 text-xs text-muted-foreground">{m.name}</div>}
                </TableCell>
                <TableCell><Input type="number" value={toK(m.contextWindow)} onChange={e => setModel(i, { contextWindow: fromK(e.target.value) })} /></TableCell>
                <TableCell><Input type="number" value={toK(m.maxInput)} onChange={e => setModel(i, { maxInput: fromK(e.target.value) })} /></TableCell>
                <TableCell><Input type="number" value={toK(m.maxOutput)} onChange={e => setModel(i, { maxOutput: fromK(e.target.value) })} /></TableCell>
                <TableCell><input type="radio" name="default-model" checked={def?.provider === p.id && def?.model === m.id} onChange={() => onDefault(m.id)} /></TableCell>
                <TableCell><div className="flex gap-1">
                  <Button type="button" variant="ghost" size="sm" disabled={!!testing || !m.id} onClick={() => test(m.id)} title="发送一次极小对话测试"><PlugZap />{testing === m.id ? '测试中' : '测试'}</Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setOpenDetail(detail ? null : i)} title="输入类型与推理档位" aria-expanded={detail}>
                    {detail ? <ChevronDown /> : <ChevronRight />}配置
                  </Button>
                  <Button type="button" variant="ghost" size="icon-sm" title="移除模型" onClick={() => { set({ models: p.models.filter((_, j) => j !== i) }); if (openDetail === i) setOpenDetail(null) }}><Trash2 className="text-destructive" /></Button>
                </div></TableCell>
              </TableRow>
              {detail && <TableRow>
                <TableCell colSpan={6} className="bg-muted/30">
                  <div className="space-y-3 py-2">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                      <span className="text-sm font-medium">输入类型</span>
                      <label className="flex items-center gap-1.5 text-sm" title="Pi 要求输入类型必须至少包含 text，文本不可取消">
                        <Checkbox checked disabled /> 文本
                      </label>
                      <label className="flex items-center gap-1.5 text-sm">
                        <Checkbox checked={(m.input ?? ['text']).includes('image')} onCheckedChange={() => toggleImage(m, i)} /> 图片
                      </label>
                      <span className="text-xs text-muted-foreground">输入类型声明已保存并交给 Pi；当前会话默认仍以文本为主，不代表群/私聊已支持图片理解</span>
                    </div>
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <span className="text-sm font-medium">推理等级</span>
                        <label className="flex items-center gap-1.5 text-sm">
                          <Switch checked={m.reasoning === true} onCheckedChange={() => toggleReasoning(m, i)} /> 启用推理
                        </label>
                        {m.reasoning === true && p.api === 'openai-completions' && (
                          <label className="flex items-center gap-1.5 text-sm" title="自定义网关可能不声明 reasoning_effort 支持，导致 Pi 不发 reasoning_effort；需要时打开此开关">
                            <Checkbox checked={m.supportsReasoningEffort === true}
                              onCheckedChange={v => setModel(i, { supportsReasoningEffort: v === true ? true : undefined })} />
                            compat.supportsReasoningEffort
                          </label>
                        )}
                      </div>
                      {m.reasoning === true && (() => {
                        const efforts = m.reasoningEfforts ?? [...levels]
                        const def = m.defaultEffort || (efforts.includes('medium') ? 'medium' : efforts[efforts.length - 1])
                        return <>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                            <span className="text-sm">可用档位：</span>
                            {levels.map(lv => (
                              <label key={lv} className="flex items-center gap-1.5 text-sm">
                                <Checkbox checked={efforts.includes(lv)} onCheckedChange={() => toggleEffort(m, i, lv)} /> {lv}
                              </label>
                            ))}
                            <span className="text-sm">默认档位：</span>
                            <select className="h-8 rounded-full border border-input bg-card px-2 text-sm" value={def}
                              onChange={e => setModel(i, { defaultEffort: e.target.value })}>
                              {efforts.map(lv => <option key={lv} value={lv}>{lv}</option>)}
                            </select>
                          </div>
                          <ul className="ml-4 list-disc space-y-0.5 text-xs text-muted-foreground">
                            <li>已向 Pi 下发：保存后推理配置写入 Pi 受控目录 models.json，Pi 新建会话按「默认档位」传入（已有会话不热切换）。</li>
                            <li>内网网关是否兑现（如 GLM-5.3 + max）取决于网关，不保证出现思考过程。</li>
                            <li>若所选档位被协议/模型裁掉（如部分协议去掉 xhigh/max），Pi 将降为可支持的最高档，而不是按原值假保存。</li>
                          </ul>
                        </>
                      })()}
                    </div>
                  </div>
                </TableCell>
              </TableRow>}
            </Fragment>
          })}
        </TableBody>
      </Table>
      <Button type="button" variant="outline" size="sm" onClick={() => set({ models: [...p.models, { id: '', contextWindow: 128 * K, maxInput: 120 * K, maxOutput: 16 * K, input: ['text'] }] })}><Plus className="size-4" />添加模型</Button>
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
  if (!data) return <Skeleton className="h-64" />
  const meta: Meta = data.meta ?? { thinkingLevels: [...FALLBACK_THINKING_LEVELS], askableApis: [...FALLBACK_ASKABLE_APIS], unsupportedReason: FALLBACK_UNSUPPORTED_REASON }
  return <div className="space-y-5">
    <PageHead title="模型配置"
      right={<div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
        <Button variant="outline" onClick={importPreset}><Download />导入预置模型</Button>
        <Button variant="outline" onClick={() => setProviders([...providers, { id: '', name: '', baseUrl: '', api: 'openai-completions', models: [] }])}><Plus />添加 API</Button>
        <Button className="col-span-2 sm:col-span-1" onClick={save} disabled={saving}>{saving ? '保存中…' : '保存全部配置'}</Button>
      </div>} />
    <div className="flex flex-col gap-2 rounded-lg border bg-card px-4 py-3 text-xs sm:flex-row sm:items-center">
      <span className="font-medium">当前默认模型</span>
      {def ? <Badge variant="secondary" className="font-mono">{def.provider} / {def.model}</Badge> : <span className="text-destructive">未设置，Pi 将拒绝启动</span>}
      <span className="text-muted-foreground sm:ml-auto" title={data.paths.agentDir}>保存后同步至 Pi 受控目录</span>
    </div>
    {providers.length === 0 && <EmptyState title="还没有模型 API" desc="可添加自定义 API，或导入预置内网模型。" action={<Button variant="outline" onClick={importPreset}><Download />导入预置模型</Button>} />}
    {providers.map((p, i) => <ProviderCard key={i} p={p} apis={data.apis} def={def} meta={meta}
      onChange={np => { setProviders(ps => ps.map((x, j) => j === i ? np : x)); if (def?.provider === p.id && np.id !== p.id) setDef({ ...def, provider: np.id }) }}
      onRemove={() => { setProviders(ps => ps.filter((_, j) => j !== i)); if (def?.provider === p.id) setDef(null) }}
      onDefault={model => setDef({ provider: p.id, model })} />)}
  </div>
}
