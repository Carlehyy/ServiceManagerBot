import { createElement, type ReactElement } from 'react'
import { renderToReadableStream, renderToStaticMarkup as render } from 'react-dom/server'
import { TooltipProvider } from '@/components/ui/tooltip'
import { expect, it } from 'vitest'
import { parseHashTab } from '@/hooks/use-hash-tabs'
import { directoryGroups, lastSelection, taskTree } from './taskWorkspace'
import { readView } from './TaskView'
import { conversationDrafts } from '@/lib/team-chat-drafts'
import ProjectsPage from './ProjectsPage'
import { TaskDates } from './TaskDates'
import { detailTask, dateKey, performance, projectDay, schedule, scheduleChange, tabs, taskRows, type Project } from './model'

const renderToStaticMarkup = (element: ReactElement) => render(createElement(TooltipProvider, null, element))

const day = new Date('2028-02-29T23:59:00+08:00')
const member = { name: '成员', username: 'user1' }
const task = {
  id: 'a',
  title: '确认',
  description: '',
  priority: 'normal' as const,
  revision: 1,
  start: '2028-02-28',
  due: '2028-02-29',
  completedAt: +day,
  createdAt: +day,
  mine: true,
  progress: 100,
  assignee: member,
}
const project: Project = {
  id: '1',
  revision: 1,
  owned: true,
  owner: member,
  name: '交接',
  tasks: [task, { ...task, id: 'b', mine: false, progress: 12, completedAt: null, due: '2028-02-28' }],
}

it('项目默认总览，团队沟通在项目日历后，原项目和日历书签仍可用', () => {
  const html = renderToStaticMarkup(createElement(ProjectsPage, { drafts: conversationDrafts('user1'), username: 'user1', unread: 127, onUnread: () => {} }))
  expect(html.match(/项目总览|项目任务|项目日历|团队沟通/g)).toEqual(['项目总览', '项目任务', '项目日历', '团队沟通'])
  expect(html.match(/role="tab"/g)).toHaveLength(4)
  expect(html).not.toContain('刷新项目')
  expect(html).toContain('新建项目')
  expect(html).toContain('未读消息 127 条')
  expect(html).toContain('99+')
  for (const id of ['calendar', 'projects', 'mine', 'members']) expect(parseHashTab('#' + id, tabs, 'overview')).toBe(id)
  expect(parseHashTab('', tabs, 'overview')).toBe('overview')
})

it('个人任务只含本人，甘特图和日历都包含截止当天，跨月不漂移', () => {
  const rows = taskRows([project], true)
  expect(rows.map((t) => t.id)).toEqual(['a'])
  const event = schedule(rows[0], 'var(--primary)')
  expect(dateKey(event.start)).toBe('2028-02-28')
  expect(dateKey(event.end)).toBe('2028-03-01')
})

it('按团队日期计算按期完成、未完成逾期和跨周期新增，空周期无虚构数字', () => {
  const rows = taskRows([project])
  const week = performance(rows, 'week', day)
  expect(week).toMatchObject({ active: 1, late: 1, done: 1, onTime: 1, added: 2 })
  expect(week.points.at(-1)).toMatchObject({ done: 1, work: [2, 0, 0], rate: 100 })
  expect(week.points.at(-1)?.byProject.get(project.id)).toBe(2)
  expect(performance(rows, 'week', new Date(2028, 2, 8))).toMatchObject({ done: 0, added: 0, late: 1 })
  expect(performance(rows, 'year', new Date(2028, 2, 8)).done).toBe(1)
})

it('拖动按整天保存，包含跨月截止日，不能跨任务行或越权调整日期', () => {
  const [row] = taskRows([project])
  const drop = { start: new Date(2028, 1, 29), end: new Date(2028, 2, 2), allDay: true, resourceId: row.id }
  expect(scheduleChange(row, drop)).toEqual({
    title: row.title,
    description: '',
    priority: 'normal',
    assignee: 'user1',
    start: '2028-02-29',
    due: '2028-03-01',
    revision: row.revision,
  })
  expect(scheduleChange(row, { ...drop, resourceId: 'b' })).toBeNull()
  expect(scheduleChange(row, { ...drop, end: drop.start })).toBeNull()
  expect(scheduleChange(row, { ...drop, allDay: false })).toBeNull()
  expect(scheduleChange({ ...row, project: { ...project, owned: false } }, drop)).toBeNull()
  expect(scheduleChange(row, schedule(row, 'var(--primary)'))).toBeNull()
  const dueOnly = { ...row, start: '' }
  expect(scheduleChange(dueOnly, schedule(dueOnly, 'var(--primary)'))).toBeNull()
  expect(scheduleChange({ ...row, project: { ...project, phase: 'paused' } }, drop)).toBeNull()
})

it('视图按账号恢复，损坏、未知字段或存储不可用时使用默认值', () => {
  const defaults = readView(null)
  const custom = { ...defaults, filter: '已逾期', dense: false, sorting: [{ id: 'due', desc: false }] }
  const storage = { getItem: (key: string) => (key === 'a' ? JSON.stringify(custom) : null) }
  expect(readView('a', storage)).toEqual(custom)
  expect(readView('b', storage)).toEqual(defaults)
  for (const value of ['{', JSON.stringify({ ...custom, hidden: ['title'] }), JSON.stringify({ ...custom, sorting: [null] })]) {
    expect(readView('a', { getItem: () => value })).toEqual(defaults)
  }
  expect(
    readView('a', {
      getItem: () => {
        throw Error()
      },
    }),
  ).toEqual(defaults)
})

