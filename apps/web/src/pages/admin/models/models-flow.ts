/**
 * 模型配置页的纯逻辑：类型、规范化 diff、按卡保存 payload、保存结果合并、轮询冲突判定。
 *
 * 这里不依赖 React / DOM，单测在 node 环境直接覆盖；校验与规范化口径镜像后端
 * `apps/smbot/src/agent/pi/models.ts` 的 normalizeModelConfig，避免前端误报「已编辑」或
 * 把其他卡片的未保存草稿写进按卡保存的 PUT body。
 */
export const K = 1024

/** 与后端 THINKING_LEVELS 一致（键空间含 max）。 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]
export const DEFAULT_REASONING_EFFORTS: string[] = [...THINKING_LEVELS]
/** 与后端 DEFAULT_THINKING_LEVEL 一致：未配置 defaultEffort 时的全局默认档位。 */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium'
/** 与后端 PI_APIS 一致：保存时后端只接受这些协议。 */
export const PI_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const

export type InputKind = 'text' | 'image'

export interface ModelRow {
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
  /** 前端行 key（瞬态，绝不进入 payload / canonical / 落盘配置）。 */
  rowKey?: string
}

/** GET 返回的公开 provider：密钥只以 apiKeySet/apiKeyMask 形式出现。 */
export interface ApiProvider {
  id: string
  name: string
  baseUrl: string
  api: string
  models: ModelRow[]
  apiKeySet?: boolean
  apiKeyMask?: string
}

/** 编辑器内的 provider draft：可携带新输入的 apiKey / clearKey，以及服务端下发的密钥状态。 */
export interface ApiProviderDraft {
  id: string
  name: string
  baseUrl: string
  api: string
  models: ModelRow[]
  apiKey?: string
  clearKey?: boolean
  /** 页面内「待删除」标记：只对已保存卡有意义，保存删除后整卡移除。 */
  removed?: boolean
  apiKeySet?: boolean
  apiKeyMask?: string
}

export type DefaultRef = { provider: string; model: string } | null

export interface ApiConfig {
  providers: ApiProvider[]
  defaultModel: DefaultRef
}

/** 一张 API 卡片：uid 稳定（卡片 key/展开集合），isNew 表示尚未保存，baselineId 指向基线 id（改名后仍指旧 id）。 */
export interface CardDraft {
  uid: string
  draft: ApiProviderDraft
  isNew: boolean
  baselineId?: string
}

/** 已保存到服务端的状态：config 是普通 diff 的基线，revision 用于乐观锁。 */
export interface PersistedState {
  config: ApiConfig
  revision: string
}

export interface EditorState {
  baseline: PersistedState
  cards: CardDraft[]
}

/** 完整 PUT body 里的 provider：瞬态字段已剥离；改名时 previousId 只用于后端继承密钥。 */
export interface ProviderWrite {
  id: string
  name: string
  baseUrl: string
  api: string
  models: ModelRow[]
  apiKey?: string
  clearKey?: true
  previousId?: string
}

export interface SavePayload {
  providers: ProviderWrite[]
  defaultModel: DefaultRef
  expectedRevision: string
}

export interface SaveResponse {
  config: ApiConfig
  revision: string
  /** 平台写盘成功后 best-effort 同步 Pi 的结果；Pi 失败不影响本次平台保存。 */
  pi?: { ok: boolean; error?: string }
  /** 后端在 Pi 同步失败时给出的补充说明（可能也包含同步路径）。 */
  syncError?: string
}

export interface SaveOutcome {
  kind: 'success' | 'pi-failed'
  message: string
}

/**
 * 保存结果提示：只有平台写盘成功且 Pi 同步没有失败才算「已保存并同步 Pi」。
 * Pi 写失败时平台配置已经落盘，必须明确区分，避免用户误以为整体失败而重复保存。
 */
