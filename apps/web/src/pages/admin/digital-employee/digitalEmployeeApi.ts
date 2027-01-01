import { readIslandEvents } from '@/lib/island'
import { api, ApiError } from '@/lib/api'

/** 数字员工接口只认当前登录会话；可用助手、会话与消息均由服务端按成员归属过滤。 */
export const DIGITAL_EMPLOYEE_PATH = '/api/admin/digital-employee'

export type EmployeeConversationStatus = 'idle' | 'running' | 'waiting_input' | 'interrupted'
export type EmployeeMessageStatus = 'complete' | 'running' | 'failed' | 'interrupted'
export type EmployeeEventId = string | number

export interface DigitalEmployeeAgent {
  group?: string
  pinned?: boolean
  cwd?: string
  /** 仅所有者可见，用于打开自己的关联电脑。 */
  hostId?: string
  avatar?: { shape: string; tone: string; revision: string; image?: boolean }
  requiredDaemon?: string
  selectionDaemon?: string
  controlsDaemon?: string
  defaultModel?: string
  defaultThought?: string
  id: string
  name: string
  description?: string
  /** 别人共享给我的助手（所有者开启了共享且没有停用）。 */
  shared?: boolean
  /** 所有者没有停用它；停用后从名册隐藏，已有会话仍可只读打开。 */
  enabled?: boolean
  /** 所在电脑的 Daemon 在线。只在展示与发送前提示时使用，连不连得上以实际发送的结果为准。 */
  online?: boolean
  daemonUpdate?: import('../daemonProgress').DaemonProgress
  /** 旧版接口的停用标记：只在服务端还没更新时出现，新代码一律经 employeeAgentBlock 判断。 */
  offline?: boolean
}

export interface DigitalEmployeeConversation {
  parentId?: string
  forkId?: string
  cwd?: string
  settingsAt?: number
  thought?: string
  usage?: { used: number; size: number }
  manualUnread?: string
  replyAt?: number
  replyPreview?: string
  model?: string
  lastFailed?: boolean
  pinned?: boolean
  archived?: boolean
  id: string
  agentId: string
  title: string
  status: EmployeeConversationStatus
  createdAt: number
  updatedAt: number
  /** 列表附带的短摘要和最近一条已结束的助手回复；创建、发送接口不一定附带。 */
  preview?: string
  lastReplyId?: string
  readReplyId?: string
  queueStamp?: string
}

export interface DigitalEmployeeMessage {
  desktop?: true
  livePreview?: true
  quoteId?: string
  steps?: { kind: string; status?: string; files: string[]; changes?: { name: string; patch: string; truncated: boolean }[] }[]
  id: string
  conversationId: string
  clientMessageId?: string
  role: 'user' | 'assistant' | 'system'
  text: string
  elapsedMs?: number
  status: EmployeeMessageStatus
  createdAt: number
}

export interface DigitalEmployeeAskOption {
  value: string
  label: string
  description?: string
}

export interface DigitalEmployeeAskQuestion {
  id: string
  label: string
  description?: string
  required?: boolean
  /** 缺省按 string 处理；integer 保留协议语义，options 只在 string 问题中生成单选或多选控件。 */
  type?: 'text' | 'string' | 'number' | 'integer' | 'boolean'
  options?: DigitalEmployeeAskOption[]
  multiSelect?: boolean
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
}

export interface DigitalEmployeeAsk {
  id: string
  message?: string
  questions: DigitalEmployeeAskQuestion[]
  /** 所属的助手消息；已回答的提问按它归到聊天记录里对应的那条回复前。 */
  messageId?: string
  issue?: 'expired' | 'limits' | 'secret' | 'capacity'
  codexAsync?: boolean
  status?: 'pending' | 'answered' | 'cancelled' | 'sending' | 'submitted' | 'failed' | 'unconfirmed' | 'declined' | 'dismissed' | 'expired' | 'unavailable'
  createdAt?: number
  /** 用户提交的回答，与问题列表逐题对应。 */
  answers?: string[][]
}