it('父项、取消项不重复计数，未排期不产生逾期或拉低已交付按期占比', () => {
  const rows = taskRows([
    {
      ...project,
      tasks: [
        { ...task, group: true },
        { ...task, id: 'b', cancelled: true },
        { ...task, id: 'c', parent: 'a', start: '', due: '' },
        { ...task, id: 'd', progress: 0, ongoing: true, completedAt: null, start: '', due: '' },
      ],
    },
  ])
  expect(rows.map((r) => r.id)).toEqual(['c', 'd'])
  expect(performance(rows, 'week', day)).toMatchObject({ active: 1, done: 1, late: 0, dated: 0 })
})

it('只剩已完成任务时显示真实数量和历史入口，不要求清除默认筛选', async () => {
  const { TaskGrid } = await import('./TaskGrid')
  const html = renderToStaticMarkup(
    createElement(TaskGrid, {
      go: () => {},
      username: 'user1',
      rows: taskRows([project], true),
      projects: [project],
      edit: () => {},
      refresh: async () => {},
      pending: false,
      complete: () => {},
    }),
  )
  expect(html).toContain('查看已完成')
  expect(html).toContain('已完成 1 项')
  expect(html).not.toContain('没有匹配的任务')
  expect(html).not.toContain('清除筛选')
})

it('无日期的已完成子项不会在项目中提示待排期', async () => {
  const { Projects } = await import('./Workspace')
  const p = {
    ...project,
    tasks: [
      { ...task, group: true },
      { ...task, id: 'c', parent: 'a', due: '', start: '' },
    ],
  }
  const html = renderToStaticMarkup(
    createElement(Projects, {
      data: { me: member, projects: [p] },
      selected: p.id,
      go: () => {},
      edit: () => {},
      refresh: async () => {},
      pending: false,
      complete: () => {},
    }),
  )
  expect(html).not.toContain('待排期')
  expect(html).toContain('已完成 1/1')
})

it('近期交付以团队今天为起点，按截止日下钻，里程碑只计一次，漏排与已逾期仍在行动清单', async () => {
  const { agenda } = await import('./agenda')
  const base = { ...task, completedAt: null, progress: 0 }
  const active = {
    ...project,
    tasks: [
      { ...base, id: 'late', due: '2028-02-28', mine: false, blockedAt: 1 },
      { ...base, id: 'unscheduled', due: '' },
      { ...base, id: 'today', milestone: true, mine: false, blockedAt: 2 },
      { ...base, id: 'mine', blockedAt: 3 },
      { ...base, id: 'end', due: '2028-03-06' },
      { ...base, id: 'later', due: '2028-03-07' },
      { ...base, id: 'group', group: true },
      { ...base, id: 'cancel', cancelled: true },
      task,
    ],
  }
  const { days, mine, issues, total, milestones } = agenda([active, { ...project, phase: 'paused' }], '2028-02-29')
  expect(days.map((d) => d.count)).toEqual([2, 0, 0, 0, 0, 0, 1])
  expect(days[0].rows.map((t) => t.id).sort()).toEqual(['mine', 'today'])
  expect(days[6].date).toBe('2028-03-06')
  expect(total).toBe(3)
  expect(milestones).toBe(1)
  expect(mine.map((t) => t.id)).toEqual(['mine', 'end', 'later', 'unscheduled'])
  expect(issues.map((t) => t.id)).toEqual(['late', 'today'])
})

it('协作者可以查看共同排期，别人的受阻任务不会指派给我，完成后不再占用当天', async () => {
  const { agenda } = await import('./agenda')
  const shared = { ...project, owned: false, tasks: [{ ...project.tasks[1], blockedAt: 1, milestone: true }] }
  const first = agenda([shared], '2028-02-28')
  expect(first.total).toBe(1)
  expect(first.issues).toEqual([])
  expect(first.mine).toEqual([])
  const done = agenda([{ ...shared, tasks: [{ ...shared.tasks[0], progress: 100 }] }], '2028-02-28')
  expect(done.total).toBe(0)
  expect(done.milestones).toBe(0)
})