export function saveOutcome(resp: SaveResponse): SaveOutcome {
  if (!resp.syncError && resp.pi?.ok !== false) {
    return { kind: 'success', message: '已保存并同步 Pi' }
  }
  const detail = str(resp.pi?.error) || str(resp.syncError) || '未知错误'
  return {
    kind: 'pi-failed',
    message: `已保存到平台，但 Pi 同步失败，5s 同步器会自动重试：${detail}`,
  }
}

/**
 * 保存失败（PUT /models 非 2xx）的分流口径。后端 apps/smbot/src/admin/models.ts 的 409 有两种 code：
 * - models_revision_conflict：revision 不匹配（别的窗口/自动预置改过），刷新后重试即可；
 * - models_config_corrupt：平台配置文件损坏，必须手工修文件，重试无效。
 */
export type SaveErrorKind = 'revision-conflict' | 'config-corrupt' | 'conflict' | 'validation' | 'server' | 'network'

export interface SaveErrorInfo {
  kind: SaveErrorKind
  /** 后端给出的 error 文案（未去重前缀）。 */
  message: string
  /** 可直接展示的说明（含下一步动作）。 */
  text: string
  /** 服务端最新 revision（409 响应体带 revision 时）。 */
  revision?: string
  /** 展示层用的短标题。 */
  title: string
  /** 是否值得用「刷新后重试」解决。 */
  retryable: boolean
  status?: number
}

