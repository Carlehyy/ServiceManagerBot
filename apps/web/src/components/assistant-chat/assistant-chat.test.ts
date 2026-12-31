import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup as render } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AssistantComposer } from './AssistantComposer'
import { AssistantTurn, AssistantTool, RunningTurn } from './AssistantTurn'
import { AssistantNavigation } from './AssistantNavigation'
import { AssistantWelcome } from './AssistantWelcome'
import { statuses, type Call } from '../plugin-call'

const noop = () => {}
const done = async () => {}
const call: Call = {
  id: 'call', installation: 'example', version: '1', tool: '登记', source: 'assistant', effect: 'write',
  status: 'pending', time: 1, ms: 55, fields: ['标题'], room: 'room', requestId: 'turn',
}
const message = { role: 'assistant' as const, text: '核对列表', requestId: 'turn' }
function turn(props: Partial<ComponentProps<typeof AssistantTurn>>) {
  return render(createElement(AssistantTurn, {
    message, room: 'room', username: 'preview', full: false, last: true, archived: false,
    busy: false, readOnly: false, privateChat: false, pending: false, expired: false,
    decide: done, submit: done, resume: noop, artifacts: [], show: noop, showImage: noop,
    navigate: noop, brief: noop, ...props,
  }))
}
function composer(props: Partial<ComponentProps<typeof AssistantComposer>>) {
  return render(createElement(AssistantComposer, {
    input: { current: null }, full: false, busy: false, running: false, readOnly: false,
    model: 'demo', name: '', draft: '保留草稿', edit: noop, send: noop, stop: noop, file: '',
    toggleFiles: noop, removeFile: noop, computer: noop, plugins: [{ id: 'p', name: '查询插件' }],
    plugin: '', selectPlugin: noop, removeFollow: noop, context: null, ...props,
  }))
}
const button = (html: string, label: string) =>
  html.match(/<button\b[^>]*>/g)?.find(tag => tag.includes('aria-label="' + label + '"'))

describe('超级助理消息与操作', () => {
  it('私聊核对保留原始排版和标记，只提供本次发送或取消', () => {
    const html = turn({ message: { ...message, text: '**原文**\n<a>内容</a>' }, privateChat: true, pending: true })
    expect(html).toContain('**原文**\n&lt;a&gt;内容&lt;/a&gt;')
    expect(html).toContain('确认发送')
    expect(html).toContain('取消发送')
    expect(html).not.toMatch(/<strong|确认执行|始终允许|Always allow/i)
    expect(turn({ message: { role: 'user', text: '**原文**\n<b>内容</b>' } })).toContain('**原文**\n&lt;b&gt;内容&lt;/b&gt;')
  })

  it('个人目录核对原文，功能关闭时旧计划只能取消', () => {
    const proposal = {
      message: { ...message, text: '移入回收站\n**工单**.csv', folderSteps: ['核对路径', '核对版本'] },
      folderPreview: true, pending: true,
    }
    const html = turn({ ...proposal, folders: { preview: noop, locate: noop } })
    expect(html).toContain('移入回收站\n**工单**.csv')
    expect(html).toContain('执行过程 · 2 步')
    expect(html).toContain('确认执行')
    expect(turn(proposal)).toContain('取消变更')
    expect(turn(proposal)).not.toContain('确认执行')
  })

  it('选择个人目录时关闭电脑与插件入口，可单独移除范围', () => {
    const html = composer({ folder: true, file: '个人目录 / 工单', draft: '核对@' })
    expect(html).toContain('移除范围 个人目录 / 工单')
    expect(html).not.toMatch(/指定插件|选择插件/)
    expect(button(html, '我的电脑')).toContain('disabled=')
  })

  it('待确认变更仅允许单次决定，失效后只能取消，历史回复不重复显示确认', () => {
    const html = turn({ pending: true })
    expect(html).toContain('确认执行')
    expect(html).toContain('取消变更')
    expect(html).not.toMatch(/始终允许|Always allow|确认发送/i)
    const readOnly = turn({ pending: true, readOnly: true })
    expect(readOnly).toContain('临时只读已开启')
    expect(readOnly).toContain('取消变更')
    expect(readOnly).not.toContain('确认执行')
    const chat = turn({ pending: true, readOnly: true, privateChat: true })
    expect(chat).toContain('取消发送')
    expect(chat).not.toContain('确认发送')
    const busy = turn({ pending: true, busy: true })
    expect(busy.match(/<button[^>]* disabled=""/g)).toHaveLength(2)
    const expired = turn({ pending: true, expired: true })
    expect(expired).toContain('确认已失效')
    expect(expired).toContain('取消变更')
    expect(expired).not.toContain('确认执行')
    expect(turn({ last: false, archived: true })).not.toContain('确认执行')
  })

  it('仅展示当前会话中来自当前请求的插件记录', () => {
    const html = turn({ calls: [call, { ...call, room: 'other', tool: '其他会话' }, { ...call, requestId: 'old', tool: '其他轮次' }] })
    expect(html).toContain('登记')
    expect(html).toContain('有效至')
    expect(html).not.toMatch(/其他会话|其他轮次/)
  })

  it.each(Object.keys(statuses) as Call['status'][])('保留插件状态 %s 的含义', status => {
    const html = render(createElement(AssistantTool, { row: { ...call, status, code: 'TEST_DETAIL' }, detail: true }))
    expect(html).toContain(statuses[status])
    if (status !== 'ok') expect(html).not.toContain('已完成')
    if (status === 'failed') {
      expect(html).toContain('TEST_DETAIL')
      expect(html).toContain('标题')
    }
  })

  it('只有可见的引用才提供来源入口，默认收起', () => {
    expect(turn({})).not.toContain('个来源')
    const html = turn({ message: { ...message, references: { rows: [], brief: { day: '2026-12-31', period: 'morning', count: 5 } } } })
    expect(html).toContain('1 个来源')
    expect(html).toContain('aria-expanded="false"')
  })

  it('运行记录只属于当前请求，未知工具名不进入页面', () => {
    const status = { username: 'preview', assistantName: '助理', activity: null, run: { id: 'a', state: 'running' as const } }
    const active = (id: string) => render(createElement(RunningTurn, { text: '', status: {
      ...status, trace: { id, calls: ['list_projects'], active: 'unverified_name' },
    } }))
    expect(active('a')).toContain('查询项目')
    expect(active('a')).not.toContain('unverified_name')
    expect(active('b')).not.toContain('查询项目')
    expect(turn({message:{...message, calls:['deliver_file']}})).toContain('展开执行过程')
  })

  it('等待、切换模型和共享委派均展示对应的运行信息', () => {
    const status = { username: 'preview', assistantName: '助理', activity: null }
    expect(render(createElement(RunningTurn, { text: '问题', status: { ...status, run: { id: 'r', state: 'queued' } } }))).toContain('正在排队')
    expect(render(createElement(RunningTurn, { text: '', status: { ...status, fallbackLabel: '备用模型' } }))).toContain('已切换至 备用模型')
    const html = render(createElement(RunningTurn, { text: '', status: { ...status, executor: { name: '同事', shared: true } } }))
    expect(html).toContain('同事 正在执行')
    expect(html).toContain('共享')
  })
})