it('总览精简后按筛选范围联动项目风险、交付和完成趋势，分页不截断统计', async () => {
  const { Home } = await import('./ProjectHome')
  const due = projectDay()
  const open = { ...task, start: due, due, completedAt: null, progress: 0 }
  const projects = [
    { ...project, tasks: [{ ...open, blockedAt: 1, milestone: true, title: '签字验收' }] },
    ...['二', '三', '四'].map((id) => ({
      ...project, id, name: '协作项目' + id, owned: false, tasks: [{ ...open, id }],
    })),
  ]
  const render = async (selected: string, visible: Project[] = projects) => {
    const stream = await renderToReadableStream(
      createElement(Home, {
        data: { me: member, projects: visible },
        selected,
        pending: false,
        go: () => {},
        edit: () => {},
        complete: () => {},
      }),
    )
    await stream.allReady
    const html = (await new Response(stream).text()).replaceAll('<!-- -->', '')
    return html
  }
  const all = await render('')
  expect(all).not.toContain('项目范围')
  expect(all).not.toContain('我创建的')
  expect(all).not.toContain('全部项目')
  expect(all).not.toMatch(/我的待办|今天截止 ·|已逾期 ·|待我跟进|新建项目/)
  const buttons = all.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []
  for (const [label, total] of [['项目总数', 4], ['进行中', 0], ['风险项目', 1], ['需我介入', 1]]) {
    const metric = buttons.find((html) => html.includes('aria-label="' + label + '，' + total + ' 个项目"'))
    expect(metric).toContain('>' + label + '<')
    expect(metric).toContain('>' + total + '<')
  }
  expect(all).toContain('近期交付')
  expect(all).toContain(due + ' 截止 4 项，含 1 个里程碑')
  expect(all).toContain('项目进展 · 4')
  // 翻页只限制预览，末页的完成项仍应出现在趋势里。
  const finished = { ...open, id: 'done', completedAt: +new Date(), progress: 100 }
  const more = Array.from({ length: 43 }, (_, i) => ({
    ...project, id: 'more' + i, name: '更多项目-' + (i + 1), owned: false, tasks: [],
  }))
  const withHistory = [...projects, ...more, { ...project, id: 'history', name: '往期项目', owned: false, phase: 'closed' as const, tasks: [finished] }]
  const history = await render('', withHistory)
  expect(history).toContain('项目进展 · 48')
  expect(history).toContain('下一页')
  expect(history).toContain('更多项目-4')
  expect(history).not.toContain('更多项目-5')
  expect(history).not.toContain('往期项目')
  expect(history).toContain('近 7 天完成 1 项')
  expect(history).not.toContain('执行概况')
  const legacy = await render('owned', withHistory)
  expect(legacy).toContain('近 7 天完成 1 项')
  expect(legacy).toContain('下一页')
  const quiet = await render('', [{ ...project, tasks: [] }])
  expect(quiet).toContain('暂无任务')
  expect(quiet).not.toContain('按截止日期查看任务')
  const risk = await render('owned-risk')
  expect(risk).toContain('风险项目 · 1')
  expect(risk).toContain('签字验收')
  expect(risk).toContain(due + ' 截止 1 项，含 1 个里程碑')
  expect(risk).toContain('查看全部风险')
  expect(risk).toContain('完成趋势')
  expect(risk).not.toContain('协作项目')
  const empty = await render('active')
  expect(empty).toContain('清除筛选')
  expect(empty).toContain('暂无符合筛选条件的项目')
  expect(empty).not.toContain('签字验收')
  expect(empty).toContain('近 7 天完成 0 项')
  expect(empty).not.toContain('按截止日期查看任务')
  const shared = await render('owned', projects.slice(1))
  expect(shared).toContain('协作项目二')
  expect(shared).toContain('项目进展 · 3')
  expect(shared).toContain(due + ' 截止 3 项')
})

it('仅一天有交付也保留七天图和可操作日期，无交付时收起图表', async () => {
  const { agenda } = await import('./agenda')
  const { AgendaPanel } = await import('./AgendaPanel')
  const render = async (today: string) => {
    const stream = await renderToReadableStream(createElement(AgendaPanel, {
      week: agenda([project], today), selection: '', pending: false,
      edit: () => {}, complete: () => {},
    }))
    await stream.allReady
    return new Response(stream).text()
  }
  const single = await render('2028-02-27')
  expect(single).toContain('按截止日期查看任务')
  expect(single).toContain('2028-02-28 截止 1 项，含 0 个里程碑')
  expect(single).toContain('3/4')
  expect(single).not.toContain('最集中')
  expect(await render('2028-02-29')).not.toContain('按截止日期查看任务')
})

it('单日、并列和没有排期时不提示最集中日期', async () => {
  const { agenda } = await import('./agenda')
  const today = '2028-02-28'
  expect(agenda([project], today).busiest).toBeUndefined()
  const tied = agenda([{ ...project, tasks: [project.tasks[1], { ...project.tasks[1], id: 'c', due: '2028-02-29' }] }], today)
  expect(tied.busiest).toBeUndefined()
  expect(agenda([], today)).toMatchObject({ total: 0, mine: [], issues: [], busiest: undefined })
})

it('项目进度按层级等权平均，筛选不改变项目或父任务进度', async () => {
  const { timelineData } = await import('./timeline')
  const p = {
    ...project,
    tasks: [
      { ...task, group: true },
      ...['b', 'c', 'd', 'e'].map((id) => ({ ...task, id, parent: id === 'b' ? 'a' : null })),
      { ...task, id: 'f', progress: 30, completedAt: null, parent: 'a', mine: false },
      { ...task, id: 'g', due: '', start: '', progress: 0, completedAt: null, mine: false },
      { ...task, id: 'h', cancelled: true },
    ],
  }
  const all = timelineData([p])
  expect(all.rates.get(p.id)).toBe(73)
  expect(all.rates.get('a')).toBe(65)
  expect(all.rows).toHaveLength(6)
  const visible = timelineData([p], new Set(['f']))
  expect(visible.rows.map((t) => t.id)).toEqual(['f'])
  expect(visible.rates.get(p.id)).toBe(73)
  expect(visible.rates.get('a')).toBe(65)
  expect(visible.resources[0].children).toMatchObject([{ id: 'a', children: [{ id: 'f' }] }])
  expect(visible.rows[0].project).toBe(p)
  expect(timelineData([p], new Set()).resources).toEqual([])
  expect(timelineData([{ ...p, tasks: [] }]).rates.get(p.id)).toBeNull()
  const almost = Array.from({ length: 1000 }, (_, i) => ({ ...task, id: String(i), progress: i ? 100 : 0 }))
  expect(timelineData([{ ...p, tasks: almost }]).rates.get(p.id)).toBe(99)
})

it('受阻任务不重复计为进行中，今天、里程碑和待排期只看未完成任务', async () => {
  const { taskMatches, status } = await import('./model')
  const row = { ...taskRows([project])[1], milestone: true, blockedAt: 1 }
  expect(status(row)).toBe('受阻')
  expect(taskMatches(row, '进行中', row.due)).toBe(false)
  expect(taskMatches(row, '今天截止', row.due)).toBe(true)
  expect(taskMatches({ ...row, due: '' }, '待排期', row.due)).toBe(true)
  expect(taskMatches(row, '里程碑', row.due)).toBe(true)
  for (const key of ['今天截止', '待排期', '里程碑']) expect(taskMatches({ ...row, progress: 100 }, key, row.due)).toBe(false)
  expect(performance([row], 'week', day).active).toBe(0)
})