/** 从 ApiError 上读取后端响应体 code（ApiError 只保留 message/status，code 由调用方挂到 error 上）。 */
export function errorCode(e: unknown): string | undefined {
  if (!e || typeof e !== 'object') return undefined
  const code = (e as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** 把保存失败翻译成「原因 + 下一步」：409 按 code 分流，其余按状态码兜底。 */
export function describeSaveError(e: unknown): SaveErrorInfo {
  const message = e instanceof Error ? e.message : String(e)
  const status = (e as { status?: unknown } | null)?.status
  const code = errorCode(e)
  const revision = (e as { revision?: unknown } | null)?.revision
  const rev = typeof revision === 'string' && revision ? revision : undefined

  if (status === 409 && code === 'models_config_corrupt') {
    return {
      kind: 'config-corrupt',
      message,
      status: 409,
      title: '配置文件损坏，需要手工修复',
      text: `平台模型配置文件已损坏，保存被拒绝（文件字节未被改写）。请按提示路径手工修复配置文件后重新加载页面；重试保存无效。\n后端说明：${message}`,
      retryable: false,
      ...(rev ? { revision: rev } : {}),
    }
  }
  if (status === 409 && code === 'models_revision_conflict') {
    return {
      kind: 'revision-conflict',
      message,
      status: 409,
      title: '配置已被更新',
      text: `配置已被其他窗口或自动预置更新，本次保存未写入。请先刷新（或「放弃并刷新」）拿到最新配置，再重新编辑并保存。\n后端说明：${message}`,
      retryable: true,
      ...(rev ? { revision: rev } : {}),
    }
  }
  if (status === 409) {
    return {
      kind: 'conflict',
      message,
      status: 409,
      title: '保存冲突',
      text: `保存被拒绝：${message}。请先刷新拿到最新配置，再重新编辑并保存。`,
      retryable: true,
      ...(rev ? { revision: rev } : {}),
    }
  }
  if (status === 400) {
    return {
      kind: 'validation',
      message,
      status: 400,
      title: '配置校验未通过',
      text: `后端校验未通过：${message}`,
      retryable: false,
    }
  }
  if (typeof status === 'number') {
    return {
      kind: 'server',
      message,
      status,
      title: '保存失败',
      text: `保存失败（HTTP ${status}）：${message}`,
      retryable: true,
    }
  }
  return {
    kind: 'network',
    message,
    title: '保存失败',
    text: `请求未完成（可能是网络中断）：${message}。请确认网络后重试。`,
    retryable: true,
  }
}

/** 「移除 API」锁定原因：后端要求至少保留一个 API 卡片，否则保存必 400。返回 null 表示可移除。 */
export function removeApiLockReason(cards: CardDraft[]): string | null {
  if (cards.length <= 1) return '至少要保留一个 API 卡片：平台会自动预置空配置，删空后保存会被拒绝'
  const live = cards.filter((c) => c.draft.removed !== true)
  if (live.length <= 1) return '已有一张卡片标记待删除，至少要保留一个 API 卡片'
  return null
}

/** 删除该 API 的级联后果：N 个模型一并删除；若是默认模型则默认被清空（每次 Agent 会话都会失败）。 */
export function removeApiImpact(card: CardDraft, baseline: PersistedState): { isDefault: boolean; modelCount: number } {
  const base = baseline.config.defaultModel
  const providerId = card.isNew ? '' : (card.baselineId ?? '')
  const modelIds = new Set(card.draft.models.map((m) => str(m.id)))
  const isDefault = Boolean(base && providerId && base.provider === providerId && modelIds.has(base.model))
  return { isDefault, modelCount: card.draft.models.length }
}

/** 删除单行模型是否会影响默认模型：是则必须提示「保存后默认模型会被清空」。 */
export function removingModelClearsDefault(card: CardDraft, def: DefaultRef, modelId: string): boolean {
  const id = str(modelId)
  if (!id || !def) return false
  return def.provider === str(card.draft.id) && def.model === id
}

export type CardMarker = '新增' | '已编辑' | null

export interface CardSummary {
  modelCount: number
  api: string
  keyState: '已配置' | '未配置' | '待清除'
  isDefault: boolean
}

export interface ApplySaveResult {
  state: EditorState
  /** 旧 uid → 新 uid；删除时映射为空串（页面据此同步展开集合）。 */
  uidMap: Record<string, string>
  /** 目标卡保存删除后已从列表移除。 */
  removed: boolean
}

export type MergeStatus = 'noop' | 'refreshed' | 'conflict'

export interface MergeResult {
  status: MergeStatus
  state: EditorState
  serverConfig?: ApiConfig
  serverRevision?: string
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/

export const toK = (n: number) => Math.round((n / K) * 100) / 100
export const fromK = (s: string) => Math.round(Number(s) * K)

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function cloneModel(m: ModelRow): ModelRow {
  const out: ModelRow = { ...m }
  if (m.input) out.input = [...m.input]
  if (m.reasoningEfforts) out.reasoningEfforts = [...m.reasoningEfforts]
  return out
}

function modelRowKey(providerId: string, modelId: string, index: number): string {
  return modelId ? `m:${providerId}:${modelId}` : `m:${providerId}:#${index}`
}

let modelSeq = 0

/** 新建模型行：行 key 稳定（编辑 id 时不变），数值默认值与原页面一致。 */
export function createModelRow(patch: Partial<ModelRow> = {}): ModelRow {
  modelSeq += 1
  return { id: '', contextWindow: 128 * K, maxInput: 120 * K, maxOutput: 16 * K, input: ['text'], rowKey: `r:${modelSeq}`, ...patch }
}

/** 新建 API 的空白 draft。 */
export function createProviderDraft(): ApiProviderDraft {
  return { id: '', name: '', baseUrl: '', api: 'openai-completions', models: [], apiKey: '', clearKey: false }
}

/** 公开 provider → draft；剥离 apiKey，保留密钥状态，并给模型行补稳定 key。 */
export function draftFromProvider(p: ApiProvider): ApiProviderDraft {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    api: p.api,
    models: p.models.map((m, i) => ({ ...cloneModel(m), rowKey: m.rowKey ?? modelRowKey(p.id, m.id, i) })),
    apiKeySet: p.apiKeySet === true,
    apiKeyMask: p.apiKeyMask ?? '',
  }
}

function clonePublicProvider(p: ApiProvider): ApiProvider {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    api: p.api,
    models: p.models.map(cloneModel),
    apiKeySet: p.apiKeySet === true,
    apiKeyMask: p.apiKeyMask ?? '',
  }
}

export function cloneApiConfig(config: ApiConfig): ApiConfig {
  return {
    providers: config.providers.map(clonePublicProvider),
    defaultModel: config.defaultModel ? { provider: config.defaultModel.provider, model: config.defaultModel.model } : null,
  }
}

export function savedCardUid(providerId: string): string {
  return `p:${providerId}`
}

export function newCardUid(seq: number): string {
  return `new:${seq}`
}

/** 下一张新增卡的 uid（在现有 new:* 卡中取最大序号 +1）。 */
export function nextCardUid(cards: CardDraft[]): string {
  let max = 0
  for (const c of cards) {
    if (!c.uid.startsWith('new:')) continue
    const n = Number(c.uid.slice(4))
    if (Number.isInteger(n) && n > max) max = n
  }
  return newCardUid(max + 1)
}

/** 基线配置 → 卡片列表；uid 由 provider id 决定，刷新后展开状态可沿用。 */
export function cardsFromConfig(config: ApiConfig): CardDraft[] {
  return config.providers.map((p) => ({
    uid: savedCardUid(p.id),
    isNew: false,
    baselineId: p.id,
    draft: draftFromProvider(clonePublicProvider(p)),
  }))
}

export function findBaselineProvider(card: CardDraft, config: ApiConfig): ApiProvider | undefined {
  if (!card.baselineId) return undefined
  return config.providers.find((p) => p.id === card.baselineId)
}

function canonicalInput(m: ModelRow): string[] {
  const raw = Array.isArray(m.input) ? m.input : ['text']
  const out: string[] = []
  for (const item of raw) {
    const kind = str(item)
    if ((kind === 'text' || kind === 'image') && !out.includes(kind)) out.push(kind)
  }
  return out
}

/** 与后端落盘结构同序的规范化模型；只保留后端会持久化的字段。 */
function canonicalModel(m: ModelRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: str(m.id),
    contextWindow: Number(m.contextWindow),
    maxInput: Number(m.maxInput),
    maxOutput: Number(m.maxOutput),
    input: canonicalInput(m),
  }
  const name = str(m.name)
  if (name) out.name = name
  if (m.reasoning === true) {
    out.reasoning = true
    out.reasoningEfforts = Array.isArray(m.reasoningEfforts)
      ? m.reasoningEfforts.map((lv) => str(lv))
      : [...DEFAULT_REASONING_EFFORTS]
    out.defaultEffort = str(m.defaultEffort) || DEFAULT_THINKING_LEVEL
  }
  // 后端独立保留该 compat 开关（不要求 reasoning=true），保存其他卡时不能丢。
  if (m.supportsReasoningEffort === true) out.supportsReasoningEffort = true
  return out
}

