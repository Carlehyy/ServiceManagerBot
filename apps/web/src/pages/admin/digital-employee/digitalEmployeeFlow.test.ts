import { describe, expect, it } from 'vitest'
import type { DigitalEmployeeAskQuestion, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import {
  CONVERSATION_STATUS_LABELS,
  conversationStatusVariant,
  EMPLOYEE_INTERRUPT_NOTICES,
  employeeAskAnswers,
  employeeAskFieldErrors,
  employeeAskRequirements,
  formatEmployeeTime,
  isConversationActive,
  mergeEmployeeMessage,
  mergeEmployeeMessages,
  invalidEmployeeNumberAnswers,
  missingRequiredEmployeeAnswers,
  toggleEmployeeOption,
  upsertEmployeeConversation,
  upsertEmployeeAsk,
  employeeAnswerText,
  employeeQuestionLabel,
  employeeCompanionOf,
} from './digitalEmployeeFlow'

const message = (overrides: Partial<DigitalEmployeeMessage> = {}): DigitalEmployeeMessage => ({
  id: 'm1', conversationId: 'c1', role: 'user', text: '原文', status: 'complete', createdAt: 100, ...overrides,
})

const conversation = (overrides: Partial<DigitalEmployeeConversation> = {}): DigitalEmployeeConversation => ({
  id: 'c1', agentId: 'writer', title: '会话一', status: 'idle', createdAt: 100, updatedAt: 100, ...overrides,
})

describe('数字员工会话归并', () => {
  it('同一消息 ID 的流式事件更新原文，不追加重复项', () => {
    const running = message({ id: 'a1', role: 'assistant', text: '正在', status: 'running' })
    const next = mergeEmployeeMessage([message(), running], { ...running, text: '完整回答', status: 'complete' })
    expect(next).toHaveLength(2)
    expect(next[1]).toMatchObject({ id: 'a1', text: '完整回答', status: 'complete' })
  })

  it('clientMessageId 识别幂等重试，同 ID 更新保留已有客户端 ID', () => {
    const first = message({ clientMessageId: 'client-1' })
    const retry = { ...first, id: 'server-id-2', text: '服务端原文' }
    expect(mergeEmployeeMessage([first], retry)).toEqual([retry])
    const updated = { ...first, text: '流式更新', clientMessageId: undefined }
    expect(mergeEmployeeMessage([first], updated)).toEqual([{ ...updated, clientMessageId: 'client-1' }])
    expect(mergeEmployeeMessages([], [first, first])).toEqual([first])
  })

  it('新会话置顶，已有会话保留最新状态并按更新时间排序', () => {
    const existing = conversation()
    const other = conversation({ id: 'c2', title: '会话二', updatedAt: 200 })
    expect(upsertEmployeeConversation([existing], other).map(item => item.id)).toEqual(['c2', 'c1'])
    expect(upsertEmployeeConversation([other, existing], { ...existing, status: 'running' })[1]).toMatchObject({ id: 'c1', status: 'running' })
    expect(upsertEmployeeConversation([other], { ...existing, updatedAt: 300 })[0].id).toBe('c1')
  })
})

describe('ASK 结构化答案', () => {
  const questions = [
    { id: 'q1', label: '问题一', required: true },
    { id: 'q2', label: '问题二' },
    { id: 'q3', label: '问题三', required: true },
  ]

  it('按问题顺序输出 string[][]，文本去首尾空白，选答题与未选择项为 []', () => {
    expect(employeeAskAnswers(questions, [[' 答案一 '], [], [' 答案三\n第二行 ']])).toEqual([['答案一'], [], ['答案三\n第二行']])
    expect(employeeAskAnswers([{ id: 'multi', label: '多选', type: 'string', multiSelect: true }], [[' a ', '', 'b']])).toEqual([['a', 'b']])
  })

  it('只报告未填写的必填题，不把所有问题强制必填', () => {
    expect(missingRequiredEmployeeAnswers(questions, [[], ['选答'], [' ']])).toEqual([0, 2])
    expect(missingRequiredEmployeeAnswers(questions, [['一'], [], ['三']])).toEqual([])
    expect(missingRequiredEmployeeAnswers([{ id: 'bool', label: '确认', type: 'boolean', required: true }], [[]])).toEqual([0])
    expect(missingRequiredEmployeeAnswers([{ id: 'bool', label: '确认', type: 'boolean', required: true }], [['false']])).toEqual([])
  })

  it('数字题只接受严格十进制与有限数值，整数另外要求安全整数', () => {
    const numeric = [{ id: 'n', label: '数量', type: 'number' as const }]
    const integer = [{ id: 'n', label: '数量', type: 'integer' as const }]
    for (const value of ['12.5', '-12', '0', '-0.5']) expect(invalidEmployeeNumberAnswers(numeric, [[value]])).toEqual([])
    for (const value of [' 12 ', '0x1F', '1e3', '+12', '.5', '1.', 'Infinity', 'NaN', 'abc', ' ']) {
      expect(invalidEmployeeNumberAnswers(numeric, [[value]]), value).toEqual([0])
    }
    expect(invalidEmployeeNumberAnswers(numeric, [['12', '13']])).toEqual([0])
    expect(invalidEmployeeNumberAnswers(numeric, [[]])).toEqual([])
    expect(invalidEmployeeNumberAnswers(numeric, [['']])).toEqual([])
    expect(invalidEmployeeNumberAnswers(integer, [['12']])).toEqual([])
    for (const value of ['12.0', '1e3', '9007199254740992']) expect(invalidEmployeeNumberAnswers(integer, [[value]]), value).toEqual([0])
  })

  it('数值范围、字符长度、多选数量与非法选项在提交前给出具体错误', () => {
    const ranged: DigitalEmployeeAskQuestion[] = [{ id: 'n', label: '数量', type: 'integer', minimum: 1, maximum: 5 }]
    expect(employeeAskFieldErrors(ranged, [['0']])).toEqual({ 0: '答案不能小于 1' })
    expect(employeeAskFieldErrors(ranged, [['6']])).toEqual({ 0: '答案不能大于 5' })
    expect(employeeAskFieldErrors(ranged, [['1']])).toEqual({})

    const text: DigitalEmployeeAskQuestion[] = [{ id: 't', label: '说明', type: 'text', minLength: 2, maxLength: 4 }]
    expect(employeeAskFieldErrors(text, [[' 一 ']])).toEqual({ 0: '至少输入 2 个字符' })
    expect(employeeAskFieldErrors(text, [['五个字符呀']])).toEqual({ 0: '最多输入 4 个字符' })
    expect(employeeAskFieldErrors(text, [[' 两个 ']])).toEqual({})

    const multi: DigitalEmployeeAskQuestion[] = [{
      id: 'm', label: '范围', type: 'string', multiSelect: true, minItems: 2, maxItems: 2,
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }],
    }]
    expect(employeeAskFieldErrors(multi, [['a', 'a']])).toEqual({ 0: '请勿重复选择同一项' })
    expect(employeeAskFieldErrors(multi, [['other']])).toEqual({ 0: '请选择列表中的选项' })
    expect(employeeAskFieldErrors(multi, [['a']])).toEqual({ 0: '至少选择 2 项' })
    expect(employeeAskFieldErrors(multi, [['a', 'b', 'c']])).toEqual({ 0: '最多选择 2 项' })
    expect(employeeAskFieldErrors(multi, [['a', 'b']])).toEqual({})
  })

  it('可选空答案跳过其余约束，必答题仍必须回答，单值与布尔题不收多个答案', () => {
    const optional: DigitalEmployeeAskQuestion[] = [
      { id: 'n', label: '数量', type: 'integer', minimum: 1 },
      { id: 't', label: '说明', type: 'text', minLength: 2 },
      { id: 'm', label: '范围', type: 'string', multiSelect: true, minItems: 2, options: [{ value: 'a', label: 'A' }] },
      { id: 'b', label: '确认', type: 'boolean' },
    ]
    expect(employeeAskFieldErrors(optional, [[], [], [], []])).toEqual({})
    expect(employeeAskFieldErrors(optional, [[''], [' '], [], []])).toEqual({})
    expect(employeeAskFieldErrors(optional, [[' '], [], [], []])).toEqual({ 0: '请输入有效整数' })
    expect(employeeAskFieldErrors(optional.map(question => ({ ...question, required: true })), [[], [], [], []])).toEqual({
      0: '请回答这个问题', 1: '请回答这个问题', 2: '请回答这个问题', 3: '请回答这个问题',
    })
    expect(employeeAskFieldErrors([{ id: 'b', label: '确认', type: 'boolean' }], [['true', 'false']])).toEqual({ 0: '请选择是或否' })
    expect(employeeAskFieldErrors([{ id: 't', label: '说明' }], [['一', '二']])).toEqual({ 0: '请只提供一个答案' })
  })

  it('选项值不做空白修剪，填写要求覆盖整数、范围、长度与多选数量', () => {
    const options = [{ value: ' a ', label: 'A' }, { value: 'b', label: 'B' }]
    const question: DigitalEmployeeAskQuestion = {
      id: 'm', label: '范围', type: 'string', multiSelect: true, options, minItems: 1, maxItems: 2,
    }
    expect(employeeAskAnswers([question], [[' a ', 'b']])).toEqual([[' a ', 'b']])
    expect(employeeAskFieldErrors([question], [[' a ', 'b']])).toEqual({})
    expect(employeeAskRequirements({ id: 'n', label: '数量', type: 'integer', minimum: 1, maximum: 5 })).toEqual(['须为整数', '范围为 1 到 5'])
    expect(employeeAskRequirements({ id: 't', label: '说明', minLength: 2, maxLength: 4 })).toEqual(['至少 2 个字符', '最多 4 个字符'])
    expect(employeeAskRequirements(question)).toEqual(['至少选择 1 项', '最多选择 2 项'])
  })

  it('多选按 options 定义顺序输出，取消选择只移除目标值', () => {
    const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }]
    expect(toggleEmployeeOption(options, ['c'], 'a', true)).toEqual(['a', 'c'])
    expect(toggleEmployeeOption(options, ['a', 'c'], 'c', false)).toEqual(['a'])
    expect(toggleEmployeeOption(options, ['c'], 'b', true)).toEqual(['b', 'c'])
  })
})

