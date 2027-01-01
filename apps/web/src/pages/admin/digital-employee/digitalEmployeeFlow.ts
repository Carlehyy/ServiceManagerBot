import { emptyCodexAnswer, formNotes, hasCodexAnswer } from '../../../../../smbot/src/agent/acp/codex-input'
import type { DigitalEmployeeAsk, DigitalEmployeeAskOption, DigitalEmployeeAskQuestion, DigitalEmployeeConversation, DigitalEmployeeMessage, EmployeeConversationStatus } from './digitalEmployeeApi'

export const CONVERSATION_STATUS_LABELS: Record<EmployeeConversationStatus, string> = {
  idle: '空闲',
  running: '运行中',
  waiting_input: '等待回答',
  interrupted: '已中断',
}

export function conversationStatusVariant(status: EmployeeConversationStatus): 'outline' | 'info-light' | 'warning-light' | 'destructive-light' {
  if (status === 'running') return 'info-light'
  if (status === 'waiting_input') return 'warning-light'
  if (status === 'interrupted') return 'destructive-light'
  return 'outline'
}

export function isConversationActive(status: EmployeeConversationStatus): boolean {
  return status === 'running' || status === 'waiting_input'
}

/** 其它会话运行或等待用户回答时，缩短列表刷新间隔以便尽快发现进展。 */
export function hasOtherActiveEmployeeConversation(
  conversations: readonly DigitalEmployeeConversation[],
  currentConversationId: string | null,
): boolean {
  return conversations.some(item => item.id !== currentConversationId && isConversationActive(item.status))
}

/** 服务端重发事件或幂等重试时按消息 ID 合并；客户端 ID 用于跨刷新识别同一条用户消息。 */
export function mergeEmployeeMessage(items: DigitalEmployeeMessage[], incoming: DigitalEmployeeMessage): DigitalEmployeeMessage[] {
  const index = items.findIndex(item => item.id === incoming.id || (incoming.clientMessageId && item.clientMessageId === incoming.clientMessageId))
  if (index < 0) {
    // A local send response may arrive before older remote events from the same conversation.
    // A supplemental input can be committed after the original final event.
    const at = items.findIndex(item => item.createdAt > incoming.createdAt ||
      (incoming.desktop && incoming.role === 'user' && item.createdAt === incoming.createdAt && item.role === 'assistant' && !item.desktop))
    return at < 0 ? [...items, incoming] : [...items.slice(0, at), incoming, ...items.slice(at)]
  }
  const current = items[index]
  if (current.status !== 'running' && incoming.status === 'running') return items
  const merged = { ...current, ...incoming, clientMessageId: incoming.clientMessageId ?? current.clientMessageId }
  return items.map((item, itemIndex) => itemIndex === index ? merged : item)
}

export function mergeEmployeeMessages(items: DigitalEmployeeMessage[], incoming: DigitalEmployeeMessage[]): DigitalEmployeeMessage[] {
  return incoming.reduce(mergeEmployeeMessage, items)
}

export function upsertEmployeeConversation(items: DigitalEmployeeConversation[], incoming: DigitalEmployeeConversation): DigitalEmployeeConversation[] {
  const next = items.some(item => item.id === incoming.id)
    ? items.map(item => item.id === incoming.id ? incoming : item)
    : [incoming, ...items]
  return [...next].sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
}

/** 多选按服务端选项顺序输出，避免同一组答案因点击顺序不同而产生不同请求体。 */
export function toggleEmployeeOption(options: DigitalEmployeeAskOption[], selected: string[], value: string, checked: boolean): string[] {
  const next = checked ? [...selected, value] : selected.filter(item => item !== value)
  return options.filter(option => next.includes(option.value)).map(option => option.value)
}

const DECIMAL_ANSWER = /^-?\d+(?:\.\d+)?$/
const INTEGER_ANSWER = /^-?\d+$/
const DEFAULT_MAX_LENGTH = 4000
const DEFAULT_MAX_ITEMS = 50

function isNumericQuestion(question: DigitalEmployeeAskQuestion): boolean {
  return question.type === 'number' || question.type === 'integer'
}