/** 规范化比较用的 provider key（JSON 字符串）：密钥状态/瞬态字段不参与。 */
export function canonicalProviderKey(p: ApiProvider | ApiProviderDraft): string {
  return JSON.stringify({
    id: str(p.id),
    name: str(p.name) || str(p.id),
    baseUrl: str(p.baseUrl).replace(/\/+$/, ''),
    api: str(p.api),
    models: (Array.isArray(p.models) ? p.models : []).map(canonicalModel),
  })
}

/**
 * 卡片是否有未保存修改。
 * - 新增卡（无 baseline）恒 dirty；
 * - removed 标记算 dirty；
 * - 新输入 apiKey / clearKey 算 dirty；
 * - apiKeySet/apiKeyMask 本身不参与 diff。
 */
export function isCardDirty(draft: ApiProviderDraft, baselineProvider?: ApiProvider): boolean {
  if (draft.removed === true) return true
  if (!baselineProvider) return true
  if (str(draft.apiKey) !== '' || draft.clearKey === true) return true
  return canonicalProviderKey(draft) !== canonicalProviderKey(baselineProvider)
}

export function isCardDirtyInState(card: CardDraft, baseline: PersistedState): boolean {
  return isCardDirty(card.draft, findBaselineProvider(card, baseline.config))
}

