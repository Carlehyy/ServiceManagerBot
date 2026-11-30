import { Fragment, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, ChevronDown, ChevronRight, KeyRound, Loader2, Plus, PlugZap, RefreshCw, Save, Search, Server, Trash2, Undo2 } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { EmptyState, PageHead } from '@/components/layout'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  K,
  PI_APIS,
  THINKING_LEVELS,
  applySaveResponse,
  buildCardPayload,
  cardMarker,
  cardSummary,
  cardsFromConfig,
  createModelRow,
  createProviderDraft,
  defaultRefFor,
  describeSaveError,
  errorCode,
  fromK,
  hasUnsavedChanges,
  isCardDirty,
  mergePolledConfig,
  nextCardUid,
  persistedDefaultRef,
  removeApiImpact,
  removeApiLockReason,
  removingModelClearsDefault,
  replaceWithServer,
  saveOutcome,
  toK,
  validateDraft,
} from './models-flow'
import type {
  ApiConfig,
  ApiProviderDraft,
  CardDraft,
  CardMarker,
  DefaultRef,
  EditorState,
  InputKind,
  ModelRow,
  SaveResponse,
} from './models-flow'

/** 与后端 THINKING_LEVELS 一致的兜底（GET meta 缺失时使用）；键空间含 max。 */
const FALLBACK_THINKING_LEVELS = [...THINKING_LEVELS]
/** 与后端 ASKABLE_APIS 一致：可走 HTTP 模型列表接口询问的协议。 */
const FALLBACK_ASKABLE_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
const FALLBACK_UNSUPPORTED_REASON = '该协议无法询问，需手工填写'
/** 发现结果缺数值字段时的兜底（与「添加模型」默认一致）。 */
const DEFAULT_CTX = 128 * K
const DEFAULT_IN = 120 * K
const DEFAULT_OUT = 16 * K
/**
 * 协议能力说明（与后端 apps/smbot/src/agent/pi/models.ts 的 PI_APIS / ASKABLE_APIS 对齐）：
 * 可询问的协议能走 HTTP 模型列表接口；google-generative-ai 无法询问，模型需手工填写。
 */
const API_CAPABILITY: Record<string, { askable: boolean; note: string }> = {
  'openai-completions': { askable: true, note: 'OpenAI 兼容（/chat/completions）；可询问模型列表，自定义网关支持 reasoning_effort 兼容开关' },
  'openai-responses': { askable: true, note: 'OpenAI Responses API；可询问模型列表' },
  'anthropic-messages': { askable: true, note: 'Anthropic Messages API；可询问模型列表' },
  'google-generative-ai': { askable: false, note: 'Google Gemini；无法询问模型列表，需手工填写模型' },
}
const apiCapability = (api: string) =>
  API_CAPABILITY[api] ?? { askable: false, note: '未知协议：保存时后端只接受 PI_APIS 内的四种协议' }
/** 数字列（K 值）：表头、单元格、输入框共用同一套右对齐 + 等宽数字，保证表头与内容不产生视觉错位。 */
const NUMERIC_CELL = 'text-right'
/** 输入框默认 px-4 + 1px 边框，比表头标题右缘多 5px；用 px-0 让数字右缘与表头标题右缘对齐（消除错位）。 */
const NUMERIC_INPUT = 'px-0 text-right font-numeric'
/** 操作列：宽度钉死（不随「测试/测试中」等文案变化），内容右对齐（对齐 SessionsPage/RunsView 惯例）。 */
const ACTION_COL = 'w-48 text-right'

/** 保存/删除失败：把原因写进卡片错误区、展开卡片并 toast 首行。 */
function cardErrorText(info: ReturnType<typeof describeSaveError>): string {
  return `${info.title}：${info.text}`
}