export type DigitalEmployeeEvent =
  | { id: EmployeeEventId; type: 'message'; message: DigitalEmployeeMessage }
  | { id: EmployeeEventId; type: 'ask'; ask: DigitalEmployeeAsk }
  /** 运行中的附带说明，例如助手的授权请求被自动拒绝。 */
  | { id: EmployeeEventId; type: 'status'; status: EmployeeConversationStatus; notice?: string }
  | { id: EmployeeEventId; type: 'error'; error: string }

export type QueueItem = { clientMessageId: string; text: string; turn?: string }
export type QueueMode = 'tail' | 'first' | 'now' | 'steer' | 'queue' | 'remove'
export interface DigitalEmployeeEventsResult {
  queue?: QueueItem[]
  events: DigitalEmployeeEvent[]
  lastEventId: EmployeeEventId
  hasMore: boolean
  status: EmployeeConversationStatus
}

export const MESSAGE_PAGE_SIZE = 100
export interface DigitalEmployeeConversationSnapshot {
  hasOlder?: boolean
  notice?: string
  queue?: QueueItem[]
  messages: DigitalEmployeeMessage[]
  asks: DigitalEmployeeAsk[]
  askHistory: DigitalEmployeeAsk[]
  lastEventId: EmployeeEventId
  status: EmployeeConversationStatus
}

export interface DigitalEmployeeMessageRequest {
  conversationId: string
  clientMessageId: string
  text: string
}

const conversationPath = (id: string) => `${DIGITAL_EMPLOYEE_PATH}/conversations/${encodeURIComponent(id)}`

export function listDigitalEmployeeAgents(signal?: AbortSignal): Promise<{ agents: DigitalEmployeeAgent[] }> {
  return api('GET', `${DIGITAL_EMPLOYEE_PATH}/agents`, undefined, { signal })
}

export function listDigitalEmployeeConversations(agentId?: string, signal?: AbortSignal): Promise<{ conversations: DigitalEmployeeConversation[] }> {
  const query = agentId ? `?${new URLSearchParams({ agentId })}` : ''
  return api('GET', `${DIGITAL_EMPLOYEE_PATH}/conversations${query}`, undefined, { signal })
}

export function createDigitalEmployeeConversation(input: { agentId: string; title?: string; cwd?: string }): Promise<{ conversation: DigitalEmployeeConversation }> {
  return api('POST', `${DIGITAL_EMPLOYEE_PATH}/conversations`, input)
}

export function listDigitalEmployeeMessages(id: string, signal?: AbortSignal, page?: { before?: string; after?: string; around?: string }): Promise<{ hasOlder?: boolean; hasNewer?: boolean; notice?: string; queue?: QueueItem[]; messages: DigitalEmployeeMessage[]; asks?: DigitalEmployeeAsk[]; askHistory?: DigitalEmployeeAsk[]; status?: EmployeeConversationStatus; lastEventId?: number }> {
  const query = page ? '?' + new URLSearchParams({ limit: String(MESSAGE_PAGE_SIZE), ...page }) : ''
  return api('GET', `${conversationPath(id)}/messages${query}`, undefined, { signal })
}

export function acknowledgeReply(id: string, readReplyId: string): Promise<{ readReplyId: string }> {
  return api('PATCH', conversationPath(id), { readReplyId })
}

export function sendDigitalEmployeeMessage(id: string, input: QueueItem & { mode?: QueueMode; resume?: string; replyId?: string; turn?: string; item?: string }): Promise<{ queue?: QueueItem[]; message?: DigitalEmployeeMessage; conversation?: DigitalEmployeeConversation }> {
  return api('POST', `${conversationPath(id)}/messages`, input)
}

