import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { TaskDetail } from './TaskDetail'
import type { Project, Row } from './model'
vi.mock('@/hooks/use-return-focus', () => ({ useReturnFocus: () => ({}), ReturnFocusTarget: () => null }))

vi.mock('@/components/ui/sheet', async (original) => ({
  ...await original<typeof import('@/components/ui/sheet')>(),
  SheetContent: ({ children }: { children: ReactNode }) => children,
}))

const member = { username: 'owner', name: '成员' }
function render(task: Partial<Row> = {}, changes: Partial<Project> = {}) {
  const project: Project = { id: 'p', name: '巡检', revision: 1, owned: true, owner: member, tasks: [], ...changes }
  const html = renderToStaticMarkup(createElement(TaskDetail, {
    task: { project, id: 'a', title: '核对记录', description: '', revision: 1, priority: 'normal', start: '', due: '',
      assignee: member, mine: true, progress: 0, completedAt: null, createdAt: 1, ...task },
    close: vi.fn(), edit: vi.fn(), refresh: vi.fn(),
  }))
  const [body, actions = ''] = html.split('data-slot="sheet-footer"')
  return { body, actions }
}

it('进展编辑只负责百分比和保存，任务操作独立，次要状态操作不常驻', () => {
  const { body, actions } = render()
  expect(body).toContain('填写百分比')
  expect(body).toContain('保存进展')
  expect(body).not.toMatch(/编辑任务|完成任务|遇到困难|开始任务/)
  expect(actions).toContain('更多')
  expect(actions).toContain('编辑任务')
  expect(actions).toContain('完成任务')
  expect(actions).not.toMatch(/开始任务|遇到困难/)
})

it('负责人和项目创建人分别取得执行和编辑入口，暂停项目不提供写操作', () => {
  const assigned = render({}, { owned: false })
  expect(assigned.actions).toContain('完成任务')
  expect(assigned.actions).not.toContain('编辑任务')
  const creator = render({ mine: false })
  expect(creator.actions).toContain('编辑任务')
  expect(creator.actions).not.toMatch(/更多|完成任务/)
  expect(creator.body).not.toContain('保存进展')
  const paused = render({}, { phase: 'paused' })
  expect(paused.actions).toBe('')
  expect(paused.body).not.toContain('保存进展')
  expect(render({ group: true, mine: false }).actions).toContain('子任务操作')
  expect(render({ group: true, mine: false }, { owned: false }).actions).toBe('')
})

it('完成后只保留可用的恢复操作，不再显示进展输入和完成入口', () => {
  const done = render({ progress: 100, completedAt: 1, undoable: true })
  expect(done.body).not.toContain('填写百分比')
  expect(done.actions).toContain('撤销完成')
  expect(done.actions).toContain('需要返工，重开任务')
  expect(done.actions).not.toMatch(/更多|完成任务/)
  expect(render({ progress: 100, completedAt: 1 }).actions).not.toContain('撤销完成')
})
