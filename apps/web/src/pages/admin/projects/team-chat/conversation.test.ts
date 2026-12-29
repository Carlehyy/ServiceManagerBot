import { expect, it } from 'vitest'
import { conversationDrafts } from '@/lib/team-chat-drafts'
import type { Project, ProjectTask } from '../model'
import { chatAddress, chatPeer, messageParts, participants, sharedWork } from './conversation'

it('会话地址能往返，兼容旧书签和损坏的转义', () => {
  expect(chatPeer(chatAddress('同事 / 01#'))).toBe('同事 / 01#')
  for (const hash of ['#members', '#members/%EA', '#members/%00', '#projects/abc']) expect(chatPeer(hash)).toBe('')
})

it('文字和引用草稿按双方隔离，刷新不恢复文件或重用带附件的回执', () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
  const drafts = conversationDrafts('a', storage)
  let changes = 0
  const unsubscribe = drafts.subscribe(() => changes++)
  drafts.write('b', { text: '讨论', reply: { id: 9, mine: false, text: '报价' }, task: 't', clientId: 'pending' })
  const old = drafts.read()
  drafts.write('c', { text: '附件', files: [new File(['data'], 'private.txt')], clientId: 'f' })
  unsubscribe()
  expect(old.has('c')).toBe(false)
  expect(conversationDrafts('b', storage).read().size).toBe(0)
  expect(JSON.stringify([...values])).not.toContain('private.txt')
  const restored = conversationDrafts('a', storage)
  expect(restored.read().get('b')).toEqual(drafts.read().get('b'))
  expect(restored.read().get('c')?.files).toBeUndefined()
  expect(restored.read().get('c')?.clientId).toBeUndefined()
  drafts.write('c')
  drafts.write('b')
  expect(changes).toBe(2)
  expect(values.size).toBe(0)
})

it('项目联系人只从负责人和有效执行任务推断，撤销最后一项分工后不再展示共同任务', () => {
  const task: ProjectTask = {
    id: 'a', title: '交付', description: '', priority: 'normal', revision: 1, due: '', start: '',
    createdAt: 1, completedAt: 2, mine: false, progress: 100, assignee: { username: 'b', name: '乙' },
  }
  const project: Project = {
    id: 'p', name: '发布', revision: 1, owned: true, owner: { username: 'a', name: '甲' },
    tasks: [task, { ...task, id: 'c', cancelled: true }, { ...task, id: 'd', group: true, assignee: { username: 'd', name: '丁' } }],
  }
  expect([...participants(project).keys()]).toEqual(['a', 'b'])
  expect(sharedWork([project], 'b').tasks.get('a')?.title).toBe('交付')
  expect(sharedWork([project], 'b').tasks.has('c')).toBe(false)
  task.cancelled = true
  expect(sharedWork([project], 'b').shared).toEqual([])
})

it('消息只链接网页和日程地址，保留中文标点并阻止伪装的链接', () => {
  const text = '看 /todo#projects/p/t，还有 https://example.org/a。javascript:alert(1) https://user@example.org //todo#other'
  const parts = messageParts(text)
  expect(parts.map(p => p.label).join('')).toBe(text)
  expect(parts.flatMap(p => p.href || [])).toEqual(['/todo#projects/p/t', 'https://example.org/a'])
})
