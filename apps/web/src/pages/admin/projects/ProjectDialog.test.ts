import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { ProjectDialog } from './ProjectDialog'
import type { Editor, Project, Row } from './model'

// Keep the real Radix context and fields, omitting only the portal in server rendering.
vi.mock('@/components/dialog-content', async (original) => ({
  ...await original<typeof import('@/components/dialog-content')>(),
  DialogContent: ({ children }: { children: ReactNode }) => children,
}))

const me = { username: 'owner', name: '项目成员' }
const project: Project = { id: 'p', name: '项目', revision: 1, owned: true, owner: me, tasks: [] }

function form(editor: Exclude<Editor, { type: 'detail' }>) {
  return renderToStaticMarkup(createElement(ProjectDialog, {
    editor, data: { me, projects: [project] }, close: vi.fn(), saved: vi.fn(),
  }))
}

it('日历新建任务直接显示起止日期并保留选中日，普通任务可不排期', () => {
  const html = form({ type: 'task', project, day: '2028-02-29', fromCalendar: true })
  expect(html).toContain('开始日期')
  expect(html).toContain('截止日期')
  const dates = html.match(/<input [^>]*type="date"[^>]*>/g)
  expect(dates).toHaveLength(2)
  expect(dates?.[0]).toContain('value=""')
  expect(dates?.[1]).toContain('value="2028-02-29"')
  expect(dates?.[1]).not.toContain('required')
  expect(html).not.toMatch(/任务说明|设为里程碑/)
})

it('从里程碑筛选新建时仍要求截止日，编辑时保留起止约束及说明', () => {
  const milestone = form({ type: 'task', project, milestone: true })
  expect(milestone).toContain('设为里程碑')
  expect(milestone.match(/<input [^>]*type="date"[^>]*>/g)?.[1]).toContain('required')
  const task: Row = {
    id: 'a', title: '复盘', project, revision: 3, description: '补充结论', priority: 'high',
    start: '2028-02-01', due: '2028-02-29', mine: true, assignee: me, progress: 0, completedAt: null, createdAt: 1,
  }
  const edit = form({ type: 'task', project, task })
  const due = edit.match(/<input [^>]*type="date"[^>]*>/g)?.[1]
  expect(due).toContain('required')
  expect(due).toContain('min="2028-02-01"')
  expect(due).toContain('value="2028-02-29"')
  expect(edit).toContain('补充结论')
})
