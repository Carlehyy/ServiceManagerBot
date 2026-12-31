import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import DashboardPage from './DashboardPage'

// 即使连接编辑器不可用，指标也可先独立显示。
vi.mock('../../../../signal/features/connections/components/connection-overlays', () => { throw Error('连接详情尚未就绪') })
vi.mock('../../../../signal/features/connections/components/new-connection-sheet', () => { throw Error('新建表单尚未就绪') })

it('广告表格仍在加载时，首屏显示看板指标和可操作的连接入口', () => {
  const html = renderToStaticMarkup(createElement(DashboardPage))
  expect(html).toContain('连接健康度')
  expect(html).toContain('已关联数据集')
  expect(html).toContain('检查架构变更')
  expect(html).toContain('aria-label="正在加载广告活动表现"')
})
