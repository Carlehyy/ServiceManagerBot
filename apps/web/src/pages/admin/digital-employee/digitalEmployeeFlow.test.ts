import { describe, expect, it } from 'vitest'
import type { DigitalEmployeeAsk, DigitalEmployeeAskQuestion, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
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
  buildConversationTranscript, transcriptEntries,
  employeeAnsweredEntries,
  retryablePrompt,
  employeeConversationNotices,
  employeeNoticeText,
  hasOtherActiveEmployeeConversation,
} from './digitalEmployeeFlow'

const message = (overrides: Partial<DigitalEmployeeMessage> = {}): DigitalEmployeeMessage => ({
  id: 'm1', conversationId: 'c1', role: 'user', text: '原文', status: 'complete', createdAt: 100, ...overrides,
})

const conversation = (overrides: Partial<DigitalEmployeeConversation> = {}): DigitalEmployeeConversation => ({
  id: 'c1', agentId: 'writer', title: '会话一', status: 'idle', createdAt: 100, updatedAt: 100, ...overrides,
})

describe('数字员工会话归并', () => {
  it('晚到的同轮补充按原生顺序放在网页答复前', () => {
    const reply = message({ id: 'assistant', role: 'assistant' })
    const inserted = ['one','two'].map(id => message({ id, desktop:true }))
    expect(mergeEmployeeMessages([message(),reply], inserted).map(m => m.id)).toEqual(['m1','one','two','assistant'])
  })

  it('同一消息 ID 的流式事件更新原文，不追加重复项', () => {
    const running = message({ id: 'a1', role: 'assistant', text: '正在', status: 'running' })
    const next = mergeEmployeeMessage([message(), running], { ...running, text: '完整回答', status: 'complete' })
    expect(next).toHaveLength(2)
    expect(next[1]).toMatchObject({ id: 'a1', text: '完整回答', status: 'complete' })
  })

  it('本地发送先到，旧事件补齐原顺序，迟到的流式消息不能覆盖终态', () => {
    const later = message({ id: 'next', createdAt: 101 })
    const done = message({ role: 'assistant', text: '完成' })
    expect(mergeEmployeeMessages([later], [done, { ...done, text: '完', status: 'running' }])).toEqual([done, later])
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
    const restored = upsertEmployeeConversation([{ ...existing, archived: true, model: 'demo' }], existing)[0]
    expect(restored.archived).toBeUndefined()
    expect(restored.model).toBeUndefined()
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

describe('复制整段对话', () => {
  const agent = { name: '值班助手' }
  const at = (minute: number) => Date.UTC(2026, 11, 20, 1, minute) / 1000
  const reply = (overrides: Partial<DigitalEmployeeMessage> = {}) => message({ id: 'a1', role: 'assistant', text: '回复', status: 'complete', createdAt: at(2), ...overrides })

  it('会话 PDF 只让相邻的原提问参与图表来源核对', () => {
    const entries = transcriptEntries(conversation(), agent, [
      message({ text: '甲 20，乙 30' }), reply(), message({ text: '下一轮' }),
      reply({ status: 'failed' }), reply({ id: 'a3' }),
    ])
    expect(entries.map(e => e.question)).toEqual([undefined, undefined, '甲 20，乙 30', undefined, undefined])
  })

  it('标题行之后按时间列出我说的话与助手的回复，多行正文原样保留', () => {
    const text = buildConversationTranscript(conversation({ title: '值班交接流程' }), agent, [
      message({ id: 'u1', text: '介绍一下\n交接流程', createdAt: at(1) }),
      message({ id: 'a1', role: 'assistant', text: '第一行\n第二行', createdAt: at(2) }),
    ])
    const lines = text.split('\n')
    expect(lines[0]).toBe('# 值班助手 · 值班交接流程')
    expect(lines.some(line => /^\[\d{2}-\d{2} \d{2}:\d{2}\] 我：$/.test(line))).toBe(true)
    expect(lines.some(line => /^\[\d{2}-\d{2} \d{2}:\d{2}\] 值班助手：$/.test(line))).toBe(true)
    expect(lines).toContain('介绍一下')
    expect(lines).toContain('交接流程')
    expect(lines).toContain('第一行')
    expect(lines).toContain('第二行')
    // 先问后答的次序不乱：我的那一条排在助手回复之前。
    expect(text.indexOf('介绍一下')).toBeLessThan(text.indexOf('第一行'))
    // 每条消息带本地时间，格式为 月-日 时:分。
    expect(text).toMatch(/\[\d{2}-\d{2} \d{2}:\d{2}\] 我：/)
  })

  it('运行中、失败的回复和中断占位文案不带；停止前已生成的正文带上并注明', () => {
    const text = buildConversationTranscript(conversation(), agent, [
      message({ id: 'u1', text: '问题', createdAt: at(1) }),
      reply({ id: 'a-failed', text: '助手未返回完整回复，请重新发送消息', status: 'failed', createdAt: at(2) }),
      reply({ id: 'a-running', text: '正在生成', status: 'running', createdAt: at(3) }),
      reply({ id: 'a-stopped', text: '本轮已停止', status: 'interrupted', createdAt: at(4) }),
      reply({ id: 'a-idle', text: '助手已连续 1 小时无进展，本轮已停止。请先核对已完成的操作。', status: 'interrupted', createdAt: at(4) }),
      reply({ id: 'a-partial', text: '写了一半的内容', status: 'interrupted', createdAt: at(5) }),
      message({ id: 'sys', role: 'system', text: '系统消息', createdAt: at(6) }),
    ])
    expect(text).toContain('问题')
    expect(text).toContain('写了一半的内容')
    expect(text).toContain('（以上为停止前已生成的内容）')
    for (const dropped of ['助手未返回完整回复', '正在生成', '本轮已停止', '系统消息', '无进展']) expect(text).not.toContain(dropped)
  })

  it('助手回答前被问过的问题连答案一起带上，自定义回答并入所属的选择题', () => {
    const asked: DigitalEmployeeAsk = {
      id: 'ask-1', messageId: 'a1', status: 'answered', createdAt: at(2),
      questions: [
        { id: 'kind', label: '类型', type: 'string', options: [{ value: 'print', label: '打印机' }] },
        { id: 'kind_other', label: '其他', type: 'text' },
        { id: 'urgent', label: '是否加急', type: 'boolean' },
      ],
      answers: [['print'], ['口令是 42'], ['true']],
    }
    const text = buildConversationTranscript(conversation(), agent, [message({ id: 'u1', text: '问题', createdAt: at(1) }), reply()], [asked])
    expect(text).toContain('回答助手的提问')
    expect(text).toContain('类型：口令是 42')
    expect(text).toContain('是否加急：是')
    // 提问排在它所属的那条回复之前。
    expect(text.indexOf('类型：口令是 42')).toBeLessThan(text.indexOf('回复\n') >= 0 ? text.indexOf('回复\n') : text.lastIndexOf('回复'))
    expect(text).not.toContain('其他：')
  })

  it('没有可带的正文时返回空串，调用方据此不写剪贴板', () => {
    expect(buildConversationTranscript(conversation(), agent, [])).toBe('')
    expect(buildConversationTranscript(conversation(), agent, [reply({ status: 'failed', text: '失败' })])).toBe('')
  })

  it('已回答的提问整理成一题一行，供页面与复制共用同一份口径', () => {
    const asked: DigitalEmployeeAsk = {
      id: 'ask-1', messageId: 'a1', status: 'answered', createdAt: 1,
      questions: [
        { id: 'q1', label: '优先级', type: 'string', options: [{ value: 'high', label: '高' }, { value: 'low', label: '低' }] },
        { id: 'q1_other', label: '自定义', type: 'text' },
        { id: 'q2', label: '备注', type: 'text' },
      ],
      answers: [['low'], [''], []],
    }
    expect(employeeAnsweredEntries([asked])).toEqual([
      { askId: 'ask-1', index: 0, label: '优先级', answer: '低' },
      { askId: 'ask-1', index: 2, label: '备注', answer: '未填写' },
    ])
  })
})

describe('失败后一键重试', () => {
  const ask = (text: string, index: number) => message({ id: `u${index}`, text, createdAt: index })
  const answer = (overrides: Partial<DigitalEmployeeMessage> = {}) => message({ id: 'a-last', role: 'assistant', text: '', status: 'failed', createdAt: 99, ...overrides })

  it('最后一条助手回复失败或被停止时，返回这一轮的用户原文', () => {
    expect(retryablePrompt([ask('帮我整理本周进展', 1), answer({ text: '助手未返回完整回复，请重新发送消息' })])).toBe('帮我整理本周进展')
    expect(retryablePrompt([ask('写一段说明', 1), answer({ status: 'interrupted', text: '本轮已停止' })])).toBe('写一段说明')
  })

  it('只认会话末尾的那一轮：最后一条回复正常或还在生成时没有重试，更早的失败也不再提供', () => {
    expect(retryablePrompt([ask('问题', 1), answer({ status: 'complete', text: '回答' })])).toBe('')
    expect(retryablePrompt([ask('问题', 1), answer({ status: 'running' })])).toBe('')
    expect(retryablePrompt([
      ask('第一个问题', 1),
      answer({ id: 'a1', text: '失败' }),
      ask('第二个问题', 3),
      message({ id: 'a2', role: 'assistant', text: '第二个回答', status: 'complete', createdAt: 4 }),
    ])).toBe('')
    expect(retryablePrompt([])).toBe('')
  })

  it('找不到对应的用户消息时不提供重试，不把别的轮次当成这一轮的问题', () => {
    expect(retryablePrompt([answer()])).toBe('')
    expect(retryablePrompt([ask('  ', 1), answer()])).toBe('')
  })
})

describe('其它会话的进展提醒', () => {
  it('只有其它会话运行或等待用户回答时才缩短列表刷新间隔', () => {
    expect(hasOtherActiveEmployeeConversation([], null)).toBe(false)
    expect(hasOtherActiveEmployeeConversation([conversation({ id: 'c1', status: 'running' })], 'c1')).toBe(false)
    expect(hasOtherActiveEmployeeConversation([conversation({ id: 'c2', status: 'running' })], 'c1')).toBe(true)
    expect(hasOtherActiveEmployeeConversation([conversation({ id: 'c2', status: 'waiting_input' })], 'c1')).toBe(true)
    expect(hasOtherActiveEmployeeConversation([conversation({ id: 'c2', status: 'idle' })], 'c1')).toBe(false)
  })

  const before = [
    conversation({ id: 'c1', agentId: 'writer', title: '写周报', status: 'running' }),
    conversation({ id: 'c2', agentId: 'writer', title: '改文案', status: 'running', updatedAt: 300 }),
    conversation({ id: 'c3', agentId: 'reviewer', title: '闲着的', status: 'idle' }),
  ]
  const after = [
    conversation({ id: 'c1', agentId: 'writer', title: '写周报', status: 'idle', lastReplyId: 'a9', updatedAt: 400 }),
    conversation({ id: 'c2', agentId: 'writer', title: '改文案', status: 'waiting_input', updatedAt: 300 }),
    conversation({ id: 'c3', agentId: 'reviewer', title: '闲着的', status: 'idle', lastReplyId: 'a3', updatedAt: 350 }),
    conversation({ id: 'c4', agentId: 'reviewer', title: '别处新建的', status: 'idle' }),
  ]

  it('别的会话从运行中变为已回复、等待回答或中断时各提醒一次；当前会话与新出现的会话不提醒', () => {
    const outcome = employeeConversationNotices(before, after, 'c1', new Set())
    expect(outcome.notices).toEqual([
      { key: 'c2:waiting_input:', id: 'c2', agentId: 'writer', title: '改文案', kind: 'waiting' },
    ])
    const all = employeeConversationNotices(before, after, 'c9', new Set())
    expect(all.notices.map(notice => [notice.id, notice.kind])).toEqual([['c1', 'replied'], ['c2', 'waiting']])
    // 每个提醒的键由会话、新状态与最后一条回复组成，交给调用方去重。
    expect(all.keys).toEqual(['c1:idle:a9', 'c2:waiting_input:'])
  })

  it('已经提醒过的同一状态不再提醒；同一会话之后再变化仍会提醒', () => {
    const first = employeeConversationNotices(before, after, 'c1', new Set())
    expect(first.notices.map(notice => [notice.id, notice.kind])).toEqual([['c2', 'waiting']])
    // 同一份列表再刷新一次：没有新的变化，不重复提醒。
    expect(employeeConversationNotices(after, after, 'c1', new Set(first.keys)).notices).toEqual([])
    // 等待回答的会话超时结束，记为没有完成。
    const timeout = employeeConversationNotices(after, [{ ...after[1]!, status: 'interrupted' as const }], 'c1', new Set(first.keys))
    expect(timeout.notices.map(notice => [notice.id, notice.kind])).toEqual([['c2', 'stopped']])
    // 之后这段会话又完整回复了一次：再提醒一次，键跟着最后一条回复变。
    const rerun = employeeConversationNotices([{ ...after[1]!, status: 'running' as const }], [{ ...after[1]!, status: 'idle' as const, lastReplyId: 'a7' }], 'c1', new Set([...first.keys, ...timeout.keys]))
    expect(rerun.notices.map(notice => [notice.id, notice.kind, notice.key])).toEqual([['c2', 'replied', 'c2:idle:a7']])
  })

  it('没有从运行中出发的变化不提醒：空闲的会话有了新回复、仍在运行、被停用前后状态相同都不算', () => {
    expect(employeeConversationNotices(before, after, 'c1', new Set()).notices.some(notice => notice.id === 'c3')).toBe(false)
    expect(employeeConversationNotices(before, [conversation({ id: 'c1', status: 'running', lastReplyId: 'a2' })], 'c9', new Set()).notices).toEqual([])
    expect(employeeConversationNotices([], after, 'c9', new Set()).notices).toEqual([])
  })

  it('提醒文案说清是哪一段会话、发生了什么', () => {
    const item = { key: 'k', id: 'c1', agentId: 'writer', title: '写周报', kind: 'replied' as const }
    expect(employeeNoticeText({ ...item, kind: 'replied' })).toBe('「写周报」已回复')
    expect(employeeNoticeText({ ...item, kind: 'waiting' })).toBe('「写周报」在等你补充信息')
    expect(employeeNoticeText({ ...item, kind: 'stopped' })).toBe('「写周报」这一轮没有完成')
    expect(employeeNoticeText({ ...item, title: '', kind: 'replied' })).toBe('「新会话」已回复')
  })
})

it('Codex 可选题至少提供一项有效回答，保留其他助手的空表语义', () => {
  const questions = [{ id: 'question_0', label: '日期' }, { id: 'question_1', label: '地点' }]
  expect(employeeAskFieldErrors(questions, [[], []])).toEqual({})
  expect(employeeAskFieldErrors(questions, [[], []], true)[0]).toBeTruthy()
  expect(employeeAskFieldErrors(questions, [['None of the above'], []], true)[0]).toBeTruthy()
  expect(employeeAskFieldErrors(questions, [[], ['杭州']], true)).toEqual({})
})