it('结项后保留本期交付历史，暂停项目不进入当前工作量', () => {
  const rows = taskRows([
    { ...project, phase: 'closed', tasks: [task] },
    { ...project, phase: 'paused', tasks: [project.tasks[1]] },
  ])
  expect(performance(rows, 'week', day)).toMatchObject({ done: 1, onTime: 1, active: 0, late: 0 })
})

it('跨日排期只在截止日进入交付清单，和总览柱图一致', async () => {
  const { agenda, dueOn } = await import('./agenda')
  const projects = [{ ...project, tasks: [...project.tasks, { ...project.tasks[1], id: 'c', due: '2028-02-29' }] }]
  const week = agenda(projects, '2028-02-28')
  const rows = taskRows(projects)
  expect(dueOn(rows, '2028-02-28').map((r) => r.id)).toEqual(['b'])
  expect(dueOn(rows, '2028-02-29').map((r) => r.id)).toEqual(['c'])
  for (const day of week.days) expect(dueOn(rows, day.date)).toHaveLength(day.count)
})

it('项目颜色在色板容量内不重复，活动排序变化也不换色', async () => {
  const { colorSlots } = await import('./timeline')
  const ids = ['aa00-b', 'aa00-a', 'dd33', '0']
  const slots = colorSlots(ids, 4)
  expect(new Set(slots.values()).size).toBe(4)
  expect(colorSlots([...ids].reverse(), 4)).toEqual(slots)
  expect([...colorSlots(ids, 2).values()].sort()).toEqual([0, 0, 1, 1])
})

it('总览按项目去重，越过目标日、排期冲突和多重异常都能进入明细', async () => {
  const { portfolio } = await import('./portfolio')
  const open = { ...project.tasks[1], blockedAt: 1, milestone: true }
  const active: Project = { ...project, phase: 'active', tasks: [open, { ...open, id: 'repeat', group: true, milestone: false }] }
  const projects: Project[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ ...project, id: 'ready' + i, target: '2028-02-20', tasks: [task] })),
    { ...active, id: 'planned', target: '2028-02-29', tasks: [{ ...open, blockedAt: null, due: '2028-03-01' }] },
    { ...active, id: 'past', target: '2028-02-27', tasks: [] },
    active,
  ]
  const result = portfolio(projects, 'all', '2028-02-29')
  expect(result.groups.all).toHaveLength(9)
  expect(result.groups.active).toHaveLength(3)
  expect(result.groups.risk.map((p) => p.project.id).sort()).toEqual(['1', 'past', 'planned'])
  expect(result.groups.follow).toHaveLength(3)
  expect(result.groups.late).toHaveLength(2)
  expect(result.items.slice(0, 3)).toEqual(result.groups.risk)
  expect(result.items.find((p) => p.project === active)?.actions).toHaveLength(1)
  expect(result.groups.late.find((p) => p.project.id === 'past')?.actions[0].task).toBeUndefined()
})

it('项目范围和个人责任分开，能看见同事的风险不会变成我的介入事项', async () => {
  const { portfolio } = await import('./portfolio')
  const other = { ...project, id: 'other', owned: false }
  const mine = { ...other, id: 'mine', tasks: [{ ...other.tasks[1], mine: true }] }
  const projects = [other, mine, project]
  const risk = portfolio(projects, 'risk', '2028-02-29')
  expect(risk.items).toHaveLength(3)
  expect(risk.groups.follow.map((x) => x.project.id).sort()).toEqual(['1', 'mine'])
  expect(portfolio(projects, 'owned-risk', '2028-02-29').items).toEqual(risk.items)
  expect(portfolio([other], 'owned', '2028-02-29').items).toHaveLength(1)
  expect(portfolio(projects, 'follow', '2028-02-29').items).toHaveLength(2)
})

it('暂停、已结束、已取消和今天截止不报逾期，解除风险后应自动退出筛选', async () => {
  const { portfolio } = await import('./portfolio')
  const inactive = (['closed', 'paused', 'terminated'] as const).map((phase) => ({ ...project, id: phase, phase }))
  const projects = [
    ...inactive,
    { ...project, target: '2028-02-28', tasks: [...project.tasks, { ...project.tasks[1], cancelled: true, blockedAt: 2 }] },
  ]
  expect(portfolio(projects, 'risk', '2028-02-28').items).toHaveLength(0)
  expect(portfolio(projects, 'late', '2028-02-29').items).toHaveLength(1)
  expect(portfolio([{ ...project, tasks: [task] }], 'follow', '2028-02-29').items).toHaveLength(0)
})

it('总览筛选与日历共享范围，多个跟进事项只计一个需介入项目', async () => {
  const { portfolio, selection, scopeFromKey } = await import('./portfolio')
  const key = selection('follow')
  expect(key).toBe('follow')
  expect(scopeFromKey('owned-follow').title).toBe('需我介入')
  const p = { ...project, tasks: [project.tasks[1], { ...project.tasks[1], id: 'z', blockedAt: 1, due: '' }] }
  const { items } = portfolio([p, { ...p, id: 'shared', owned: false }], key, '2028-02-29')
  expect(items).toHaveLength(1)
  expect(items[0].actions).toHaveLength(2)
  expect(scopeFromKey('constructor').filter).toBe('all')
})