/** 卡片标记：新增 / 已编辑 / 无。待删除由页面根据 draft.removed 单独显示。 */
export function cardMarker(draft: ApiProviderDraft, baselineProvider?: ApiProvider): CardMarker {
  if (!baselineProvider) return '新增'
  return isCardDirty(draft, baselineProvider) ? '已编辑' : null
}

/** 当前编辑器里应显示的默认模型：跟随改名/删除/模型移除，但不会写回基线。 */
export function defaultRefFor(cards: CardDraft[], baseline: PersistedState): DefaultRef {
  const base = baseline.config.defaultModel
  if (!base) return null
  const card = cards.find((c) => !c.isNew && c.baselineId === base.provider)
  if (!card) {
    const p = baseline.config.providers.find((x) => x.id === base.provider)
    return p && p.models.some((m) => m.id === base.model) ? { ...base } : null
  }
  if (card.draft.removed === true) return null
  const model = card.draft.models.find((m) => str(m.id) === base.model)
  if (!model) return null
  return { provider: str(card.draft.id), model: str(model.id) }
}

/**
 * 已保存基线里的默认模型：只认服务端配置，不受未保存的改名/删除草稿影响。
 * 页头「Pi 将拒绝启动」必须用它判断，避免用户只是标记删除/改名时误报。
 */
export function persistedDefaultRef(config: ApiConfig): DefaultRef {
  const base = config.defaultModel
  if (!base) return null
  const provider = config.providers.find((p) => p.id === base.provider)
  return provider && provider.models.some((m) => str(m.id) === base.model) ? { ...base } : null
}

export function cardSummary(draft: ApiProviderDraft, def: DefaultRef = null): CardSummary {
  const providerId = str(draft.id)
  const configured = draft.apiKeySet === true || str(draft.apiKey) !== ''
  return {
    modelCount: draft.models.length,
    api: str(draft.api),
    keyState: draft.clearKey === true ? '待清除' : configured ? '已配置' : '未配置',
    isDefault: Boolean(def && def.provider === providerId && draft.models.some((m) => str(m.id) === def.model)),
  }
}

/** 是否有未保存修改（页面 beforeunload 用）。 */
export function hasUnsavedChanges(state: EditorState): boolean {
  return state.cards.some((card) => isCardDirtyInState(card, state.baseline))
}

/**
 * 校验单张卡片；返回中文错误列表（空数组 = 通过）。文案与后端 normalizeModelConfig 对齐。
 * allCards 用于 provider id 唯一性；defaultRef 传入时额外校验默认模型引用仍存在。
 */