/** ASK 的二维数组按问题顺序对齐；选项值原样保留，自由文本去首尾空白，未回答的选答题提交空数组。 */
export function employeeAskAnswers(questions: DigitalEmployeeAskQuestion[], drafts: string[][]): string[][] {
  return questions.map((question, index) => {
    const values = drafts[index] ?? []
    if (question.type === 'boolean' || (question.options?.length ?? 0) > 0) return [...values]
    return values.map(value => value.trim()).filter(Boolean)
  })
}

function numericAnswerError(question: DigitalEmployeeAskQuestion, values: string[]): string | undefined {
  if (values.length === 0 || (values.length === 1 && values[0] === '')) return undefined
  const integer = question.type === 'integer'
  const invalidText = integer ? '请输入有效整数' : '请输入有效数字'
  if (values.length !== 1 || !(integer ? INTEGER_ANSWER : DECIMAL_ANSWER).test(values[0]!)) return invalidText
  const value = Number(values[0])
  if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value))) return invalidText
  if (question.minimum !== undefined && value < question.minimum) return `答案不能小于 ${question.minimum}`
  if (question.maximum !== undefined && value > question.maximum) return `答案不能大于 ${question.maximum}`
  return undefined
}

export function missingRequiredEmployeeAnswers(questions: DigitalEmployeeAskQuestion[], drafts: string[][]): number[] {
  return questions.flatMap((question, index) => question.required && employeeAskAnswers([question], [drafts[index] ?? []])[0].length === 0 ? [index] : [])
}

export function invalidEmployeeNumberAnswers(questions: DigitalEmployeeAskQuestion[], drafts: string[][]): number[] {
  return questions.flatMap((question, index) => isNumericQuestion(question) && numericAnswerError(question, drafts[index] ?? []) ? [index] : [])
}

/** 按实际提交的答案校验；可选题不回答时跳过格式、范围、长度与数量约束。 */
export function employeeAskFieldErrors(questions: DigitalEmployeeAskQuestion[], drafts: string[][], codexAsync = false): Record<number, string> {
  const errors: Record<number, string> = {}
  questions.forEach((question, index) => {
    const raw = drafts[index] ?? []
    const values = employeeAskAnswers([question], [raw])[0]
    if (question.required && values.length === 0) {
      errors[index] = '请回答这个问题'
      return
    }
    if (isNumericQuestion(question)) {
      const error = numericAnswerError(question, raw)
      if (error) errors[index] = error
      return
    }
    if (values.length === 0) return
    if (question.multiSelect) {
      if (new Set(values).size !== values.length) errors[index] = '请勿重复选择同一项'
      else if (values.some(value => !question.options?.some(option => option.value === value))) errors[index] = '请选择列表中的选项'
      else if (values.length < (question.minItems ?? 0)) errors[index] = `至少选择 ${question.minItems} 项`
      else if (values.length > (question.maxItems ?? DEFAULT_MAX_ITEMS)) errors[index] = `最多选择 ${question.maxItems ?? DEFAULT_MAX_ITEMS} 项`
      return
    }
    if (question.type === 'boolean') {
      if (values.length !== 1 || (values[0] !== 'true' && values[0] !== 'false')) errors[index] = '请选择是或否'
      return
    }
    if (values.length !== 1) {
      errors[index] = '请只提供一个答案'
      return
    }
    const value = values[0]!
    if (question.options?.length && !question.options.some(option => option.value === value)) {
      errors[index] = '请选择列表中的选项'
      return
    }
    if (value.length < (question.minLength ?? 0)) errors[index] = `至少输入 ${question.minLength} 个字符`
    else if (value.length > (question.maxLength ?? DEFAULT_MAX_LENGTH)) errors[index] = `最多输入 ${question.maxLength ?? DEFAULT_MAX_LENGTH} 个字符`
  })
  if (codexAsync && questions.length && !Object.keys(errors).length) {
    const answers = employeeAskAnswers(questions, drafts)
    const content = Object.fromEntries(questions.map((question, i) => [question.id, answers[i]?.[0]]))
    if (!hasCodexAnswer(content)) errors[0] = emptyCodexAnswer
  }
  return errors
}

