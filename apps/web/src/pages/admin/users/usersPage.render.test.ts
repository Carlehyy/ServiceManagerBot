import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { UsersPage } from './UsersPage'

it('消息网关直接加载通道，不显示名单、策略编辑或切换页签', () => {
  const html = renderToStaticMarkup(createElement(UsersPage))
  expect(html).toContain('消息网关')
  expect(html).toContain('aria-label="加载通道"')
  expect(html).not.toMatch(/role="tab|WeLink 名单|人员名单|添加人员|保存权限策略/)
})
