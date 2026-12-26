import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { parseHashTab } from '@/hooks/use-hash-tabs'
import { readView } from './TaskView'
import ProjectsPage from './ProjectsPage'
import { dateKey, performance, schedule, scheduleChange, tabs, taskRows, type Project } from './model'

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

it('项目默认总览，四个页签完整，原项目和日历书签仍可用', () => {
  const html = renderToStaticMarkup(createElement(ProjectsPage))
  for (const name of ['项目总览', '我的任务', '项目管理', '项目日历']) expect(html).toContain(name)
  expect(html.match(/role="tab"/g)).toHaveLength(4)
  for (const id of ['calendar', 'projects', 'mine']) expect(parseHashTab('#' + id, tabs, 'overview')).toBe(id)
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
      username: 'user1',
      rows: taskRows([project], true),
      canCreate: true,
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