/** 把协议约束转成紧邻控件的简短填写要求。 */
export function employeeAskRequirements(question: DigitalEmployeeAskQuestion): string[] {
  const requirements: string[] = []
  if (question.type === 'integer') requirements.push('须为整数')
  if (question.minimum !== undefined && question.maximum !== undefined) requirements.push(`范围为 ${question.minimum} 到 ${question.maximum}`)
  else if (question.minimum !== undefined) requirements.push(`不能小于 ${question.minimum}`)
  else if (question.maximum !== undefined) requirements.push(`不能大于 ${question.maximum}`)
  if (question.minLength !== undefined) requirements.push(`至少 ${question.minLength} 个字符`)
  if (question.maxLength !== undefined) requirements.push(`最多 ${question.maxLength} 个字符`)
  if (question.minItems !== undefined) requirements.push(`至少选择 ${question.minItems} 项`)
  if (question.maxItems !== undefined) requirements.push(`最多选择 ${question.maxItems} 项`)
  return requirements
}

/** 按提问 ID 合并：同一张表单只保留最新状态。 */
export function upsertEmployeeAsk(items: DigitalEmployeeAsk[], incoming: DigitalEmployeeAsk): DigitalEmployeeAsk[] {
  return items.some(item => item.id === incoming.id)
    ? items.map(item => item.id === incoming.id ? incoming : item)
    : [...items, incoming].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
}

/** 聊天记录里一题的回答：布尔题显示「是 / 否」，选择题显示用户当时看到的选项文字而不是内部值，多选用顿号连接；没填写或旧记录没有保存回答时如实说明。 */
export function employeeAnswerText(ask: DigitalEmployeeAsk, index: number): string {
  const answers = ask.answers?.[index]
  if (!answers) return '（未记录）'
  if (answers.length === 0) return '未填写'
  const question = ask.questions[index]
  if (question?.type === 'boolean') return answers.map(value => (value === 'true' ? '是' : '否')).join('、')
  if (question?.options?.length) {
    const labelOf = (value: string) => question.options?.find(option => option.value === value)?.label || value
    return answers.map(labelOf).join('、')
  }
  return answers.join('、')
}

export function formatEmployeeTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const date = new Date(seconds * 1000)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

export function employeeMessageRole(role: DigitalEmployeeMessage['role']): string {
  if (role === 'user') return '我'
  if (role === 'assistant') return '助手'
  return '系统'
}

export const EMPLOYEE_STOP_UNKNOWN = '无法确认任务已停止，请先到目标电脑核对，后续消息已暂停'

/** 回复被中断且没有任何正文时，消息里存的是这些说明之一；页面只显示一行提示，不再排成一段正文。 */
export const EMPLOYEE_INTERRUPT_NOTICES: readonly string[] = [
  '已取消，任务尚未提交',
  '目标电脑已确认停止',
  '执行授权已到期，目标电脑已停止任务',
  '助手权限已变化，本轮已结束',
  EMPLOYEE_STOP_UNKNOWN,
  '本轮已停止',
  'OpenBot 响应超时',
  '已停止接收，未能确认远端任务已停止，请在 OpenBot 中检查',
  '助手等待超时，本轮已结束',
  '助手等待超时，本轮已结束，请重新发送消息',
  '助手响应超时，本轮已结束',
  '助手响应超时，本轮已结束，请重新发送消息',
  '助手已连续 1 小时无进展，本轮已停止。请先核对已完成的操作。',
  '助手的提问等待回答已超时，本轮已结束，请重新发送消息',
  '目标电脑连接中断，请确认 Daemon 在线后重试',
]

/** 冷会话开跑时服务端写下的说明：这一轮助手带着此前的对话记录接续了上下文。它跟在这一轮的回复下面，本轮结束后也留着。 */
const CONTINUATION_NOTICE = /^已为助手接续此前 \d+ 轮对话的上下文$/

export function isContinuationNotice(notice: string | null | undefined): boolean {
  return Boolean(notice && CONTINUATION_NOTICE.test(notice))
}

/** 会话标题：折成单行并去掉首尾空白，与服务端的长度口径一致（120 个字符，按码点计）。 */
export function normalizeConversationTitle(raw: string): { ok: true; title: string } | { ok: false; error: string } {
  const title = raw.replace(/\s+/g, ' ').trim()
  if (!title) return { ok: false, error: '请输入会话标题' }
  if (title.includes('\u0000')) return { ok: false, error: '标题包含无效字符' }
  if (Array.from(title).length > 120) return { ok: false, error: '标题最多 120 个字符' }
  return { ok: true, title }
}

