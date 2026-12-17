import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CommunityPage, DigitalEmployeePage, TodoPage } from './pages'

/** 建设中占位页的静态渲染回归：页面名称、空态文案与分区锚点在 node 环境即可锁定。 */
describe('建设中占位页', () => {
  const html = (page: () => React.JSX.Element) => renderToStaticMarkup(createElement(page))

  it('有分区的页面：每个分区一块空态，锚点 id 与侧栏二级菜单同源', () => {
    const out = html(TodoPage)
    for (const [id, label] of [['projects', '项目清单'], ['calendar', '日历展示']]) {
      expect(out).toContain(`<section id="${id}" aria-labelledby="${id}-title"`)
      expect(out).toContain(`<h2 id="${id}-title" class="text-base font-semibold tracking-tight">${label}</h2>`)
      expect(out).toContain(`${label}正在建设中，上线后将在此提供。`)
    }
    expect(out.match(/新功能尚未开放/g)).toHaveLength(2)
    for (const [page, labels] of [
      [DigitalEmployeePage, ['定时任务', '资料空间']],
      [CommunityPage, ['热点话题速览', '优秀实践分享', '优化意见反馈']],
    ] as const) {
      const markup = html(page)
      for (const label of labels) expect(markup).toContain(`${label}正在建设中，上线后将在此提供。`)
    }
  })
})