describe('会话状态与时间', () => {
  it('只有运行中与等待回答开启轮询，状态文案与徽章语义一致', () => {
    expect(Object.keys(CONVERSATION_STATUS_LABELS)).toEqual(['idle', 'running', 'waiting_input', 'interrupted'])
    expect(isConversationActive('running')).toBe(true)
    expect(isConversationActive('waiting_input')).toBe(true)
    expect(isConversationActive('idle')).toBe(false)
    expect(isConversationActive('interrupted')).toBe(false)
    expect(conversationStatusVariant('running')).toBe('info-light')
    expect(conversationStatusVariant('waiting_input')).toBe('warning-light')
    expect(conversationStatusVariant('interrupted')).toBe('destructive-light')
    expect(conversationStatusVariant('idle')).toBe('outline')
  })

  it('秒级时间戳可显示，无效时间不抛异常', () => {
    expect(formatEmployeeTime(1_700_000_000)).toContain('2023')
    expect(formatEmployeeTime(0)).toBe('')
    expect(formatEmployeeTime(Number.NaN)).toBe('')
  })

  it('中断提示收录助手响应超时与提问等待超时的文案', () => {
    expect(EMPLOYEE_INTERRUPT_NOTICES).toContain('助手响应超时，本轮已结束，请重新发送消息')
    expect(EMPLOYEE_INTERRUPT_NOTICES).toContain('助手的提问等待回答已超时，本轮已结束，请重新发送消息')
  })
})