/** 问题标题像占位符（field、field-1、question_0…）而说明里写着真正的问题时，用说明代替标题。 */
export function employeeQuestionLabel(question: DigitalEmployeeAskQuestion): string {
  const label = (question.label ?? '').trim()
  const description = (question.description ?? '').trim()
  if (/^(?:field|question|q|prompt|input)[\s_-]*\d*$/i.test(label) && description) return description
  return label || '问题'
}

/**
 * 选择题旁边的「自定义回答」输入框（ZCode 的 *_other、DeepSeek 的 *_custom）。
 * 助手约定：填了自定义内容就忽略所选选项，所以两者必须互斥。返回它所属的选择题下标，不是伴随字段时返回 null。
 */
export function employeeCompanionOf(questions: DigitalEmployeeAskQuestion[], index: number): number | null {
  const question = questions[index]
  if (!question || question.multiSelect || (question.options?.length ?? 0) > 0) return null
  if (question.type && question.type !== 'text' && question.type !== 'string') return null
  const text = ' '.concat(question.label ?? '', ' ', question.description ?? '').trim()
  const custom = /custom value|overrides the selection|type a custom answer|^↳/i.test(text)
  for (let main = index - 1; main >= 0; main -= 1) {
    const candidate = questions[main]
    if ((candidate.options?.length ?? 0) === 0 || candidate.multiSelect) continue
    const named = question.id === candidate.id + '_other' || question.id === candidate.id + '_custom' || question.id.startsWith(candidate.id + '_')
    if (named || custom) return main
  }
  return null
}

export function employeeAskStatus(ask: DigitalEmployeeAsk): string {
  switch (ask.status) {
    case 'unavailable': return formNotes[ask.issue ?? 'limits']
    case 'declined': return '已拒绝回答'
    case 'dismissed': return '已取消表单'
    case 'sending': return '等待电脑提交'
    case 'submitted': return '已提交回答'
    case 'failed': return '回答未送达，请用新消息补充'
    case 'unconfirmed': return '回答是否送达待核实，请先查看助手回复'
    case 'expired':
    case 'cancelled': return formNotes.expired
    default: return '已回答助手的提问'
  }
}

/** 聊天记录和复制对话共用。将自定义回答并入所属选择题。 */
export function employeeAnsweredEntries(asks: readonly DigitalEmployeeAsk[]): Array<{ askId: string; index: number; label: string; answer: string }> {
  const entries: Array<{ askId: string; index: number; label: string; answer: string }> = []
  for (const ask of asks) {
    ask.questions.forEach((question, index) => {
      if (employeeCompanionOf(ask.questions, index) !== null) return
      const companionIndex = ask.questions.findIndex((_, candidate) => employeeCompanionOf(ask.questions, candidate) === index)
      const custom = companionIndex >= 0 ? employeeAnswerText(ask, companionIndex) : ''
      const answer = employeeAnswerText(ask, index)
      entries.push({ askId: ask.id, index, label: employeeQuestionLabel(question), answer: custom && custom !== '未填写' ? custom : answer })
    })
  }
  return entries
}

/**
 * 最后一条助手回复失败或被停止时，返回这一轮可以一键重发的用户原文；其余情况返回空串。
 * 只认会话末尾的那一轮：更早的失败留在记录里，不再提供重试。
 */
export function retryablePrompt(messages: readonly DigitalEmployeeMessage[]): string {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant' || (last.status !== 'failed' && last.status !== 'interrupted')) return ''
  for (let index = messages.length - 2; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user') continue
    return message.status === 'complete' ? message.text.trim() : ''
  }
  return ''
}

/** 别的会话有了进展：一轮结束、需要用户补充信息，或没有完成。 */
export type EmployeeConversationNoticeKind = 'replied' | 'waiting' | 'stopped'

export interface EmployeeConversationNotice {
  /** 会话、新状态与最后一条回复组成的去重键。 */
  key: string
  id: string
  agentId: string
  title: string
  kind: EmployeeConversationNoticeKind
}

/**
 * 列表刷新前后比对：别的会话从运行中（或等待回答）走出来时提醒一次，带「查看」直达。
 * 当前正在看的会话不提醒（用户看得到）；刷新前不在列表里、或之前不在进行中的会话也不提醒。
 * 调用方把返回的键记下来，同一状态不再重复提醒。
 */