export function validateDraft(draft: ApiProviderDraft, allCards: CardDraft[], defaultRef: DefaultRef = null): string[] {
  const errors: string[] = []
  const id = str(draft.id)
  // provider id 占用口径（与 buildCardPayload 的基线组装保持一致）：
  // - 待删除的已保存卡在删除保存前仍以基线 id 占位；
  // - 已保存卡改名未保存时，基线 id 和草稿 id 都还被占用：前者仍在基线里，后者是本次 PUT 的新身份；
  // - 新增卡只占草稿 id。撤销改名/保存删除后，被放弃的 id 自然释放。
  const occupiedIds = (c: CardDraft): string[] => {
    const draftId = str(c.draft.id)
    if (c.draft.removed === true && !c.isNew && c.baselineId) return [c.baselineId]
    return c.baselineId && c.baselineId !== draftId ? [draftId, c.baselineId] : [draftId]
  }
  if (!ID_RE.test(id)) {
    errors.push('API ID 只能用小写字母、数字、. _ -（需以小写字母或数字开头，最长 64 位）')
  } else {
    const conflict = allCards.find((c) => c.draft !== draft && occupiedIds(c).includes(id))
    if (conflict) {
      const renamedBaseline =
        !conflict.isNew &&
        conflict.draft.removed !== true &&
        conflict.baselineId === id &&
        str(conflict.draft.id) !== id
      errors.push(
        renamedBaseline
          ? `provider ID 重复：${id}（该 ID 是其他卡片改名前已保存的 ID，请先撤销或保存其改名）`
          : `provider ID 重复：${id}`,
      )
    }
  }

  const baseUrl = str(draft.baseUrl).replace(/\/+$/, '')
  let url: URL | null = null
  try {
    url = baseUrl ? new URL(baseUrl) : null
  } catch {
    url = null
  }
  if (!url) errors.push(`${id || 'API'} 的 API 地址不合法`)
  else if (url.protocol !== 'http:' && url.protocol !== 'https:') errors.push(`${id || 'API'} 的 API 地址只支持 http/https`)

  const api = str(draft.api)
  if (!(PI_APIS as readonly string[]).includes(api)) errors.push(`${id || 'API'} 的协议不支持：${api || '未填写'}`)

  const seen = new Set<string>()
  draft.models.forEach((m, j) => {
    const mid = str(m.id)
    if (!MODEL_RE.test(mid)) {
      errors.push(`${id || 'API'} 第 ${j + 1} 个模型名不合法`)
      return
    }
    if (seen.has(mid)) {
      errors.push(`${id} 下模型重复：${mid}`)
      return
    }
    seen.add(mid)

    const ctxOk = Number.isInteger(m.contextWindow) && m.contextWindow > 0
    const inOk = Number.isInteger(m.maxInput) && m.maxInput > 0
    const outOk = Number.isInteger(m.maxOutput) && m.maxOutput > 0
    if (!ctxOk) errors.push(`${mid} 上下文窗口必须是正整数（token）`)
    if (!inOk) errors.push(`${mid} 最大输入必须是正整数（token）`)
    if (!outOk) errors.push(`${mid} 最大输出必须是正整数（token）`)
    if (ctxOk && inOk && m.maxInput > m.contextWindow) errors.push(`${mid} 最大输入不能大于上下文窗口`)

    const kinds = canonicalInput(m)
    if (!kinds.length) errors.push(`${mid} 输入类型至少要包含 text 或 image`)
    else if (!kinds.includes('text')) errors.push(`${mid} 输入类型必须至少包含 text`)

    if (m.reasoning === true) {
      if (m.reasoningEfforts !== undefined && !Array.isArray(m.reasoningEfforts)) {
        errors.push(`${mid} 推理档位必须是数组`)
        return
      }
      const efforts = m.reasoningEfforts === undefined
        ? [...DEFAULT_REASONING_EFFORTS]
        : m.reasoningEfforts.map((lv) => str(lv))
      const effortSeen = new Set<string>()
      for (const lv of efforts) {
        if (!(THINKING_LEVELS as readonly string[]).includes(lv)) {
          errors.push(`${mid} 推理档位不合法：${lv}（可用 ${THINKING_LEVELS.join('/')}）`)
        } else if (effortSeen.has(lv)) {
          errors.push(`${mid} 推理档位重复：${lv}`)
        }
        effortSeen.add(lv)
      }
      if (!efforts.length) errors.push(`${mid} 打开推理后至少需要一个推理档位`)

      const rawEffort = str(m.defaultEffort)
      let effort = DEFAULT_THINKING_LEVEL as string
      let validEffort = true
      if (rawEffort) {
        if (!(THINKING_LEVELS as readonly string[]).includes(rawEffort)) {
          errors.push(`${mid} 默认档位不合法：${rawEffort}（可用 ${THINKING_LEVELS.join('/')}）`)
          validEffort = false
        } else {
          effort = rawEffort
        }
      }
      if (validEffort && efforts.length && !efforts.includes(effort)) {
        errors.push(`${mid} 默认档位 ${effort} 不在可用推理档位里`)
      }
    }
  })

  if (defaultRef) {
    const card = allCards.find((c) => c.draft.removed !== true && str(c.draft.id) === defaultRef.provider)
    const exists = Boolean(card && card.draft.models.some((m) => str(m.id) === defaultRef.model))
    if (!exists) errors.push(`默认模型 ${defaultRef.provider}/${defaultRef.model} 不在列表里`)
  }

  return errors
}