describe('问答记录', () => {
  it('回答文本：布尔显示是/否，多选用顿号连接，未填写与未记录分别说明', () => {
    const ask = { id: 'a', questions: [{ id: 'q1', label: '加急', type: 'boolean' as const }, { id: 'q2', label: '标签', type: 'text' as const }, { id: 'q3', label: '备注', type: 'text' as const }, { id: 'q4', label: '旧记录', type: 'text' as const }], answers: [['false'], ['bug', 'question'], [], ['留痕']] }
    expect(employeeAnswerText(ask, 0)).toBe('否')
    expect(employeeAnswerText(ask, 1)).toBe('bug、question')
    expect(employeeAnswerText(ask, 2)).toBe('未填写')
    expect(employeeAnswerText({ ...ask, answers: [['true']] }, 3)).toBe('（未记录）')
  })

  it('选择题回答显示选项文字：多选用顿号连接，选项已不存在时保留原值', () => {
    const ask = {
      id: 'a',
      questions: [
        { id: 'q1', label: '颜色', type: 'string' as const, options: [{ value: 'red', label: '红色' }, { value: 'blue', label: '蓝色' }] },
        { id: 'q2', label: '问题标签', type: 'string' as const, multiSelect: true, options: [{ value: 'bug', label: '缺陷' }, { value: 'question', label: '疑问' }] },
        { id: 'q3', label: '加急', type: 'boolean' as const },
        { id: 'q4', label: '备注', type: 'text' as const },
      ],
      answers: [['blue'], ['bug', 'question'], ['true'], ['原文 保留']],
    }
    expect(employeeAnswerText(ask, 0)).toBe('蓝色')
    expect(employeeAnswerText(ask, 1)).toBe('缺陷、疑问')
    expect(employeeAnswerText(ask, 2)).toBe('是')
    expect(employeeAnswerText(ask, 3)).toBe('原文 保留')
    const stale = { ...ask, answers: [['green'], ['bug', 'legacy'], ['false'], ['原值']] }
    expect(employeeAnswerText(stale, 0)).toBe('green')
    expect(employeeAnswerText(stale, 1)).toBe('缺陷、legacy')
    expect(employeeAnswerText(stale, 2)).toBe('否')
  })

  it('按提问 ID 合并并按时间排序，重复的已回答事件不会产生两条记录', () => {
    const first = { id: 'a', createdAt: 1, questions: [] }
    const second = { id: 'b', createdAt: 2, questions: [] }
    const history = upsertEmployeeAsk(upsertEmployeeAsk([], second), first)
    expect(history.map(ask => ask.id)).toEqual(['a', 'b'])
    expect(upsertEmployeeAsk(history, { ...first, status: 'answered', answers: [] })).toEqual([{ ...first, status: 'answered', answers: [] }, second])
  })
})