it('我的任务按团队日期分组，逾期且受阻只出现一次，搜索与两个计数使用同一范围', async () => {
  const { taskList } = await import('./taskList')
  const open = { ...task, project, progress: 0, completedAt: null }
  const rows = [
    { ...open, id: 'later', due: '2028-03-01' },
    { ...open, id: 'undated', due: '' },
    { ...open, id: 'now' },
    { ...open, id: 'late', due: '2028-02-28', blockedAt: 1, milestone: true },
    { ...open, id: 'urgent', priority: 'urgent' as const },
    { ...task, project, id: 'done' },
    { ...open, id: 'else', title: '回访', project: { ...project, id: 'other', name: '回访' } },
  ]
  const view = readView(null)
  const result = taskList(rows, view, '交接', '', task.due)
  expect([result.open, result.finished]).toEqual([5, 1])
  expect(result.groups.map((g) => [g.label, g.rows.map((t) => t.id)])).toEqual([
    ['已逾期', ['late']],
    ['今天截止', ['urgent', 'now']],
    ['接下来', ['later']],
    ['待排期', ['undated']],
  ])
  expect(taskList(rows, { ...view, filter: '受阻' }, '', project.id, task.due).visible.map((t) => t.id)).toEqual(['late'])
  expect(taskList(rows, view, '', 'missing', task.due).visible).toEqual([])
  expect(taskList(rows, { ...view, filter: '已完成' }, '', project.id, task.due).groups[0].label).toBe('已完成')
  expect(taskList(rows, view, '', project.id, '2028-03-01').groups[0].rows).toHaveLength(3)
})

it('新建任务只继承明确可写的项目，多个候选不猜测，不误选其他项目', async () => {
  const { creationProject } = await import('./taskList')
  const other = { ...project, id: 'other', name: '其他' }
  expect(creationProject([other, project], '')).toBeUndefined()
  expect(creationProject([other, project], project.id)).toBe(project)
  expect(creationProject([{ ...other, owned: false }, project], '')).toBe(project)
  expect(creationProject([other, { ...project, owned: false }], project.id)).toBeUndefined()
  expect(creationProject([other, { ...project, phase: 'paused' }], project.id)).toBeUndefined()
  expect(creationProject([other], project.id)).toBeUndefined()
})

it('桌面清单直接显示受阻原因，协作者可以跟进但不能改排期', async () => {
  const { TaskGrid } = await import('./TaskGrid')
  const p = {
    ...project,
    owned: false,
    tasks: [{ ...task, completedAt: null, progress: 20, due: '', blockedAt: 1, reason: '等待客户签字' }],
  }
  const html = renderToStaticMarkup(
    createElement(TaskGrid, {
      go: () => {},
      username: 'user1',
      rows: taskRows([p], true),
      projects: [p],
      edit: () => {},
      refresh: async () => {},
      pending: false,
      complete: () => {},
    }),
  )
  expect(html).toContain('等待客户签字')
  expect(html).toContain('aria-label="跟进 确认"')
  expect(html).not.toContain('确认 操作')
  expect(html).not.toContain('安排日期')
  expect(html).not.toContain('新建任务')
})

it('按账号恢复任务范围，项目不可见或存储异常时回到我的任务', () => {
  const data = { me: member, projects: [project] }
  const storage = { getItem: (key: string) => (key.endsWith('.user1') ? project.id : null) }
  expect(lastSelection(data, storage)).toBe(project.id)
  expect(lastSelection({ ...data, projects: [] }, storage)).toBe('mine')
  expect(lastSelection({ ...data, me: { ...member, username: 'user2' } }, storage)).toBe('mine')
  expect(lastSelection(data, { getItem: () => 'all' })).toBe('all')
  expect(
    lastSelection(data, {
      getItem: () => {
        throw Error()
      },
    }),
  ).toBe('mine')
})

it('目录按归属分组，暂停项目仍可找到，搜索覆盖已结束项目', () => {
  const items: Project[] = [
    project,
    { ...project, id: '2', name: '回访', owned: false, phase: 'paused' },
    { ...project, id: '3', name: '年终交接', phase: 'closed' },
    { ...project, id: '4', name: '结算', owned: false, phase: 'terminated' },
  ]
  expect(directoryGroups(items, '').map((g) => g.items.map((p) => p.id))).toEqual([['1'], ['2'], ['3', '4']])
  expect(directoryGroups(items, ' 交接 ').map((g) => g.items.map((p) => p.id))).toEqual([['1'], ['3']])
  expect(directoryGroups(items, '未知')).toEqual([])
})

it('子任务筛选保留父任务与完整进度，排除已取消子项，空分组仍能追加任务', () => {
  const p = {
    ...project,
    tasks: [
      { ...task, group: true },
      { ...task, id: 'empty', group: true },
      { ...task, id: 'c1', parent: 'a' },
      { ...task, id: 'c2', parent: 'a', progress: 0, completedAt: null, due: '2028-03-04' },
      { ...task, id: 'c3', parent: 'a', cancelled: true, due: '2028-03-28' },
    ],
  }
  const leaves = taskRows([p])
  const tree = taskTree([p], leaves.slice(0, 1), true)
  expect(tree).toHaveLength(1)
  expect(tree[0]).toMatchObject({ id: 'a', totals: { completed: 1, total: 2 }, due: '2028-03-04' })
  expect(tree[0].children?.map((t) => t.id)).toEqual(['c1'])
  expect(taskTree([p], leaves, false).map((t) => t.id)).toEqual(['a', 'empty'])
  expect(taskTree([p], [], true)).toEqual([])
})