/** payload 里的模型：剥离 rowKey，且只保留后端会持久化的字段。 */
function modelWrite(m: ModelRow): ModelRow {
  const out: ModelRow = {
    id: str(m.id),
    contextWindow: Number(m.contextWindow),
    maxInput: Number(m.maxInput),
    maxOutput: Number(m.maxOutput),
    input: canonicalInput(m) as InputKind[],
  }
  const name = str(m.name)
  if (name) out.name = name
  if (m.reasoning === true) {
    out.reasoning = true
    out.reasoningEfforts = Array.isArray(m.reasoningEfforts)
      ? m.reasoningEfforts.map((lv) => str(lv))
      : [...DEFAULT_REASONING_EFFORTS]
    out.defaultEffort = str(m.defaultEffort) || DEFAULT_THINKING_LEVEL
  }
  // 兼容开关独立于 reasoning 持久化（对齐后端 normalizeModelConfig）。
  if (m.supportsReasoningEffort === true) out.supportsReasoningEffort = true
  return out
}

function providerWrite(p: ApiProvider | ApiProviderDraft): ProviderWrite {
  return {
    id: str(p.id),
    name: str(p.name),
    baseUrl: str(p.baseUrl).replace(/\/+$/, ''),
    api: str(p.api),
    models: p.models.map(modelWrite),
  }
}

/** 目标 draft → PUT provider：新密钥（仅新输入）与 clearKey 才写入；改名附 previousId；其余瞬态字段剥离。 */
function targetProviderWrite(draft: ApiProviderDraft, previousId?: string): ProviderWrite {
  const out = providerWrite(draft)
  const apiKey = str(draft.apiKey)
  if (apiKey) out.apiKey = apiKey
  if (draft.clearKey === true) out.clearKey = true
  if (previousId && out.id !== previousId) out.previousId = previousId
  return out
}

function existingDefault(providers: ProviderWrite[], def: DefaultRef): DefaultRef {
  if (!def) return null
  const p = providers.find((x) => x.id === def.provider)
  return p && p.models.some((m) => m.id === def.model) ? { provider: def.provider, model: def.model } : null
}

/**
 * 组装「只保存目标卡片」的完整 PUT body：
 * - 已保存卡：基线其他 provider 顺序不变，目标位置替换为目标 draft（改名带 previousId）；
 * - 新增卡：追加到末尾（可带 apiKey）；
 * - 目标标记待删除且已保存：从基线删除；默认引用指向它时置 null；
 * - 目标待删除且是新增卡：返回 null（页面直接移除，不发 PUT）；
 * - 其他卡片的未保存 draft 绝不写入。
 */
