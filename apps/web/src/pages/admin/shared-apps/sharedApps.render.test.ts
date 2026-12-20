import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SharedAppDetail } from './SharedAppDetail'
import { SharedAppsPage } from './SharedAppsPage'
import type { SharedApp } from './sharedAppsApi'
import pageSource from './SharedAppsPage.tsx?raw'
import detailSource from './SharedAppDetail.tsx?raw'

const app = (patch: Partial<SharedApp> = {}): SharedApp => ({
  id: 'app-1', name: '团队交接事项', description: '团队交接时登记待办事项和负责人',
  fields: [{ id: 'field_1', label: '事项内容', type: 'text', required: true }],
  published: true, revision: 1, ownedByMe: false, hasMyRecord: false, createdAt: 1, updatedAt: 2, ...patch,
})

const detail = (patch: Partial<SharedApp> = {}) => renderToStaticMarkup(createElement(SharedAppDetail, {
  app: app(patch), onBack: () => {}, onEdit: () => {}, onPublishChange: async () => {}, onRefreshApp: async () => null,
}))

describe('轻量应用页面静态渲染', () => {
  it('目录首屏安全输出标题与加载态，不依赖浏览器上下文就能开始渲染', () => {
    const html = renderToStaticMarkup(createElement(SharedAppsPage))
    expect(html).toContain('轻量应用')
    expect(html).toContain('应用目录')
    expect(html).toContain('正在加载应用目录')
    expect(html).toContain('data-slot="frame"')
  })

  it('创建者和团队成员看到不同的操作入口', () => {
    const owner = detail({ ownedByMe: true })
    expect(owner).toContain('返回应用')
    expect(owner).toContain('编辑应用')
    expect(owner).toContain('关闭共享')
    expect(owner).toContain('提交记录')

    const member = detail()
    expect(member).toContain('返回应用')
    expect(member).not.toContain('编辑应用')
    expect(member).not.toContain('关闭共享')
    expect(member).toContain('提交记录')

    const draft = detail({ published: false, ownedByMe: true })
    expect(draft).toContain('私人应用')
    expect(draft).toContain('开启共享')
    expect(draft).toContain('提交记录')
  })

  it('关闭共享后的历史贡献者只看自己的历史记录，不能再新增记录', () => {
    const html = detail({ published: false, ownedByMe: false, hasMyRecord: true })
    expect(html).toContain('应用已关闭共享')
    expect(html).toContain('这里只显示你提交过的历史记录')
    expect(html).not.toContain('提交记录')
    expect(html).not.toContain('开启共享')
    expect(detailSource).toContain('showsRecordForm(app.published, app.ownedByMe, Boolean(editingRecord))')
  })

  it('详情选择由地址查询串驱动，并监听前进后退和侧栏入口同步', () => {
    expect(pageSource).toContain('sharedAppIdFromSearch(window.location.search)')
    expect(pageSource).toContain('setSelectedFromUrl(app.id, \'push\')')
    expect(pageSource).toContain('window.history.state?.sharedAppDetail')
    expect(pageSource).toContain('PAGE_ANCHOR_EVENT')
    expect(pageSource).toContain('key={visible.id}')
  })
})