export function newClientMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 同一草稿发送失败后可安全重试；内容或会话变化才创建新的幂等键。 */
export function resolveDigitalEmployeeMessageRequest(
  previous: DigitalEmployeeMessageRequest | null,
  conversationId: string,
  text: string,
  createClientMessageId: () => string = newClientMessageId,
): DigitalEmployeeMessageRequest {
  if (previous?.conversationId === conversationId && previous.text === text) return previous
  return { conversationId, clientMessageId: createClientMessageId(), text }
}

export async function pollDigitalEmployeeEvents(id: string, after?: EmployeeEventId, signal?: AbortSignal): Promise<DigitalEmployeeEventsResult> {
  const result = await readIslandEvents<DigitalEmployeeEventsResult>(id, String(after ?? 0), signal).catch(() => undefined)
  if (result) return result
  const query = after === undefined ? '' : `?${new URLSearchParams({ after: String(after) })}`
  return api('GET', `${conversationPath(id)}/events${query}`, undefined, { signal })
}

/** 历史消息与 pending asks 已包含当前快照；只定位最新游标，不把历史事件作为增量重放。 */
export async function loadDigitalEmployeeConversationSnapshot(id: string, signal?: AbortSignal): Promise<DigitalEmployeeConversationSnapshot> {
  // 消息页同时返回状态和游标。旧服务缺字段时，取游标后必须重读历史，避免漏掉两次请求间的事件。
  let history = await listDigitalEmployeeMessages(id, signal, {})
  let cursor: DigitalEmployeeEventsResult | undefined
  if (history.lastEventId == null || !history.status) {
    cursor = await pollDigitalEmployeeEvents(id, 'latest', signal)
    history = await listDigitalEmployeeMessages(id, signal, {})
  }
  const lastEventId = history.lastEventId ?? cursor?.lastEventId
  const status = history.status ?? cursor?.status
  if (lastEventId == null || !status) throw new Error('会话快照不完整，请重试')
  return { hasOlder: history.hasOlder, notice: history.notice, queue: history.queue, messages: history.messages, asks: history.asks ?? [], askHistory: history.askHistory ?? [], lastEventId, status }
}

/** 单轮串行读尽增量事件；分页只看 hasMore，不能被中间页的终态提前截断。 */
export async function drainDigitalEmployeeEvents(id: string, after: EmployeeEventId = 0, signal?: AbortSignal): Promise<DigitalEmployeeEventsResult> {
  const events: DigitalEmployeeEvent[] = []
  let cursor = after
  let result: DigitalEmployeeEventsResult
  do {
    result = await pollDigitalEmployeeEvents(id, cursor, signal)
    events.push(...result.events)
    cursor = result.lastEventId
  } while (result.hasMore)
  return { ...result, events }
}

export function answerDigitalEmployeeAsk(id: string, askId: string, answers: string[][], action?: 'decline' | 'cancel'): Promise<{ ok: true }> {
  return api('POST', `${conversationPath(id)}/asks/${encodeURIComponent(askId)}/answer`, { answers, action })
}

export function cancelDigitalEmployeeConversation(id: string, replyId?: string, turn?: string): Promise<{ ok: true; stopping?: true }> {
  const url = `${conversationPath(id)}/cancel`
  return replyId || turn ? api('POST', url, { replyId, turn }) : api('POST', url)
}

/** 重命名：只改标题，不动更新时间与列表排序。空白或超过 120 个字符由服务端拒绝。 */
export function renameDigitalEmployeeConversation(id: string, title: string): Promise<{ conversation: DigitalEmployeeConversation }> {
  return api('PATCH', conversationPath(id), { title })
}

/** 删除会话及其全部消息；正在运行的一轮先被停止。 */
export function deleteDigitalEmployeeConversation(id: string): Promise<{ ok: true }> {
  return api('DELETE', conversationPath(id))
}

/** 4xx 的可处理原因原样展示；网络与 5xx 不泄露英文实现细节。 */
export function digitalEmployeeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)) return fallback
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}