it('项目任务表展示父子层级，只给负责人进展入口，只给创建人分工权限', async () => {
  const { Projects } = await import('./Workspace')
  const tasks = [
    { ...task, title: '整理资料', group: true, milestone: true },
    { ...task, id: 'b', parent: 'a', title: '输入材料', progress: 0, completedAt: null },
    { ...task, id: 'done', parent: 'a', title: '核对信息' },
    { ...task, id: 'cancelled', parent: 'a', title: '取消的子项', cancelled: true },
    { ...task, id: 'empty', group: true, title: '待补充分工' },
    { ...task, id: 'c', title: '复核材料', mine: false, progress: 0, completedAt: null },
  ]
  const render = (owned: boolean, phase: Project['phase']) =>
    renderToStaticMarkup(
      createElement(Projects, {
        data: { me: member, projects: [{ ...project, owned, phase, tasks }] },
        selected: project.id,
        go: () => {},
        edit: () => {},
        refresh: async () => {},
        pending: false,
        complete: () => {},
      }),
    )
  const memberHtml = render(false, 'active')
  expect(memberHtml).toContain('>里程碑</span>')
  expect(memberHtml).toContain('收起子任务')
  expect(memberHtml).toContain('已完成 1 项，共 2 项子任务')
  expect(memberHtml).toContain('无子任务')
  expect(memberHtml).not.toContain('取消的子项')
  expect(memberHtml).not.toContain('完成 整理资料')
  expect(memberHtml).toContain('取消完成 核对信息')
  expect(memberHtml).toContain('完成 输入材料')
  expect(memberHtml).toContain('aria-label="记录进展 输入材料"')
  expect(memberHtml).toContain('aria-label="查看详情 整理资料"')
  expect(memberHtml).not.toContain('记录进展 整理资料')
  expect(memberHtml).not.toContain('记录进展 核对信息')
  expect(memberHtml).not.toContain('复核材料 操作')
  expect(memberHtml).not.toContain('完成 复核材料')
  expect(memberHtml).not.toContain('项目操作')
  expect(memberHtml).not.toContain('新建任务')
  const owner = render(true, 'active')
  expect(owner).toContain('项目操作')
  expect(owner).toContain('整理资料 操作')
  expect(render(true, 'paused')).not.toContain('输入材料 操作')
  expect(render(true, 'paused')).not.toContain('记录进展 输入材料')
  expect(owner).toContain('新建任务')
  expect(owner).not.toContain('完成 复核材料')
  expect(render(true, 'paused')).not.toContain('完成 输入材料')
})

it('项目摘要区分未设目标、无任务与零进度，停用项目不再提示排期冲突', async () => {
  const { ProjectHeader } = await import('./ProjectHeader')
  const { summarize } = await import('./model')
  function render(p: Project) {
    return renderToStaticMarkup(
      createElement(ProjectHeader, {
        project: p,
        stats: summarize(p.tasks, '2028-02-27'),
        rows: taskRows([p]),
        open: () => {},
        children: null,
      }),
    )
  }
  const empty = render({ ...project, tasks: [] })
  expect(empty).toContain('未设置')
  expect(empty).toContain('暂无任务')
  expect(empty).not.toContain('role="progressbar"')
  const scheduled = { ...project, target: '2028-02-27', tasks: [{ ...project.tasks[1], milestone: true }] }
  const active = render(scheduled)
  expect(active).toContain('排期超出目标日')
  expect(active).toContain('已达成 0/1')
  expect(active).toContain('aria-valuetext="12%，一级任务已完成 0/1"')
  expect(render({ ...scheduled, phase: 'paused' })).not.toContain('排期超出目标日')
  expect(render({ ...scheduled, tasks: [task] })).not.toContain('排期超出目标日')
})

it('从助理同页打开任务时，仅凭地址和最新项目数据可恢复详情，不能串项目或显示已取消任务', () => {
  expect(detailTask([], undefined, '1', 'b')).toBeUndefined()
  expect(detailTask([project], undefined, '1', 'b')?.progress).toBe(12)
  expect(detailTask([project], undefined, '2', 'b')).toBeUndefined()
  expect(detailTask([{ ...project, tasks: [{ ...task, cancelled: true }] }], undefined, '1', 'a')).toBeUndefined()
  expect(detailTask([project], { type: 'task', project }, '1', 'b')).toBeUndefined()
})

it('一级里程碑按子任务真实进度汇总，排期与详情可查，个人执行量不重复', async () => {
  const { scheduleRows, summarize } = await import('./model')
  const { agenda } = await import('./agenda')
  const { portfolio } = await import('./portfolio')
  const p: Project = {
    ...project, phase: 'active', tasks: [
      { ...task, group: true, milestone: true, start: '' },
      { ...task, id: 'b', parent: 'a', due: '' },
      { ...task, id: 'c', parent: 'a', due: '', progress: 20, completedAt: null },
      { ...task, id: 'other', due: '' },
    ],
  }
  const rows = scheduleRows([p])
  const { timelineData } = await import('./timeline')
  expect(timelineData([p]).scheduled).toMatchObject([{ id: 'a', progress: 60, due: task.due }])
  expect(timelineData([p], new Set(['other'])).scheduled).toEqual([])
  expect(summarize(p.tasks)).toMatchObject({ progress: 80, rootTotal: 2, rootCompleted: 1, achieved: 0 })
  expect(taskRows([p], true)).toHaveLength(3)
  expect(detailTask([p], undefined, p.id, 'a')).toMatchObject({ progress: 60, mine: false })
  expect(taskTree([p], rows.filter((r) => r.milestone), true)[0]).toMatchObject({ progress: 60, due: task.due })
  expect(agenda([p], task.due)).toMatchObject({ total: 1, milestones: 1 })
  expect(portfolio([p], 'risk', '2028-03-01').items[0].issues[0].task?.id).toBe('a')
  p.tasks[2].progress = 100
  expect(agenda([p], task.due).total).toBe(0)
  expect(portfolio([p], 'active').items).toHaveLength(0)
  expect(summarize(p.tasks)).toMatchObject({ progress: 100, ready: true, achieved: 1 })
})