type Meta = { thinkingLevels: string[]; askableApis: string[]; unsupportedReason: string }
type Resp = {
  config: ApiConfig
  apis: string[]
  paths: { config: string; agentDir: string }
  meta?: Meta
  revision: string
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

const EMPTY_STATE: EditorState = {
  baseline: { config: { providers: [], defaultModel: null }, revision: '' },
  cards: [],
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function ProviderCard({
  card,
  apis,
  def,
  meta,
  saving,
  error,
  expanded,
  dirty,
  marker,
  removeLockReason,
  onToggle,
  onChange,
  onSave,
  onRequestRemove,
  onUndoRemove,
  onDefault,
  onRequestRemoveModel,
}: {
  card: CardDraft
  apis: string[]
  def: DefaultRef
  meta: Meta
  saving: boolean
  error?: string
  expanded: boolean
  dirty: boolean
  marker: CardMarker
  /** 非空表示本卡「移除 API」被锁定（至少保留一张卡片），作为禁用原因展示。 */
  removeLockReason: string | null
  onToggle: () => void
  onChange: (draft: ApiProviderDraft) => void
  onSave: () => void
  onRequestRemove: () => void
  onUndoRemove: () => void
  onDefault: (model: string) => void
  /** 删除单行模型：页面统一走确认对话框（避免点了就消失）。 */
  onRequestRemoveModel: (modelId: string) => void
}) {
  const p = card.draft
  const removed = p.removed === true
  const summary = cardSummary(p, def)
  const panelId = `models-panel-${card.uid}`
  const apiInfo = apiCapability(p.api)

  const [testing, setTesting] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [openDetail, setOpenDetail] = useState<string | null>(null)

  const levels: string[] = meta.thinkingLevels?.length ? meta.thinkingLevels : FALLBACK_THINKING_LEVELS
  const askable = (meta.askableApis?.length ? meta.askableApis : [...FALLBACK_ASKABLE_APIS]).includes(p.api)
  const unsupportedReason = meta.unsupportedReason || FALLBACK_UNSUPPORTED_REASON
  const protocols = p.api && !apis.includes(p.api) ? [...apis, p.api] : apis

  const set = (patch: Partial<ApiProviderDraft>) => onChange({ ...p, ...patch })
  const setModel = (i: number, patch: Partial<ModelRow>) =>
    set({ models: p.models.map((m, j) => (j === i ? { ...m, ...patch } : m)) })

  const test = async (model?: string) => {
    setTesting(model ?? '__models__')
    try {
      const r = await botApi<{ result: TestResult }>('POST', '/models/test', {
        providerId: p.id,
        model,
        baseUrl: p.baseUrl,
        api: p.api,
        apiKey: p.apiKey || undefined,
      })
      const t = r.result
      if (t.ok) {
        toast.success(
          model
            ? `${model} 可用（${t.latencyMs}ms）：${t.reply || '空回复'}`
            : `连接成功（${t.latencyMs}ms），服务端 ${t.models?.length ?? 0} 个模型`,
        )
      } else {
        toast.error(`连接失败${t.status ? ` HTTP ${t.status}` : ''}：${t.error || ''}`)
      }
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setTesting('')
    }
  }

  /** 拉取可用模型（仅可询问协议；密钥空则后端沿用已存密钥，仍只写不回显）。 */
  const discover = async () => {
    setDiscovering(true)
    try {
      const r = await botApi<{ discovery: DiscoveryResult }>('POST', '/models/discover', {
        providerId: p.id,
        baseUrl: p.baseUrl,
        api: p.api,
        apiKey: p.apiKey || undefined,
      })
      const d = r.discovery
      setDiscovery(d)
      setPicked(new Set())
      if (!d.ok) {
        toast.error(`获取失败${d.status ? ` HTTP ${d.status}` : ''}：${d.reason || ''}${d.error ? `（${String(d.error).slice(0, 200)}）` : ''}`)
      } else if (!d.discovered) {
        toast.info(d.reason || unsupportedReason)
      } else {
        toast.success(`已获取 ${d.models.length} 个模型（${d.latencyMs}ms），勾选后点「添加所选」写入`)
      }
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setDiscovering(false)
    }
  }

  const existing = new Set(p.models.map((m) => m.id))
  const q = query.trim().toLowerCase()
  const filtered = (discovery?.models ?? []).filter(
    (m) => !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q),
  )

  /** 发现结果 → 模型行（网关给的 id/名称/窗口/最大输出/输入类型/推理预填，缺失字段兜底）。 */
  const toRow = (d: DiscoveredModel): ModelRow => {
    const contextWindow = d.contextWindow ?? DEFAULT_CTX
    const maxOutput = d.maxOutput ?? DEFAULT_OUT
    const maxInput = d.maxInput ?? Math.max(1, Math.min(DEFAULT_IN, contextWindow))
    const input = Array.from(new Set(['text', ...(d.input ?? [])])) as InputKind[]
    const row = createModelRow({ id: d.id, name: d.name || d.id, contextWindow, maxInput, maxOutput, input })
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
    const add = discovery.models.filter((m) => picked.has(m.id) && !existing.has(m.id))
    if (!add.length) {
      toast.info('没有可添加的模型（已存在的按 id 去重，保留原值）')
      return
    }
    set({ models: [...p.models, ...add.map(toRow)] })
    toast.success(`已添加 ${add.length} 个模型`)
    setPicked(new Set())
  }

  const toggleImage = (m: ModelRow, i: number) =>
    setModel(i, {
      input: (m.input ?? ['text']).includes('image')
        ? (m.input ?? ['text']).filter((x) => x !== 'image')
        : ['text', 'image'],
    })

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
      if (cur.length <= 1) {
        toast.error('推理档位至少保留一个')
        return
      }
      const efforts = levels.filter((l) => l !== lv && cur.includes(l))
      const def = efforts.includes(m.defaultEffort || 'medium') ? (m.defaultEffort || 'medium') : efforts[efforts.length - 1]
      setModel(i, { reasoningEfforts: efforts, defaultEffort: def })
    } else {
      const efforts = levels.filter((l) => cur.includes(l) || l === lv)
      setModel(i, { reasoningEfforts: efforts })
    }
  }

  const saveLabel = saving ? '保存中…' : removed ? '保存删除' : '保存'
  const defaultDisabled = card.isNew || removed || saving
  const removeLocked = removeLockReason !== null

  return (
    <Card className="min-w-0 gap-0 overflow-hidden py-0">
      <div className="flex flex-wrap items-center gap-3 p-4">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="shrink-0 text-muted-foreground">
            {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
          </span>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
            <Server className="size-[18px]" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-base font-bold">{p.name || p.id || '未命名 API'}</span>
              {marker === '新增' && <Badge variant="info">新增</Badge>}
              {marker === '已编辑' && <Badge variant="warning">已编辑</Badge>}
              {removed && <Badge variant="destructive">待删除</Badge>}
              {summary.isDefault && <Badge variant="default">默认</Badge>}
              <Badge
                variant={summary.keyState === '已配置' ? 'secondary' : summary.keyState === '待清除' ? 'destructive' : 'warning'}
                title={
                  summary.keyState === '已配置'
                    ? '已保存密钥（只写不回显）'
                    : summary.keyState === '待清除'
                      ? '已勾选清除密钥：保存后该 API 将没有密钥'
                      : '尚未配置密钥'
                }
              >
                <KeyRound />
                {summary.keyState}
              </Badge>
            </span>
            <span className="mt-0.5 block truncate font-mono text-[13px] text-muted-foreground">
              {p.id || '尚未设置 ID'} · {summary.modelCount} 个模型 · {p.api || '未选择协议'}
            </span>
          </span>
        </button>
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          {removed ? (
            <>
              <Button type="button" variant="outline" size="sm" onClick={onUndoRemove}>
                <Undo2 />
                撤销
              </Button>
              <Button type="button" variant="destructive" size="sm" onClick={onSave} disabled={saving}>
                <Trash2 />
                {saveLabel}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={onRequestRemove}
                disabled={removeLocked}
                title={removeLockReason ?? `移除此 API 及其 ${summary.modelCount} 个模型（先标记待删除，保存后才生效）`}
              >
                <Trash2 />
                移除 API
              </Button>
              <Button type="button" size="sm" onClick={onSave} disabled={saving || !dirty} title={!dirty ? '没有未保存修改' : undefined}>
                <Save />
                {saveLabel}
              </Button>
            </>
          )}
        </div>
      </div>
      {removeLocked && !removed && (
        <p className="px-4 pb-3 text-xs text-muted-foreground" role="note">
          无法移除：{removeLockReason}
        </p>
      )}

      <div
        id={panelId}
        role="region"
        aria-label={`${p.name || p.id || 'API'} 配置`}
        hidden={!expanded}
        className="min-w-0 space-y-5 border-t p-4"
      >
          {error && (
            <div role="alert" className="whitespace-pre-line rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
          {removed && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              此 API 已标记待删除：点「保存删除」后从平台配置与 Pi 受控目录移除，保存前可点「撤销」恢复。
            </div>
          )}

          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <div className="space-y-1.5">
              <Label>API ID</Label>
              <Input className="font-mono" value={p.id} onChange={(e) => set({ id: e.target.value })} placeholder="codeagent-llm" aria-describedby={`${panelId}-id-rule`} />
              <p id={`${panelId}-id-rule`} className="text-xs text-muted-foreground">
                小写字母/数字/._-，以字母或数字开头，最长 64 位；会作为 Pi 的密钥环境变量名（SMBOT_PI_KEY_&lt;ID 大写&gt;）。改名时已保存的密钥会随之迁移，无需重新输入。
              </p>
            </div>
            <div className="space-y-1.5">
              <Label>显示名称</Label>
              <Input value={p.name} onChange={(e) => set({ name: e.target.value })} placeholder="便于识别的名称" />
            </div>
            <div className="space-y-1.5 md:col-span-2">
              <Label>API 地址</Label>
              <Input className="font-mono" value={p.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="http://host:port/v1" />
            </div>
            <div className="space-y-1.5">
              <Label>接口协议</Label>
              <select
                className="h-9 w-full rounded-full border border-input bg-card px-3 text-sm"
                value={p.api}
                onChange={(e) => set({ api: e.target.value })}
                aria-describedby={`${panelId}-api-note`}
              >
                {protocols.map((a) => (
                  <option key={a} value={a}>
                    {a}
                    {apiCapability(a).askable ? ' · 可询问模型列表' : ' · 需手工填模型'}
                  </option>
                ))}
              </select>
              <p id={`${panelId}-api-note`} className="text-xs text-muted-foreground">
                {apiInfo.note}
              </p>
            </div>
            <div className="space-y-1.5 md:col-span-2 xl:col-span-3">
              <Label>API 密钥</Label>
              <Input
                type="password"
                autoComplete="new-password"
                value={p.apiKey ?? ''}
                disabled={p.clearKey === true}
                onChange={(e) => set({ apiKey: e.target.value, clearKey: false })}
                placeholder={p.apiKeySet ? `${p.apiKeyMask || '••••••••'}（不回显，留空则不修改）` : '输入密钥，保存后不回显'}
              />
              {p.apiKeySet === true && (
                <label
                  className={cn(
                    'mt-2 flex items-center gap-2 text-xs',
                    p.clearKey === true ? 'font-bold text-destructive' : 'text-muted-foreground',
                  )}
                >
                  <Checkbox
                    checked={p.clearKey === true}
                    onCheckedChange={(v) => set({ clearKey: v === true, apiKey: '' })}
                  />
                  清除已保存的密钥
                  {p.clearKey === true && <span className="font-medium">（保存后该 API 无密钥，鉴权会失败）</span>}
                </label>
              )}
            </div>
          </div>

          {removed ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              <p className="font-bold">删除这张 API 卡片会同时发生：</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                <li>该 API 下 {p.models.length} 个模型会一并删除，Pi 侧 models.json 里的对应 provider 一并移除。</li>
                <li>若它是默认模型所在 API：默认模型会被清空，之后每次 Agent 会话都会失败（后台报「未设置默认模型」），需要重新指定并保存。</li>
                <li>「保存删除」后不可撤销；保存前可以点「撤销」恢复。</li>
              </ul>
            </div>
          ) : (
            <div className="rounded-md border border-warning/30 bg-warning-surface/50 p-3 text-xs">
              <p className="font-bold">保存这张 API 卡片的后果</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
                <li>
                  删除本卡片下的模型：保存后该模型行从平台与 Pi 一并移除；
                  {summary.isDefault ? '其中包含当前默认模型，保存后默认模型会被清空，每次 Agent 会话都会失败，需要重新指定。' : '若删到默认模型，保存后默认模型会被清空，之后每次 Agent 会话都会失败。'}
                </li>
                <li>勾选「清除已保存的密钥」：保存后该 API 没有密钥，调用会被鉴权拒绝；密钥只写不回显。</li>
                <li>保存后立即同步到 Pi 受控目录；Pi 同步失败时平台仍算已保存，5s 同步器会自动重试。</li>
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
            <p className="text-xs text-muted-foreground">密钥只写不回显；连接测试与模型获取不会修改模型列表。</p>
            <div className="flex flex-wrap items-center gap-2">
              {askable ? (
                <Button type="button" variant="outline" size="sm" onClick={discover} disabled={discovering}>
                  <RefreshCw className={discovering ? 'animate-spin' : ''} />
                  获取可用模型
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground" title={unsupportedReason}>
                  {unsupportedReason}，请手工添加模型
                </span>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => test()} disabled={!!testing}>
                <PlugZap />
                测试连接
              </Button>
            </div>
          </div>

          {discovery && (
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Search className="size-4 text-muted-foreground" />
                <Input className="max-w-64" placeholder="按 id / 名称过滤" value={query} onChange={(e) => setQuery(e.target.value)} />
                <span className="text-xs text-muted-foreground">
                  {discovery.discovered
                    ? `服务端 ${discovery.models.length} 个模型（${discovery.latencyMs}ms）`
                    : discovery.reason || unsupportedReason}
                </span>
                <div className="ml-auto flex gap-2">
                  <Button type="button" size="sm" onClick={addSelected} disabled={picked.size === 0}>
                    添加所选（{picked.size}）
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => setDiscovery(null)}>
                    关闭
                  </Button>
                </div>
              </div>
              {discovery.discovered && (
                <div className="max-h-72 overflow-auto rounded-md border">
                  <Table className="min-w-[860px]">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10" />
                        <TableHead>模型 ID</TableHead>
                        <TableHead>名称</TableHead>
                        <TableHead className={cn('w-24', NUMERIC_CELL)}>上下文 (K)</TableHead>
                        <TableHead className={cn('w-24', NUMERIC_CELL)}>最大输出 (K)</TableHead>
                        <TableHead className="w-24">输入类型</TableHead>
                        <TableHead className="w-14">推理</TableHead>
                        <TableHead className="w-20">状态</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filtered.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={8} className="text-sm text-muted-foreground">
                            没有匹配的模型
                          </TableCell>
                        </TableRow>
                      )}
                      {filtered.map((dm) => {
                        const has = existing.has(dm.id)
                        return (
                          <TableRow key={dm.id}>
                            <TableCell>
                              <Checkbox
                                checked={picked.has(dm.id)}
                                disabled={has}
                                onCheckedChange={(v) => {
                                  const np = new Set(picked)
                                  if (v === true) np.add(dm.id)
                                  else np.delete(dm.id)
                                  setPicked(np)
                                }}
                              />
                            </TableCell>
                            <TableCell className="font-mono text-xs">{dm.id}</TableCell>
                            <TableCell className="text-sm">{dm.name}</TableCell>
                            <TableCell className={cn('font-numeric text-sm', NUMERIC_CELL)}>{dm.contextWindow != null ? toK(dm.contextWindow) : '—'}</TableCell>
                            <TableCell className={cn('font-numeric text-sm', NUMERIC_CELL)}>{dm.maxOutput != null ? toK(dm.maxOutput) : '—'}</TableCell>
                            <TableCell className="text-sm">{(dm.input && dm.input.length ? dm.input : ['text']).join('+')}</TableCell>
                            <TableCell className="text-sm">{dm.reasoning === true ? '是' : '—'}</TableCell>
                            <TableCell>
                              {has ? <Badge variant="secondary">已存在</Badge> : <span className="text-xs text-muted-foreground">可添加</span>}
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                勾选后点「添加所选」才写入模型行；已存在的模型按 id 去重，保留你已改过的值，不会被覆盖。
              </p>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold">模型列表</h3>
                <p className="mt-1 text-[13px] leading-5 text-muted-foreground">设置上下文与输出上限，展开单项配置输入类型和推理档位。</p>
                {card.isNew && <p className="mt-1 text-xs text-muted-foreground">先保存该 API 才能设为默认模型。</p>}
              </div>
              <Badge variant="outline" title="此处填 K（1024 token）：128 = 131072 token">
                1 K = 1024 token
              </Badge>
            </div>

            <div className="space-y-2 rounded-lg bg-muted/40 p-3 text-xs">
              <p className="font-bold">三个数值字段各自的作用</p>
              <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                <li>
                  上下文窗口：仅作平台侧的声明与约束（最大输入不能大于它），<span className="font-bold text-foreground">不下发给 Pi</span>，改它不会影响 Pi 的上下文预算。
                </li>
                <li>
                  最大输入：<span className="font-bold text-foreground">这才是 Pi 的 contextWindow</span>（同时作为压缩阈值）。想让 Pi 多装上下文，要调大这一列。
                </li>
                <li>最大输出：Pi 的 maxTokens，即单次回复的输出上限。</li>
                <li>三列都按 K 填写：128 表示 128 × 1024 = 131072 token。</li>
              </ul>
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer font-medium text-foreground">在 Pi 侧直接改 models.json 会怎样？</summary>
                <p className="mt-1 pl-4">
                  平台配置是唯一来源，5 秒同步器会把 Pi 受控目录的 models.json 覆盖回平台配置：手工改动会在几秒内被覆盖（日志出现「模型配置已更新并同步到 Pi」）。
                  请始终在本页修改并保存。
                </p>
              </details>
            </div>

            {/* 表格容器自带 rounded-lg bg-card，与 Card 叠成双层边框/底色；外层容器贴平并去掉圆角（不改共享 table.tsx）。 */}
            <div className="[&_[data-slot=table-container]]:rounded-none">
            <Table className="min-w-[1040px]">
              <TableHeader>
                <TableRow>
                  <TableHead>模型 ID</TableHead>
                  <TableHead className={cn('w-32', NUMERIC_CELL)}>上下文窗口 (K)</TableHead>
                  <TableHead className={cn('w-32', NUMERIC_CELL)}>最大输入 (K)</TableHead>
                  <TableHead className={cn('w-32', NUMERIC_CELL)}>最大输出 (K)</TableHead>
                  <TableHead className="w-16 text-center">默认</TableHead>
                  <TableHead className={ACTION_COL}>操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {p.models.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-sm text-muted-foreground">
                      暂无模型
                    </TableCell>
                  </TableRow>
                )}
                {p.models.map((m, i) => {
                  const rowKey = m.rowKey ?? m.id
                  const detail = openDetail === rowKey
                  const rowTesting = testing === m.id && Boolean(m.id)
                  return (
                    <Fragment key={rowKey}>
                      <TableRow>
                        <TableCell>
                          <Input className="min-w-64 font-mono" value={m.id} onChange={(e) => setModel(i, { id: e.target.value })} />
                          {m.name && m.name !== m.id && <div className="mt-1 text-xs text-muted-foreground">{m.name}</div>}
                        </TableCell>
                        <TableCell className={NUMERIC_CELL}>
                          <Input
                            type="number"
                            className={NUMERIC_INPUT}
                            value={toK(m.contextWindow)}
                            onChange={(e) => setModel(i, { contextWindow: fromK(e.target.value) })}
                            aria-label={`${m.id || '该模型'} 上下文窗口（K）`}
                          />
                        </TableCell>
                        <TableCell className={NUMERIC_CELL}>
                          <Input
                            type="number"
                            className={NUMERIC_INPUT}
                            value={toK(m.maxInput)}
                            onChange={(e) => setModel(i, { maxInput: fromK(e.target.value) })}
                            aria-label={`${m.id || '该模型'} 最大输入（K，Pi 的 contextWindow）`}
                          />
                        </TableCell>
                        <TableCell className={NUMERIC_CELL}>
                          <Input
                            type="number"
                            className={NUMERIC_INPUT}
                            value={toK(m.maxOutput)}
                            onChange={(e) => setModel(i, { maxOutput: fromK(e.target.value) })}
                            aria-label={`${m.id || '该模型'} 最大输出（K，Pi 的 maxTokens）`}
                          />
                        </TableCell>
                        <TableCell className="text-center">
                          <span title={card.isNew ? '先保存该 API 再设为默认' : '设为默认并立即保存该卡'}>
                            <input
                              type="radio"
                              name={`default-model-${card.uid}`}
                              aria-label={`把 ${m.id || '该模型'} 设为默认模型`}
                              checked={def?.provider === p.id && def?.model === m.id}
                              disabled={defaultDisabled}
                              onChange={() => onDefault(m.id)}
                            />
                          </span>
                        </TableCell>
                        <TableCell className={ACTION_COL}>
                          <div className="flex justify-end gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="min-w-[4.5rem]"
                              disabled={!!testing || !m.id}
                              onClick={() => test(m.id)}
                              title="发送一次极小对话测试"
                              aria-busy={rowTesting}
                            >
                              {rowTesting ? <Loader2 className="animate-spin" /> : <PlugZap />}
                              测试
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setOpenDetail(detail ? null : rowKey)}
                              title="输入类型与推理档位"
                              aria-expanded={detail}
                            >
                              {detail ? <ChevronDown /> : <ChevronRight />}配置
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              title="移除模型"
                              aria-label={`移除模型 ${m.id || '未命名'}`}
                              onClick={() => onRequestRemoveModel(m.id)}
                            >
                              <Trash2 />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                      {detail && (
                        <TableRow>
                          <TableCell colSpan={6} className="bg-muted/30">
                            <div className="space-y-4 py-1">
                              <div className="flex flex-wrap items-center gap-4">
                                <label className="flex items-center gap-2 text-sm">
                                  <Checkbox checked={(m.input ?? ['text']).includes('image')} onCheckedChange={() => toggleImage(m, i)} />
                                  支持图片输入
                                </label>
                                <label className="flex items-center gap-2 text-sm">
                                  <Checkbox checked={m.reasoning === true} onCheckedChange={() => toggleReasoning(m, i)} />
                                  支持推理
                                </label>
                                <div className="space-y-1">
                                  <Label className="text-xs">显示名称（可选）</Label>
                                  <Input
                                    className="h-8 w-56"
                                    value={m.name ?? ''}
                                    placeholder="留空则与模型 ID 相同"
                                    onChange={(e) => setModel(i, { name: e.target.value })}
                                  />
                                </div>
                              </div>
                              {m.reasoning === true && (
                                <div className="space-y-2 rounded-md border p-3">
                                  <p className="text-xs text-muted-foreground">勾选可用推理档位；右侧单选为该模型默认档位（Pi 的 thinkingLevel 键空间）。</p>
                                  <div className="flex flex-wrap gap-x-5 gap-y-2">
                                    {levels.map((lv) => {
                                      const on = (m.reasoningEfforts ?? levels).includes(lv)
                                      return (
                                        <label key={lv} className="flex items-center gap-2 text-sm">
                                          <Checkbox checked={on} onCheckedChange={() => toggleEffort(m, i, lv)} />
                                          {lv}
                                          <input
                                            type="radio"
                                            name={`effort-${card.uid}-${rowKey}`}
                                            aria-label={`${m.id || '该模型'} 默认档位 ${lv}`}
                                            checked={on && (m.defaultEffort || 'medium') === lv}
                                            disabled={!on}
                                            onChange={() => setModel(i, { defaultEffort: lv })}
                                          />
                                        </label>
                                      )
                                    })}
                                  </div>
                                </div>
                              )}
                              {m.reasoning !== true && (
                                <p className="text-xs text-muted-foreground">打开推理后可选择档位；未打开的模型保存时不写推理字段。</p>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  )
                })}
              </TableBody>
            </Table>
            </div>
            <div>
              <Button type="button" variant="outline" size="sm" onClick={() => set({ models: [...p.models, createModelRow()] })}>
                <Plus />
                添加模型
              </Button>
            </div>
          </div>
      </div>
    </Card>
  )
}

export function BotModelsPage() {
  const stateRef = useRef<EditorState>(EMPTY_STATE)
  const [state, setState] = useState<EditorState>(EMPTY_STATE)
  const [data, setData] = useState<Resp | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [lastSync, setLastSync] = useState<Date | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [savingUid, setSavingUid] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [conflict, setConflict] = useState<{ message: string; serverConfig: ApiConfig; serverRevision: string } | null>(null)
  /** 受控删除确认对话框（替代 window.confirm）：移除 API 与删除单行模型共用。 */
  const [confirmState, setConfirmState] = useState<
    | { kind: 'api'; uid: string; label: string; isDefault: boolean; modelCount: number; isNew: boolean }
    | { kind: 'model'; uid: string; modelId: string; rowKey: string; providerLabel: string; clearsDefault: boolean }
    | null
  >(null)

  const savingRef = useRef<string | null>(null)
  const initializedRef = useRef(false)
  const inFlightRef = useRef(false)
  const startedRef = useRef(false)
  const dismissedConflictRev = useRef<string | null>(null)
  const lastToastRev = useRef<string | null>(null)
  const pollRef = useRef<() => void>(() => {})

  const commit = (next: EditorState) => {
    stateRef.current = next
    setState(next)
  }

  const applyData = (d: Resp) => {
    setData(d)
  }

  const showCardError = (uid: string, message: string) => {
    setExpanded((prev) => new Set(prev).add(uid))
    setErrors((prev) => ({ ...prev, [uid]: message }))
    toast.error(message.split('\n')[0])
  }

  const loadInitial = async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const d = await botApi<Resp>('GET', '/models')
      // 5s 轮询可能先于首次加载返回并完成初始化；此时不能再整体覆盖编辑器状态。
      if (initializedRef.current) {
        setLastSync(new Date())
        return
      }
      applyData(d)
      initializedRef.current = true
      commit({ baseline: { config: d.config, revision: d.revision }, cards: cardsFromConfig(d.config) })
      setLastSync(new Date())
    } catch (e) {
      setLoadError(errText(e))
    } finally {
      setLoading(false)
    }
  }

  /** 轮询/手动刷新：无 dirty 自动合并；有 dirty 只提示冲突，绝不覆盖草稿。 */
  const refresh = async () => {
    if (inFlightRef.current || savingRef.current) return
    inFlightRef.current = true
    const startRevision = stateRef.current.baseline.revision
    try {
      const d = await botApi<Resp>('GET', '/models')
      if (!initializedRef.current) {
        applyData(d)
        initializedRef.current = true
        commit({ baseline: { config: d.config, revision: d.revision }, cards: cardsFromConfig(d.config) })
        setLastSync(new Date())
        return
      }
      // 请求期间保存已落地/放弃刷新时，丢弃这次可能过期的响应。
      if (stateRef.current.baseline.revision !== startRevision) return
      applyData(d)
      const result = mergePolledConfig(stateRef.current, d.config, d.revision)
      if (result.status === 'refreshed') {
        commit(result.state)
        setConflict(null)
        setErrors({})
        setLastSync(new Date())
        if (lastToastRev.current !== d.revision) {
          lastToastRev.current = d.revision
          toast.info('配置已在其他窗口更新，已自动刷新')
        }
      } else if (result.status === 'conflict') {
        if (dismissedConflictRev.current !== d.revision) {
          setConflict({ message: '配置已在其他窗口或自动预置更新，本地有未保存修改', serverConfig: d.config, serverRevision: d.revision })
        }
      } else {
        setLastSync(new Date())
      }
      setLoadError(null)
    } catch (e) {
      if (!initializedRef.current) setLoadError(errText(e))
    } finally {
      inFlightRef.current = false
    }
  }

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void loadInitial()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    pollRef.current = () => {
      void refresh()
    }
  })

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || savingRef.current) return
      pollRef.current()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedChanges(stateRef.current)) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [])

  // 删除/刷新后把已不存在的 uid 从展开集合里清掉，避免悬空状态。
  useEffect(() => {
    const live = new Set(state.cards.map((c) => c.uid))
    setExpanded((prev) => {
      const next = new Set([...prev].filter((uid) => live.has(uid)))
      return next.size === prev.size ? prev : next
    })
  }, [state])

  const updateCard = (uid: string, draft: ApiProviderDraft) => {
    commit({ ...stateRef.current, cards: stateRef.current.cards.map((c) => (c.uid === uid ? { ...c, draft } : c)) })
    setErrors((prev) => {
      if (!(uid in prev)) return prev
      const next = { ...prev }
      delete next[uid]
      return next
    })
  }

  const toggleCard = (uid: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(uid)) next.delete(uid)
      else next.add(uid)
      return next
    })
  }

  const addCard = () => {
    // 首次 GET 未成功前不落新增卡：否则 loadInitial 成功后会整体 commit，把新卡静默覆盖。
    // loading 兜住轮询先于首次加载返回、页面已拿到 data 但 loadInitial 仍在途的窄窗口。
    if (loading || !initializedRef.current) {
      toast.info('模型配置尚未加载完成，请稍后再添加')
      return
    }
    const uid = nextCardUid(stateRef.current.cards)
    const card: CardDraft = { uid, isNew: true, draft: createProviderDraft() }
    commit({ ...stateRef.current, cards: [...stateRef.current.cards, card] })
    setErrors((prev) => {
      const next = { ...prev }
      delete next[uid]
      return next
    })
  }

  const dropCard = (uid: string) => {
    commit({ ...stateRef.current, cards: stateRef.current.cards.filter((c) => c.uid !== uid) })
    setErrors((prev) => {
      const next = { ...prev }
      delete next[uid]
      return next
    })
  }

  /**
   * 「移除 API」：先弹确认对话框（写全级联后果），确认后只标记待删除；
   * 仍要再点「保存删除」才真正写服务端，保存前可点「撤销」恢复。
   * 只剩一张可用卡片时按钮已禁用（后端要求至少保留一个 API），这里再兜一层。
   */
  const requestRemove = (card: CardDraft) => {
    const lock = removeApiLockReason(stateRef.current.cards)
    if (lock) {
      toast.info(lock)
      return
    }
    if (card.isNew) {
      setConfirmState({ kind: 'api', uid: card.uid, label: card.draft.name || card.draft.id || '这张新增卡片', isDefault: false, modelCount: card.draft.models.length, isNew: true })
      return
    }
    const impact = removeApiImpact(card, stateRef.current.baseline)
    setConfirmState({
      kind: 'api',
      uid: card.uid,
      label: card.draft.name || card.draft.id || '这个 API',
      isDefault: impact.isDefault,
      modelCount: impact.modelCount,
      isNew: false,
    })
  }

  /** 删除单行模型：先确认（明确是否会清空默认模型），确认后才从草稿里移除。 */
  const requestRemoveModel = (card: CardDraft, modelId: string) => {
    const row = card.draft.models.find((m) => (m.rowKey ?? m.id) === modelId || m.id === modelId)
    const rowKey = row?.rowKey ?? modelId
    setConfirmState({
      kind: 'model',
      uid: card.uid,
      modelId: row?.id ?? modelId,
      rowKey,
      providerLabel: card.draft.name || card.draft.id || '该 API',
      clearsDefault: removingModelClearsDefault(card, def, modelId),
    })
  }

  const confirmPending = () => {
    const pending = confirmState
    if (!pending) return
    const card = stateRef.current.cards.find((c) => c.uid === pending.uid)
    if (pending.kind === 'api') {
      setConfirmState(null)
      if (!card) return
      if (card.isNew) {
        dropCard(card.uid)
        toast.info('已丢弃未保存的新增 API 卡片')
        return
      }
      updateCard(card.uid, { ...card.draft, removed: true })
      return
    }
    setConfirmState(null)
    if (!card) return
    updateCard(card.uid, { ...card.draft, models: card.draft.models.filter((m) => (m.rowKey ?? m.id) !== pending.rowKey) })
  }

  const undoRemove = (uid: string) => {
    const card = stateRef.current.cards.find((c) => c.uid === uid)
    if (!card) return
    updateCard(uid, { ...card.draft, removed: false })
  }

  const remapExpanded = (uidMap: Record<string, string>) => {
    setExpanded((prev) => {
      const next = new Set<string>()
      for (const uid of prev) {
        const mapped = uidMap[uid]
        if (mapped === undefined) next.add(uid)
        else if (mapped) next.add(mapped)
      }
      return next
    })
  }

  const saveCard = async (uid: string, explicitDefault?: DefaultRef) => {
    if (savingRef.current) return
    const current = stateRef.current
    const card = current.cards.find((c) => c.uid === uid)
    if (!card) return

    if (card.draft.removed !== true) {
      const issues = validateDraft(card.draft, current.cards, explicitDefault)
      if (issues.length) {
        showCardError(uid, issues.join('\n'))
        return
      }
    }

    let payload
    try {
      payload = buildCardPayload({ baseline: current.baseline, cards: current.cards, targetUid: uid, defaultRef: explicitDefault })
    } catch (e) {
      showCardError(uid, errText(e))
      return
    }
    if (!payload) {
      // 新增卡标记待删除：不写服务端，直接从页面移除。
      if (card.isNew) dropCard(uid)
      return
    }

    savingRef.current = uid
    setSavingUid(uid)
    setErrors((prev) => {
      const next = { ...prev }
      delete next[uid]
      return next
    })

    try {
      const resp = await botApi<SaveResponse>('PUT', '/models', payload)
      const applied = applySaveResponse(stateRef.current, uid, resp)
      commit(applied.state)
      remapExpanded(applied.uidMap)
      const newUid = applied.uidMap[uid]
      setErrors((prev) => {
        const next = { ...prev }
        delete next[uid]
        if (newUid) delete next[newUid]
        return next
      })
      setConflict(null)
      dismissedConflictRev.current = null
      lastToastRev.current = resp.revision
      setLastSync(new Date())
      const outcome = saveOutcome(resp)
      if (outcome.kind === 'success') toast.success(outcome.message)
      else toast.warning(outcome.message)
    } catch (e) {
      const info = describeSaveError(e)
      showCardError(uid, cardErrorText(info))
      // 409 的两种 code 后果完全不同：revision 冲突刷新即可重试；配置损坏必须手工修文件，重试无效。
      if (info.kind === 'revision-conflict' || info.kind === 'conflict') {
        try {
          const fresh = await botApi<Resp>('GET', '/models')
          applyData(fresh)
          dismissedConflictRev.current = null
          setConflict({ message: `${info.title}：${info.text}`, serverConfig: fresh.config, serverRevision: fresh.revision })
        } catch {
          dismissedConflictRev.current = null
          setConflict({
            message: `${info.title}：${info.text}`,
            serverConfig: stateRef.current.baseline.config,
            serverRevision: stateRef.current.baseline.revision,
          })
        }
      } else if (info.kind === 'config-corrupt') {
        // 配置损坏时不做任何「刷新/重试」引导：提示已在卡片错误区与 toast 里写明需手工修复。
        toast.error('模型配置文件损坏：请手工修复后重新加载页面，重试保存无效')
      }
    } finally {
      savingRef.current = null
      setSavingUid(null)
    }
  }

  const abandonConflict = async () => {
    try {
      const d = await botApi<Resp>('GET', '/models')
      applyData(d)
      commit(replaceWithServer(stateRef.current, d.config, d.revision))
      setExpanded(new Set())
      setErrors({})
      setConflict(null)
      dismissedConflictRev.current = null
      lastToastRev.current = d.revision
      setLastSync(new Date())
      toast.info('已放弃本地修改并刷新')
    } catch (e) {
      toast.error(`刷新失败：${errText(e)}`)
    }
  }

  const continueEditing = () => {
    if (!conflict) return
    dismissedConflictRev.current = conflict.serverRevision
    setConflict(null)
  }

  if (!data) {
    return (
      <div className="min-w-0 space-y-4">
        <PageHead
          title="模型配置"
          desc="平台配置是唯一来源；每张 API 卡片独立保存，保存后自动同步到 Pi 受控目录。"
          right={
            <Button
              type="button"
              onClick={addCard}
              disabled
              title={loading ? '正在加载模型配置，加载完成后再添加' : '模型配置加载失败，请先重试'}
            >
              <Plus />
              添加 API
            </Button>
          }
        />
        {loading ? (
          <div className="space-y-3" aria-busy="true" aria-label="正在加载模型配置">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : (
          <div role="alert" className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive sm:flex-row sm:items-center">
            <AlertTriangle className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">模型配置加载失败：{loadError || '未知错误'}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadInitial()}>
              <RefreshCw />
              重试
            </Button>
          </div>
        )}
      </div>
    )
  }

  const meta: Meta = data.meta ?? {
    thinkingLevels: FALLBACK_THINKING_LEVELS,
    askableApis: [...FALLBACK_ASKABLE_APIS],
    unsupportedReason: FALLBACK_UNSUPPORTED_REASON,
  }
  const apiOptions = data.apis?.length ? data.apis : [...PI_APIS]
  const def = defaultRefFor(state.cards, state.baseline)
  // 页头显示已保存的默认模型：未保存的删除/改名不能被误报成「默认模型缺失」。
  const savedDef = persistedDefaultRef(state.baseline.config)
  const dirty = hasUnsavedChanges(state)
  const revision = state.baseline.revision
  const revisionLabel = revision ? revision.slice(0, 8) : '未加载'
  const removeLock = removeApiLockReason(state.cards)

  return (
    <div className="min-w-0 space-y-4">
      <PageHead
        title="模型配置"
        desc="平台配置是唯一来源；每张 API 卡片独立保存，保存后自动同步到 Pi 受控目录。"
        right={
          <Button
            type="button"
            onClick={addCard}
            disabled={loading}
            title={loading ? '正在加载模型配置，加载完成后再添加' : undefined}
          >
            <Plus />
            添加 API
          </Button>
        }
      />

      {/* 默认模型行：14px 主行（标签加粗 + Badge 显式 text-sm），右侧同步说明保持 text-xs 形成两级。 */}
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card px-4 py-3 text-sm sm:flex-row sm:items-center">
        <span className="shrink-0 font-bold">当前默认模型</span>
        {savedDef ? (
          <Badge variant="secondary" className="max-w-full truncate font-mono text-sm" title={`${savedDef.provider} / ${savedDef.model}`}>
            {savedDef.provider} / {savedDef.model}
          </Badge>
        ) : (
          <Badge variant="warning" className="text-sm">
            <AlertTriangle />
            未设置
          </Badge>
        )}
        {/* 待保存的删除/改名已让编辑器里的默认模型失效：提前提示，避免保存后才发现回复失败。 */}
        {savedDef && !def && (
          <Badge variant="warning" className="text-sm" title="保存后默认模型会被清空，每次 Agent 会话都会失败">
            <AlertTriangle />
            待保存后失效
          </Badge>
        )}
        {dirty && <Badge variant="warning" className="text-sm">有未保存修改</Badge>}
        <span className="min-w-0 truncate text-xs text-muted-foreground sm:ml-auto" title={data.paths.agentDir}>
          {!savedDef
            ? '未设置默认模型时，每次 Agent 会话都会失败（后台报「未设置默认模型」），不是进程启动失败；点模型行的单选即可设为默认并立即保存。'
            : !def
              ? '当前修改会在保存后清空默认模型：保存后每次 Agent 会话都会失败，请保存前先改选一个默认模型。'
              : dirty
                ? '每张卡片独立保存后同步 Pi'
                : '保存后自动同步至 Pi 受控目录'}
        </span>
      </div>

      {conflict && (
        <div role="alert" className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs sm:flex-row sm:items-center">
          <AlertTriangle className="size-4 shrink-0 text-destructive" />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-destructive">{conflict.message}</p>
            <p className="mt-0.5 text-muted-foreground">
              服务端已是 revision {conflict.serverRevision.slice(0, 8)}，继续编辑不会覆盖本地草稿；放弃会丢失这些修改。
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => void abandonConflict()}>
              放弃并刷新
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={continueEditing}>
              继续编辑
            </Button>
          </div>
        </div>
      )}

      {state.cards.length === 0 && (
        <EmptyState
          title="还没有模型 API"
          desc="平台会在启动或 5 秒内自动写入预置内网模型；也可以点「添加 API」手动配置。"
          action={<Button variant="outline" onClick={addCard}><Plus />添加 API</Button>}
        />
      )}

      <div className="min-w-0 space-y-3">
        {state.cards.map((card) => {
          const baseline = card.baselineId
            ? state.baseline.config.providers.find((p) => p.id === card.baselineId)
            : undefined
          return (
            <ProviderCard
              key={card.uid}
              card={card}
              apis={apiOptions}
              def={def}
              meta={meta}
              saving={savingUid === card.uid}
              error={errors[card.uid]}
              expanded={expanded.has(card.uid)}
              dirty={isCardDirty(card.draft, baseline)}
              marker={cardMarker(card.draft, baseline)}
              removeLockReason={removeLock}
              onToggle={() => toggleCard(card.uid)}
              onChange={(draft) => updateCard(card.uid, draft)}
              onSave={() => void saveCard(card.uid)}
              onRequestRemove={() => requestRemove(card)}
              onUndoRemove={() => undoRemove(card.uid)}
              onDefault={(model) => {
                if (card.isNew) return
                void saveCard(card.uid, { provider: card.draft.id.trim(), model })
              }}
              onRequestRemoveModel={(modelId) => requestRemoveModel(card, modelId)}
            />
          )
        })}
      </div>

      <div className="flex min-w-0 flex-col gap-1 border-t pt-3 text-xs text-muted-foreground sm:flex-row sm:items-center">
        <span>平台配置是唯一来源，保存后自动同步到 Pi 受控目录。</span>
        <span className="sm:ml-auto" title={data.paths.config}>
          revision {revisionLabel} · 本地同步 {lastSync ? lastSync.toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
        </span>
      </div>

      {/* 删除确认（受控 AlertDialog，替代 window.confirm）：移除 API 与删除单行模型共用。 */}
      <AlertDialog open={confirmState !== null} onOpenChange={(open) => { if (!open) setConfirmState(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmState?.kind === 'model' ? '删除这个模型？' : confirmState?.isNew ? '丢弃这张新增卡片？' : '移除这个 API？'}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {confirmState?.kind === 'model' ? (
                  <>
                    <p>
                      将从 API「{confirmState.providerLabel}」的模型列表中删除「{confirmState.modelId || '未命名模型'}」，保存该卡片后才会真正生效。
                    </p>
                    {confirmState.clearsDefault && (
                      <p className="font-medium text-destructive">
                        它正是当前默认模型：保存后默认模型会被清空，之后每次 Agent 会话都会失败（后台报「未设置默认模型」），需要重新指定并保存。
                      </p>
                    )}
                    <p className="text-muted-foreground">保存前点「撤销」不会恢复模型行；如需保留，请取消本对话框后继续编辑。</p>
                  </>
                ) : confirmState?.isNew ? (
                  <p>「{confirmState.label}」还没有保存到平台，丢弃后不会写入任何配置。</p>
                ) : (
                  <>
                    <p>将对 API「{confirmState?.label}」标记待删除；点「保存删除」后才真正从平台配置与 Pi 受控目录移除。</p>
                    <ul className="list-disc space-y-1 pl-5">
                      <li>该 API 下 {confirmState?.modelCount ?? 0} 个模型会一并删除。</li>
                      <li>
                        若是默认模型：删除后默认模型会被清空，机器人每次回复都会失败
                        {confirmState?.isDefault ? '（当前默认模型就在这张卡片里）' : ''}。
                      </li>
                      <li>「保存删除」后不可撤销；保存前可以点「撤销」恢复。</li>
                    </ul>
                  </>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault()
                confirmPending()
              }}
            >
              {confirmState?.kind === 'model' ? '删除模型' : confirmState?.isNew ? '丢弃卡片' : '标记待删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