describe('追问表单的标题与自定义回答', () => {
  it('标题是占位符时用说明代替，正常标题保持不变', () => {
    expect(employeeQuestionLabel({ id: 'field', label: 'field', description: '请选择颜色？', type: 'string', options: [{ value: 'red', label: '红' }] })).toBe('请选择颜色？')
    expect(employeeQuestionLabel({ id: 'q1', label: '材料面向谁', type: 'text' })).toBe('材料面向谁')
    expect(employeeQuestionLabel({ id: 'q2', label: '', type: 'text' })).toBe('问题')
  })

  it('识别紧跟选择题的自定义回答输入框：按名称或按说明，两者都找不到时不算', () => {
    const questions: DigitalEmployeeAskQuestion[] = [
      { id: 'q_0', label: '请选择颜色', type: 'string', options: [{ value: 'red', label: '红' }, { value: 'blue', label: '蓝' }] },
      { id: 'q_0_other', label: '↳ or type a custom value (overrides the selection)', type: 'string' },
      { id: 'question_1', label: '请选择尺寸', type: 'string', options: [{ value: 's', label: '小' }, { value: 'l', label: '大' }] },
      { id: 'x', label: 'Other', description: 'Type a custom answer.', type: 'string' },
      { id: 'note', label: '备注', type: 'text' },
      { id: 'count', label: '数量', type: 'integer' },
    ]
    expect(questions.map((_, index) => employeeCompanionOf(questions, index))).toEqual([null, 0, null, 2, null, null])
  })
})