export function buildCardPayload(input: {
  baseline: PersistedState
  cards: CardDraft[]
  targetUid: string
  defaultRef?: DefaultRef
}): SavePayload | null {
  const { baseline, cards, targetUid, defaultRef } = input
  const target = cards.find((c) => c.uid === targetUid)
  if (!target) throw new Error('目标 API 卡片不存在')

  if (target.isNew && target.draft.removed === true) return null

  let baselineProvider: ApiProvider | undefined
  if (!target.isNew) {
    baselineProvider = baseline.config.providers.find((p) => p.id === target.baselineId)
    if (!baselineProvider) throw new Error('基线配置中找不到该 API，请刷新后重试')
  }

  if (target.draft.removed !== true) {
    const errors = validateDraft(target.draft, cards)
    if (errors.length) throw new Error(errors[0])
  }

  const baseProviders = baseline.config.providers
  let providers: ProviderWrite[]
  if (target.isNew) {
    providers = [...baseProviders.map(providerWrite), targetProviderWrite(target.draft)]
  } else if (target.draft.removed === true) {
    providers = baseProviders.filter((p) => p.id !== baselineProvider!.id).map(providerWrite)
  } else {
    providers = baseProviders.map((p) =>
      p.id === baselineProvider!.id ? targetProviderWrite(target.draft, baselineProvider!.id) : providerWrite(p),
    )
  }

  const explicitDefault = defaultRef !== undefined
  let def: DefaultRef = explicitDefault ? defaultRef : baseline.config.defaultModel
  if (def && baselineProvider) {
    if (target.draft.removed === true) {
      if (def.provider === baselineProvider.id) def = null
    } else if (def.provider === baselineProvider.id) {
      // 改名迁移：默认引用跟着 provider 新 id 走；模型 id 不变，最终仍会校验存在性。
      def = { provider: str(target.draft.id), model: def.model }
    }
  }

  const resolvedDefault = existingDefault(providers, def)
  if (explicitDefault && def && !resolvedDefault) {
    throw new Error(`默认模型 ${def.provider}/${def.model} 不在列表里`)
  }

  return { providers, defaultModel: resolvedDefault, expectedRevision: baseline.revision }
}

/** 保存成功：更新基线、只重写目标卡（服务端规范化结果），其他卡草稿原样保留。 */
export function applySaveResponse(state: EditorState, targetUid: string, resp: SaveResponse): ApplySaveResult {
  const target = state.cards.find((c) => c.uid === targetUid)
  if (!target) throw new Error('目标 API 卡片不存在')
  const baseline: PersistedState = { config: cloneApiConfig(resp.config), revision: resp.revision }
  const uidMap: Record<string, string> = {}

  if (!target.isNew && target.draft.removed === true) {
    uidMap[targetUid] = ''
    return {
      state: { baseline, cards: state.cards.filter((c) => c.uid !== targetUid) },
      uidMap,
      removed: true,
    }
  }

  const newId = str(target.draft.id)
  const saved = resp.config.providers.find((p) => p.id === newId)
  if (!saved) throw new Error(`服务器未返回已保存的 API：${newId}`)
  const newUid = savedCardUid(saved.id)
  uidMap[targetUid] = newUid
  const nextCard: CardDraft = { uid: newUid, isNew: false, baselineId: saved.id, draft: draftFromProvider(saved) }
  return {
    state: {
      baseline,
      cards: state.cards.map((c) => (c.uid === targetUid ? nextCard : c)),
    },
    uidMap,
    removed: false,
  }
}

/** 无条件用服务端配置替换编辑器（无 dirty 自动刷新 / 409 放弃本地时使用）。 */
export function replaceWithServer(_state: EditorState, serverConfig: ApiConfig, serverRevision: string): EditorState {
  return {
    baseline: { config: cloneApiConfig(serverConfig), revision: serverRevision },
    cards: cardsFromConfig(serverConfig),
  }
}

/**
 * 轮询合并：
 * - revision 未变 → noop；
 * - 无任何 dirty 卡 → refreshed（整体替换）；
 * - 有 dirty → conflict（绝不覆盖草稿）。
 */
export function mergePolledConfig(state: EditorState, serverConfig: ApiConfig, serverRevision: string): MergeResult {
  if (serverRevision === state.baseline.revision) return { status: 'noop', state }
  const dirty = hasUnsavedChanges(state)
  if (dirty) return { status: 'conflict', state, serverConfig, serverRevision }
  return { status: 'refreshed', state: replaceWithServer(state, serverConfig, serverRevision), serverConfig, serverRevision }
}
