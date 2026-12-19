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

/** 服务端重发事件或幂等重试时按消息 ID 合并；客户端 ID 用于跨刷新识别同一条用户消息。 */
export function mergeEmployeeMessage(items: DigitalEmployeeMessage[], incoming: DigitalEmployeeMessage): DigitalEmployeeMessage[] {
  const index = items.findIndex(item => item.id === incoming.id || (incoming.clientMessageId && item.clientMessageId === incoming.clientMessageId))
  if (index < 0) return [...items, incoming]
  const current = items[index]
  const merged = { ...current, ...incoming, clientMessageId: incoming.clientMessageId ?? current.clientMessageId }
  return items.map((item, itemIndex) => itemIndex === index ? merged : item)
}

export function mergeEmployeeMessages(items: DigitalEmployeeMessage[], incoming: DigitalEmployeeMessage[]): DigitalEmployeeMessage[] {
  return incoming.reduce(mergeEmployeeMessage, items)
}

export function upsertEmployeeConversation(items: DigitalEmployeeConversation[], incoming: DigitalEmployeeConversation): DigitalEmployeeConversation[] {
  const next = items.some(item => item.id === incoming.id)
    ? items.map(item => item.id === incoming.id ? { ...item, ...incoming } : item)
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
export function employeeAskFieldErrors(questions: DigitalEmployeeAskQuestion[], drafts: string[][]): Record<number, string> {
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
    ? items.map(item => item.id === incoming.id ? { ...item, ...incoming } : item)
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

/** 回复被中断且没有任何正文时，消息里存的是这些说明之一；页面只显示一行提示，不再排成一段正文。 */
export const EMPLOYEE_INTERRUPT_NOTICES: readonly string[] = [
  '本轮已停止',
  '助手等待超时，本轮已结束',
  '助手等待超时，本轮已结束，请重新发送消息',
  '助手响应超时，本轮已结束',
  '助手响应超时，本轮已结束，请重新发送消息',
  '助手的提问等待回答已超时，本轮已结束，请重新发送消息',
  '目标电脑连接中断，请确认 Daemon 在线后重试',
]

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