export async function employeeModels(id: string, signal?: AbortSignal): Promise<string[]> {
  return (await employeeCatalog(id, signal)).ids
}

export type ModelChoice = {
  id: string
  provider?: string
  verifiedAt?: number
  thought?: { values: string[]; current: string }
}

type CatalogResponse = {
  choices?: ModelChoice[]
  fetchedAt?: number
  ids?: unknown; defaultModel?: unknown; skills?: unknown; requiresControlUpdate?: boolean
  thought?: { values: string[]; current: string }; compact?: boolean
  pending?: boolean; previousIds?: unknown; revision?: unknown
}

function modelIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.trim())
}

function waitForCatalog(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const abort = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

export async function employeeCatalog(id: string, signal?: AbortSignal, model?: string, waiting?: (previousIds?: string[]) => void,
  directory?: { refresh: boolean; detail: boolean }) {
  const params = new URLSearchParams()
  if (model) params.set('model', model)
  if (waiting) params.set('recover', '1')
  if (directory) {
    params.set('directory', '1')
    if (directory.refresh) params.set('refresh', '1')
    if (directory.detail) params.set('detail', '1')
  }
  const deadline = Date.now() + 10 * 60_000
  let backoff = 1000
  let result: CatalogResponse
  for (;;) {
    signal?.throwIfAborted()
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw Error('等待超时')
    const query = params.size ? '?' + params.toString() : ''
    const timeout = AbortSignal.timeout(Math.min(30_000, remaining))
    const request = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      result = await api<CatalogResponse>('GET', `${DIGITAL_EMPLOYEE_PATH}/agents/${encodeURIComponent(id)}/models${query}`, undefined, { signal: request })
    } catch (reason) {
      if (timeout.aborted) throw Error(Date.now() >= deadline ? '等待超时' : '读取超时')
      throw reason
    }
    if (!waiting || result?.pending !== true) break
    // Only a pending read can be repeated. Never retry settings, prompts or other errors.
    if (typeof result.revision !== 'string' || !result.revision || result.revision.length > 128 ||
        (params.has('revision') && params.get('revision') !== result.revision)) throw Error('助手配置已变化')
    params.set('revision', result.revision)
    waiting(modelIds(result.previousIds) && result.previousIds.length ? result.previousIds : undefined)
    await waitForCatalog(Math.min(backoff, deadline - Date.now()), signal)
    backoff = Math.min(backoff * 2, 5000)
  }
  const ids = result?.ids
  if (!modelIds(ids)) throw Error('模型列表格式错误')
  const skills: string[] = Array.isArray(result.skills) ? result.skills.filter(name => typeof name === 'string') : []
  const defaultModel = typeof result.defaultModel === 'string' && ids.includes(result.defaultModel) ? result.defaultModel : undefined
  const { choices, fetchedAt } = result
  if (choices && (!Array.isArray(choices) || choices.length !== ids.length ||
      choices.some((c, i) => c?.id !== ids[i] || (c.provider !== undefined && typeof c.provider !== 'string'))))
    throw Error('模型目录格式错误')
  return { ids, choices, fetchedAt, skills, defaultModel, thought: result.thought, compact: result.compact, requiresControlUpdate: result.requiresControlUpdate }
}

export function takeQueuedMessage(id: string, removeQueued: string) {
  return api<{ queue: QueueItem[] }>('PATCH', conversationPath(id), { removeQueued })
}

/** 仅精简本平台 MiniMax 提供商的显示名称，传给 ACP 的仍是完整 ID。 */
export function modelLabel(id: string) {
  const name = id.replace(/^(?:minimax|deepseek-official)::/, '')
  if (name === 'deepseek-flash') return 'DeepSeek Flash'
  if (name === 'deepseek-v4-pro') return 'DeepSeek V4 Pro'
  return name
}