it('未标记里程碑的父任务可打开详情，不单独占用日历或个人工作量', async () => {
  const { scheduleRows } = await import('./model')
  const p = { ...project, tasks: [{ ...task, group: true }, { ...task, id: 'c', parent: task.id, progress: 40, due: '2028-03-01' }] }
  expect(detailTask([p], undefined, p.id, task.id)).toMatchObject({ group: true, progress: 40, mine: false, due: '2028-03-01' })
  expect(scheduleRows([p]).map(t => t.id)).toEqual(['c'])
  expect(taskRows([p], true).map(t => t.id)).toEqual(['c'])
  expect(schedule({ ...task, project, milestone: true }, 'blue').title).toContain('里程碑')
})

it('日历按负责人筛选不沿用拆分前的负责人，同一里程碑仍可在未筛选时查看', async () => {
  const { calendarRows } = await import('./agenda')
  const p = { ...project, tasks: [
    { ...task, group: true, milestone: true },
    { ...task, id: 'child', parent: 'a', assignee: { name: '协作者', username: 'other' } },
  ] }
  const all = calendarRows([p], '')
  expect([...all.people.keys()]).toEqual(['other'])
  expect(all.rows.map(t => t.id)).toEqual(['a', 'child'])
  expect(calendarRows([p], 'other').rows.map(t => t.id)).toEqual(['child'])
  expect(calendarRows([p], 'missing').person).toBe('')
})

it('时间范围使用中文日期，跨年并且不包含结束日', async () => {
  const { rangeTitle } = await import('./agenda')
  expect(rangeTitle({ start: new Date(2026, 11, 29), end: new Date(2026, 11, 30) })).toBe('2026年12月29日')
  expect(rangeTitle({ start: new Date(2026, 11, 29), end: new Date(2027, 0, 4) })).toBe('2026年12月29日 – 2027年1月3日')
  expect(rangeTitle({ start: new Date(2028, 1, 26), end: new Date(2028, 2, 1) })).toBe('2028年2月26日 – 29日')
})

it('搜索能找回没有有效子任务的父任务，保留其后续操作入口', async () => {
  const { tableRows } = await import('./taskWorkspace')
  const p = { ...project, tasks: [
    { ...task, group: true, title: '待拆分' },
    { ...task, parent: 'a', id: 'b', cancelled: true },
  ] }
  const result = tableRows([p], { ...readView(null), filter: '全部' }, '待拆分', '2028-03-01')
  expect(result).toMatchObject([{ id: 'a', totals: { total: 0 } }])
  expect(tableRows([p], readView(null), '', '2028-03-01')).toMatchObject([{ id: 'a' }])
  expect(tableRows([p], readView(null), '未命中', '2028-03-01')).toEqual([])
  expect(tableRows([p], { ...readView(null), filter: '已完成' }, '待拆分', '2028-03-01')).toEqual([])
})

it('子任务比里程碑晚时列入项目风险，改期、完成、取消或结项后解除，不把同一项列两次', async () => {
  const { portfolio } = await import('./portfolio')
  const parent = { ...task, group: true, milestone: true, progress: 0, completedAt: null }
  const child = { ...task, id: 'c', parent: 'a', progress: 0, completedAt: null, due: '2028-03-01' }
  const risks = (p: Project) => portfolio([p], '', '2028-02-27').groups.risk
  const p = { ...project, tasks: [parent, child] }
  expect(risks(p)[0]?.actions.map(a => a.task?.id)).toEqual(['c'])
  expect(risks({ ...p, tasks: [parent, { ...child, blockedAt: 1 }] })[0].issues).toHaveLength(1)
  for (const change of [{ due: parent.due }, { due: '' }, { cancelled: true }, { progress: 100 }]) {
    expect(risks({ ...p, tasks: [parent, { ...child, ...change }] })).toEqual([])
  }
  expect(risks({ ...p, phase: 'closed' })).toEqual([])
  expect(risks({ ...p, tasks: [{ ...parent, due: child.due }, child] })).toEqual([])
})

it('只匹配父里程碑或空父任务时，甘特图仍展示该行且不改变真实进度', async () => {
  const { timelineData } = await import('./timeline')
  const parent = { ...task, group: true, milestone: true }
  const p = { ...project, tasks: [parent, { ...task, parent: 'a', id: 'b', progress: 40 }] }
  const view = timelineData([p], new Set(['a']))
  expect(view.resources[0]?.children.map(t => t.id)).toEqual(['a'])
  expect(view.scheduled.map(t => t.id)).toEqual(['a'])
  expect(view.rates.get('a')).toBe(40)
  expect(timelineData([{ ...p, tasks: [parent] }], new Set(['a'])).parents.has('a')).toBe(true)
})

it('项目视图地址可重入，保留旧任务深链和日历日期范围', async () => {
  const { projectAddress, projectRoute } = await import('./coordination')
  for (const view of ['list', 'history', 'files', 'timeline']) {
    const hash = projectAddress('p', view)
    expect(projectRoute(hash)).toEqual({ selected: 'p', view, linkedTask: undefined })
    expect(projectRoute(hash + '/t')).toEqual({ selected: 'p', view, linkedTask: 't' })
  }
  expect(projectAddress('p', 'list')).toBe('#projects/p')
  expect(projectRoute('#calendar/2028-02-29~risk').selected).toBe('2028-02-29~risk')
  expect(projectRoute('#mine/p/t').linkedTask).toBe('t')
})