describe('超级助理输入与工作区', () => {
  it('运行中隐藏原文，禁止再次提交，仍然允许停止', () => {
    const html = composer({ busy: true, running: true })
    expect(html).not.toContain('保留草稿')
    expect(html).toMatch(/<textarea[^>]*readOnly/i)
    expect(button(html, '停止')).toBeDefined()
    expect(button(html, '停止')).not.toContain('disabled=')
    expect(button(html, '发送')).toBeUndefined()
    expect(button(html, '工作文件')).not.toContain('disabled=')
  })

  it('无模型或空白内容无法提交，临时只读仍能发问', () => {
    expect(button(composer({ model: '' }), '发送')).toContain('disabled=')
    expect(button(composer({ draft: '  ' }), '发送')).toContain('disabled=')
    const html = composer({ readOnly: true })
    expect(html).toContain('临时只读')
    expect(html).toContain('保留草稿')
    expect(button(html, '发送')).not.toContain('disabled=')
  })

  it('本轮附件、指定插件和跟进按发送优先级显示，@ 仅在可选时提示插件', () => {
    const context = { follow: '回访', draft: '查找@' }
    const file = composer({ ...context, file: '样本.csv', plugin: 'p' })
    expect(file).toContain('移除附件样本.csv')
    expect(file).not.toMatch(/查询插件|选择插件|跟进 ·/)
    const plugin = composer({ ...context, plugin: 'p' })
    expect(plugin).toContain('查询插件')
    expect(plugin).not.toMatch(/选择插件|跟进 ·/)
    expect(composer(context)).toContain('跟进 · 回访')
    expect(composer(context)).toContain('选择插件')
    expect(composer({ ...context, plugins: [] })).not.toContain('选择插件')
  })

  it('没有工作事项入口权限时不显示工作导航，零条事项仍提供入口', () => {
    const props = { busy: false, canCreate: true, settings: noop, events: noop, work: noop, briefs: noop, create: noop }
    expect(render(createElement(AssistantNavigation, props))).not.toMatch(/工作事项|工作简报|管理事件/)
    const html = render(createElement(AssistantNavigation, { ...props, count: 0 }))
    for (const label of ['工作事项', '工作简报', '管理事件']) expect(html).toContain(label)
  })

  it('携带附件时用文件示例替换委派和逾期任务建议', () => {
    const props = { full: false, delegate: true, busy: false, choose: noop }
    expect(render(createElement(AssistantWelcome, { ...props, file: false }))).toContain('委派合适的助手')
    const html = render(createElement(AssistantWelcome, { ...props, file: true }))
    expect(html).toContain('写一份周报')
    expect(html).not.toMatch(/委派|逾期任务/)
  })
})
