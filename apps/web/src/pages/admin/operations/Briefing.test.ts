import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { highlights, Briefing } from './Briefing'
import type { Overview } from './shared'
import type { Insight } from '../../../../../smbot/src/operations/contract'

const idea = (id: string, state: Insight['state'] = '待决定', urgent = false) =>
  ({
    id,
    title: '改善' + id,
    state,
    urgent,
    examples: [],
    latest: 1,
    instruction: '展开后读取完整任务',
  }) as unknown as Insight

it('shows up to three regular suggestions while keeping critical changes, followup and dismissals separate', () => {
  const items = [
    idea('1'),
    idea('2'),
    idea('3'),
    idea('4'),
    idea('5', '疑似复发', true),
    idea('6', '已采纳'),
    idea('7', '已暂缓'),
  ]
  const view = highlights(items, false)
  expect(view.active.map((i) => i.id)).toEqual(['1', '2', '3', '5'])
  expect(view.watching.map((i) => i.id)).toEqual(['6'])
  expect(view.hidden.map((i) => i.id)).toEqual(['7'])
  expect(highlights(items, true).active).toHaveLength(5)
  const noop = () => {}
  const data = {
    days: 7,
    samples: [],
    analysis: { limit: 30, used: 0, paused: true, automation: { warning: 'AI 分析已暂停' } },
    brief: { items, total: 10, covered: 7 },
  } as unknown as Overview
  const html = renderToStaticMarkup(
    createElement(Briefing, {
      data,
      inspect: noop,
      issue: noop,
      reload: noop,
      settings: noop,
      visible: true,
    }),
  )
  expect(html).toContain('根因与证据')
  expect(html).not.toContain('复制给 Codex')
  expect(html).toContain('AI 分析已暂停')
  expect(html).toContain('疑似复发')
  expect(html).not.toMatch(/改善4|改善7|展开后读取完整任务/)
})