export function employeeConversationNotices(
  before: readonly DigitalEmployeeConversation[],
  after: readonly DigitalEmployeeConversation[],
  currentConversationId: string | null,
  notified: ReadonlySet<string>,
): { notices: EmployeeConversationNotice[]; keys: string[] } {
  const previous = new Map(before.map(item => [item.id, item] as const))
  const notices: EmployeeConversationNotice[] = []
  const keys: string[] = []
  for (const item of after) {
    const prior = previous.get(item.id)
    if (!prior || !isConversationActive(prior.status) || prior.status === item.status || item.status === 'running') continue
    if (item.id === currentConversationId) continue
    const kind: EmployeeConversationNoticeKind = item.status === 'waiting_input' ? 'waiting' : item.status === 'interrupted' ? 'stopped' : 'replied'
    const key = `${item.id}:${item.status}:${item.lastReplyId ?? ''}`
    if (notified.has(key)) continue
    keys.push(key)
    notices.push({ key, id: item.id, agentId: item.agentId, title: item.title, kind })
  }
  return { notices, keys }
}

export function employeeNoticeText(notice: Pick<EmployeeConversationNotice, 'title' | 'kind'>): string {
  const title = notice.title.trim() || '新会话'
  if (notice.kind === 'waiting') return `「${title}」在等你补充信息`
  if (notice.kind === 'stopped') return `「${title}」这一轮没有完成`
  return `「${title}」已回复`
}

/** 复制出来的对话里每条消息前的本地时间：月-日 时:分；无效时间留空。 */
function transcriptStamp(seconds: number): string {
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(seconds) || seconds <= 0 || Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 把一段会话整理成可以直接粘贴的 Markdown：标题行之后按时间列出我说的话与助手的回复，
 * 助手回答前被问过的问题连答案一起带上。运行中的回复、失败的占位文案和中断提示不是助手说过的话，不带；
 * 没有任何可带的正文时返回空串。
 */
export function transcriptEntries(
  conversation: { title: string },
  agent: { name: string } | null,
  messages: readonly DigitalEmployeeMessage[],
  askHistory: readonly DigitalEmployeeAsk[] = [],
): { text: string; question?: string }[] {
  const stamp = (seconds: number) => (transcriptStamp(seconds) ? `[${transcriptStamp(seconds)}] ` : '')
  const blocks: { text: string; question?: string }[] = []
  for (const [index, message] of messages.entries()) {
    const text = message.text.trim()
    if (!text) continue
    if (message.role === 'user') {
      if (message.status !== 'complete') continue
      blocks.push({ text: `${stamp(message.createdAt)}我：\n${text}` })
      continue
    }
    if (message.role !== 'assistant' || message.status === 'running' || message.status === 'failed') continue
    // 被停止且只留下提示语的回复没有正文；留下了正文的照带，并注明不是完整回复。
    if (message.status === 'interrupted' && EMPLOYEE_INTERRUPT_NOTICES.includes(text)) continue
    const answered = askHistory.filter(ask => ask.messageId === message.id && (!ask.status || ask.status === 'answered' || ask.status === 'submitted'))
    const asks = employeeAnsweredEntries(answered)
    const lines = [
      `${stamp(message.createdAt)}${agent?.name ?? '助手'}：`,
      ...(asks.length ? ['（回答助手的提问）', ...asks.map(entry => `- ${entry.label}：${entry.answer}`)] : []),
      text,
      ...(message.status === 'interrupted' ? ['（以上为停止前已生成的内容）'] : []),
    ]
    // Pair before filtering. Skipped system and failed messages must not
    // accidentally join a chart to the input of another turn.
    const previous = messages[index - 1]
    blocks.push({ text: lines.join('\n'), question: previous?.role === 'user' ? previous.text : undefined })
  }
  if (!blocks.length) return []
  return [{ text: `# ${agent?.name ?? '助手'} · ${conversation.title.trim() || '新会话'}` }, ...blocks]
}

export function conversationBlocks(...args: Parameters<typeof transcriptEntries>): string[] {
  return transcriptEntries(...args).map(entry => entry.text)
}

export function buildConversationTranscript(...args: Parameters<typeof conversationBlocks>): string {
  return conversationBlocks(...args).join('\n\n')
}