it('进展草稿隔离账号、任务和项目，订阅同步提交与放弃，损坏数据和禁用存储可恢复', async () => {
  const { draftStore } = await import('./drafts')
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
  const drafts = draftStore('a', storage)
  const sheet = drafts('p', 't')
  const seen: unknown[] = []
  const unsubscribe = sheet.subscribe(() => seen.push(sheet.read()))
  const content = { note: '未提交', progress: '40', revision: 1 }
  drafts('p', 't').write(content)
  expect(draftStore('a', storage)('p', 't').read()).toEqual(content)
  for (const other of [drafts('p'), drafts('q', 't'), drafts('p', 'x'), draftStore('b', storage)('p', 't')])
    expect(other.read()).toBeUndefined()
  sheet.write()
  unsubscribe()
  expect(seen).toEqual([content, undefined])
  expect(data.size).toBe(0)
  for (const broken of ['{', '{"note":9}', null]) {
    const blocked = draftStore('a', {
      ...storage, getItem: () => broken, setItem: () => { throw Error('quota') },
    })('p')
    expect(blocked.read()).toBeUndefined()
    blocked.write(content)
    expect(blocked.read()).toEqual(content)
  }
})

it('动态只折叠完整且连续的同次拆分，翻页截断或审计时保留逐条记录', async () => {
  const { groupEvents } = await import('./coordination')
  const head = { id: 5, action: '添加子任务', title: '父项', task: 'p', detail: '甲、乙', actor: '成员', source: '网页', at: 1 }
  const b = { ...head, id: 4, action: '创建子任务', title: '乙', task: 'b', detail: '父项' }
  const a = { ...b, id: 3, task: 'a', title: '甲' }
  const items = [head, b, a]
  expect(groupEvents(items, false)).toEqual([{ event: head, children: [a, b] }])
  expect(groupEvents(items, true).map(g => g.event)).toEqual(items)
  expect(groupEvents([head, b], false)).toHaveLength(2)
  for (const patch of [{ actor: '别人' }, { detail: '别的父项' }, { id: 2 }, { source: '助手' }])
    expect(groupEvents([head, b, { ...a, ...patch }], false)).toHaveLength(3)
})

it('资料优先展示交付物，支持按关联任务、作者和文件名查找，不重排原始附件', async () => {
  const { searchFiles } = await import('./coordination')
  const file = { task: 'a', id: 'a', version: 1, at: 2, author: '小陈', adopted: false,
    name: '验收.txt', bytes: 10, event: null, url: '', scope: 'a' }
  const adopted = { ...file, task: '', id: 'b', at: 1, author: '小吴', adopted: true, name: '交付.PDF' }
  const items = [file, adopted]
  expect(searchFiles(items, project, '')).toEqual([adopted, file])
  expect(items[0]).toBe(file)
  expect(searchFiles(items, project, '确认')).toEqual([file])
  expect(searchFiles(items, project, ' .pdf ')).toEqual([adopted])
  expect(searchFiles(items, project, '陈')).toEqual([file])
  expect(searchFiles(items, project, '其它')).toEqual([])
})

it('从项目视图进入有待办的我的任务，保留个人列设置并正确展示任务', async () => {
  const { Projects } = await import('./Workspace')
  const p = { ...project, tasks: [{ ...task, title: '今日交付', progress: 0, completedAt: null }] }
  const html = renderToStaticMarkup(createElement(Projects, {
    selected: 'mine', view: 'list', data: { projects: [p], me: member },
    edit: () => {}, refresh: async () => {}, complete: () => {}, go: () => {}, pending: false,
  }))
  expect(html).toContain('搜索项目')
  expect(html).toContain('全部任务')
  expect(html).not.toMatch(/收起项目清单|展开项目清单/)
  expect(html).toContain('今日交付')
  expect(html).toContain('待办 1')
})

it('清单与甘特图共享负责人和搜索条件，保留父级路径和未筛选的汇总值', async () => {
  const { tableRows } = await import('./taskWorkspace')
  const { timelineData } = await import('./timeline')
  const parent = { ...task, group: true, milestone: true, title: '交付' }
  const p = { ...project, tasks: [
    parent,
    { ...task, parent: 'a', id: 'b', title: '报告' },
    { ...task, parent: 'a', id: 'c', title: '报告', progress: 0, assignee: { username: 'other', name: '同事' } },
  ] }
  const tree = tableRows([p], { ...readView(null), filter: '全部' }, '报告', task.due, 'other')
  const matches = tree.flatMap(t => t.children ?? [t])
  expect(matches.map(t => t.id)).toEqual(['c'])
  expect(tree[0].progress).toBe(50)
  const chart = timelineData([p], new Set(matches.map(t => t.id)))
  expect(chart.resources[0].children[0]).toMatchObject({ id: 'a', children: [{ id: 'c' }] })
  expect(chart.rates.get(p.id)).toBe(50)
  expect(chart.rates.get('a')).toBe(50)
})

it('里程碑排期能识别逆序日期，允许同日开始和截止，并把错误关联到截止日期', () => {
  const dates = (due: string) => renderToStaticMarkup(createElement(TaskDates, {
    start: '2028-02-29', due, milestone: true, setStart: () => {}, setDue: () => {},
  }))
  const earlier = dates('2028-02-28')
  expect(earlier).toContain('aria-describedby="task-date-error"')
  expect(earlier).toContain('截止日期须在开始日期当天或之后')
  expect(dates('2028-02-29')).not.toContain('aria-invalid="true"')
})
