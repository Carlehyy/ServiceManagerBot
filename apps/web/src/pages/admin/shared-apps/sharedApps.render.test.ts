import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { APP_ICON_COLORS } from '../../../../../smbot/src/admin/shared-web-contract'
import { AppIconPicker } from './AppIconPicker'
import { SharedAppCard } from './SharedAppCard'
import { SharedAppDetail } from './SharedAppDetail'
import { EmptyWebApp, SharedAppsPage } from './SharedAppsPage'
import type { SharedApp } from './sharedAppsApi'
import pageSource from './SharedAppsPage.tsx?raw'
import detailSource from './SharedAppDetail.tsx?raw'

const app = (patch: Partial<SharedApp> = {}): SharedApp => ({
  id: 'app-1', kind: 'form', name: '团队交接事项', description: '团队交接时登记待办事项和负责人',
  fields: [{ id: 'field_1', label: '事项内容', type: 'text', required: true }],
  published: true, revision: 1, ownedByMe: false, owner: { displayName: '创建成员' }, hasMyRecord: false, createdAt: 1, updatedAt: 2, ...patch,
})

const detail = (patch: Partial<SharedApp> = {}) => renderToStaticMarkup(createElement(SharedAppDetail, {
  app: app(patch), onBack: () => {}, onEdit: () => {}, onPublishChange: async () => {}, onRefreshApp: async () => null,
}))

describe('轻量应用页面静态渲染', () => {
  it('目录首屏安全输出标题与加载态，不依赖浏览器上下文就能开始渲染', () => {
    const html = renderToStaticMarkup(createElement(SharedAppsPage))
    expect(html).not.toMatch(/>轻量应用<|内置应用|上传网页|开发模板/)
    expect(html).toContain('新建应用')
    expect(html).not.toMatch(/回收站|恢复旧应用/)
    expect(html).toContain('我的应用')
    expect(html).toContain('应用市场')
    expect(html.match(/role="tab"/g)).toHaveLength(2)
    expect(html).toContain('正在加载应用目录')
    expect(html).toContain('data-slot="card"')
    expect(html).not.toContain('data-slot="frame"')
    expect(html).not.toContain('max-w-5xl')
    expect(html).not.toContain('创建交接事项、信息收集或团队清单')
  })

  it('轻量应用以卡片展示状态、摘要和操作按钮', () => {
    const card = (patch: Partial<SharedApp> = {}) => renderToStaticMarkup(createElement(SharedAppCard, {
      app: app(patch), pending: false, onManage() {}, onTrash() {}, onOpen: () => {}, onPublish: () => {}, onEdit: () => {},
    }))
    const owner = card({ ownedByMe: true, hasMyRecord: true })
    expect(owner).toContain('data-slot="card"')
    expect(owner).toContain('进入应用')
    expect(owner).toContain('已共享')
    expect(owner).toContain('更新于')
    expect(owner).toContain('更多操作')
    expect(owner).not.toMatch(/个字段|已提交|未提交/)
    expect(owner).toContain('表单 / 清单')

    const member = card()
    expect(member).toContain('进入应用')
    expect(member).not.toContain('关闭共享')
    expect(member).not.toMatch(/更多操作|编辑应用|编辑信息|个字段|已提交|未提交/)

    const privateApp = card({ published: false, ownedByMe: true })
    expect(privateApp).toContain('私人')
    expect(privateApp).toContain('更多操作')
    expect(privateApp).not.toMatch(/个字段|已提交|未提交/)
    expect(privateApp).not.toContain('复制应用链接')

    const archived = card({ published: false, ownedByMe: false, hasMyRecord: true })
    expect(archived).toContain('已关闭共享')
    expect(archived).not.toContain('开启共享')

    const hotTopics = card({ kind: 'aihot', fields: [], published: true, ownedByMe: true })
    expect(hotTopics).toContain('进入应用')
    expect(hotTopics).toContain('热点资讯')
    expect(hotTopics).toContain('AI Hot')
    expect(hotTopics).not.toContain('开始使用')
    expect(hotTopics).not.toContain('查看热点')
    expect(hotTopics).not.toContain('字段')
    expect(hotTopics).not.toContain('未提交')
  })

  it.each(['form', 'aihot', 'web'] as const)('%s 作者卡片只显示进入应用和更多操作，市场和非作者无管理入口', kind => {
    const render = (ownedByMe: boolean, market: boolean) => renderToStaticMarkup(createElement(SharedAppCard, {
      app: app({ kind, ownedByMe, ...(kind === 'form' ? {} : { fields: [] }) }), market,
      pending: false, onOpen() {}, onEdit() {}, onTrash() {}, onPublish() {}, onManage() {},
    })).split('data-slot="card-footer"')[1]!
    const footer = render(true, false)
    expect(footer.match(/<button\b/g)).toHaveLength(2)
    expect(footer).toMatch(/进入应用.*aria-label="更多操作 · 团队交接事项"/)
    expect(footer).toContain('aria-haspopup="menu"')
    expect(footer).not.toMatch(/编辑应用|开发应用|删除应用/)
    for (const html of [render(true, true), render(false, false), render(false, true)]) {
      expect(html).toContain('进入应用')
      expect(html).not.toMatch(/更多操作|编辑应用|开发应用/)
    }
  })

  it('图标配色选项与服务端可保存的颜色一致', () => {
    const html = renderToStaticMarkup(createElement(AppIconPicker, {
      app: null, value: undefined, color: undefined, busy: false, onChange() {}, setBusy() {},
    }))
    const colors = Array.from(html.matchAll(/data-swatch="([^"]+)"/g), match => match[1])
    expect(colors.sort()).toEqual([...APP_ICON_COLORS].sort())
  })

  it('网页应用选择的图标优先于包内图标，市场和个人卡片一致', () => {
    const item = app({ kind: 'web', ownedByMe: true, fields: [], appIcon: 'calculator', iconColor: 'teal',
      web: { id: 'public', version: '1.0', hasIcon: true } })
    for (const market of [true, false]) {
      const html = renderToStaticMarkup(createElement(SharedAppCard, {
        app: item, market, pending: false, onTrash() {}, onOpen() {}, onPublish() {}, onEdit() {}, onManage() {},
      }))
      expect(html).toContain('lucide-calculator')
      expect(html).toContain('data-swatch="teal"')
      expect(html).not.toContain('data-slot="avatar"')
    }
  })

  it('创建者和团队成员看到不同的操作入口', () => {
    const owner = detail({ ownedByMe: true })
    expect(owner).toContain('返回应用')
    expect(owner).toContain('编辑表单字段')
    expect(owner).toContain('提交记录')
    expect(owner).toContain('共享人：创建成员')

    const member = detail()
    expect(member).toContain('返回应用')
    expect(member).not.toContain('编辑表单字段')
    expect(member).not.toContain('关闭共享')
    expect(member).toContain('提交记录')

    const draft = detail({ published: false, ownedByMe: true })
    expect(draft).toContain('私人应用')
    expect(draft).toContain('开启共享')
    expect(draft).toContain('提交记录')
  })

  it('AI Hot 热点资讯应用展示热点资讯页，不展示记录表单和记录列表', () => {
    const html = detail({ kind: 'aihot', fields: [], published: true, ownedByMe: true })
    expect(html).toContain('AI Hot 热点资讯')
    expect(html).toContain('共享人：创建成员')
    expect(html).toContain('来自 AI Hot 官方开放接口')
    expect(html).toContain('正在加载热点话题')
    expect(html).toContain('返回应用')
    expect(html).toContain('开发应用')
    expect(html).not.toContain('提交记录')
    expect(html).not.toContain('团队记录')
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

describe('上传的网页应用', () => {
  it('同一张卡片只有作者能管理版本，成员可以复制稳定链接', () => {
    const web = { id: 'current', version: '1.0.2', hasIcon: false }
    const card = (ownedByMe: boolean) => renderToStaticMarkup(createElement(SharedAppCard, {
      app: app({ kind: 'web', fields: [], web, ownedByMe }), pending: false, onTrash() {}, onOpen() {}, onPublish() {}, onEdit() {}, onManage() {},
    }))
    expect(card(true)).toContain('更多操作')
    expect(card(false)).not.toContain('更多操作')
    expect(card(false)).toContain('1.0.2')
    expect(card(false)).toContain('复制应用链接')
    expect(card(false)).not.toContain('已提交')
  })

  it('尚无文件时提供模板和上传入口，不打开网页或显示共享按钮', () => {
    const html = renderToStaticMarkup(createElement(EmptyWebApp, {
      app: app({ kind: 'web', web: null, ownedByMe: true, published: false }), back() {}, preview() {},
    }))
    expect(html).toContain('还没有上传应用')
    expect(html).toContain('下载模板')
    expect(html).toContain('上传应用')
    expect(html).not.toMatch(/iframe|开启共享|发布并共享/)
  })

  it('同一应用在两个页签共用分类位置与内容区，草稿提示和管理入口仅在我的应用出现', () => {
    const item = app({ kind: 'web', category: 'ops', fields: [], ownedByMe: true,
      web: { id: 'public', version: '2.1', hasIcon: false, draftId: 'private' } })
    const card = (market: boolean) => renderToStaticMarkup(createElement(SharedAppCard, {
      app: item, market, pending: false, onTrash() {}, onOpen() {}, onPublish() {}, onEdit() {}, onManage() {},
    }))
    const mine = card(false)
    const [beforeFooter, footer] = mine.split('data-slot="card-footer"')
    expect(beforeFooter).not.toMatch(/更多操作|编辑应用/)
    expect(footer).toMatch(/进入应用.*更多操作/)
    expect(mine).toContain('有草稿')
    expect(mine).toContain('运维')
    expect(mine).not.toContain('combobox')
    const market = card(true)
    for (const html of [mine, market]) {
      const [header, body] = html.split('data-slot="card-content"')
      expect(header).toContain('运维')
      expect(header).not.toMatch(/网页应用|2\.1/)
      expect(body).toContain('网页应用')
      expect(body).toContain('更新于')
    }
    const content = (html: string) => html.slice(html.indexOf('data-slot="card-content"'), html.indexOf('data-slot="card-footer"'))
    expect(content(mine)).toBe(content(market))
    expect(mine).toContain('已共享')
    expect(mine).not.toContain('共享人：')
    expect(market).toContain('运维')
    expect(market).toContain('2.1')
    expect(market).toContain('共享人：创建成员')
    expect(market).not.toMatch(/有草稿|更多操作|编辑应用|编辑信息|开发应用|团队交接事项的分类|关闭共享/)
  })

  it('空网页的私人状态和分类在标题区，未上传提示在版本位置', () => {
    const html = renderToStaticMarkup(createElement(SharedAppCard, {
      app: app({ kind: 'web', fields: [], web: null, ownedByMe: true, published: false, category: 'tools' }),
      pending: false, onTrash() {}, onOpen() {}, onPublish() {}, onEdit() {}, onManage() {},
    }))
    const [header, body] = html.split('data-slot="card-content"')
    expect(header).toContain('私人')
    expect(header).toContain('工具')
    expect(body).toContain('未上传')
    expect(html).not.toMatch(/有草稿|共享人：|复制应用链接/)
  })

  it('嵌入页只授予脚本权限，原文不会提前闭合外层脚本', async () => {
    const { isolatedDocument, WebAppFrame } = await import('./WebAppFrame')
    const payload = '<script>document.title="active"</script><p>你好</p>'
    const html = renderToStaticMarkup(createElement(WebAppFrame, { html: payload, name: '预览' }))
    expect(html).toContain('sandbox="allow-scripts"')
    expect(html).not.toContain('allow-same-origin')
    const outer = isolatedDocument(payload)
    expect(outer.match(/<\/script>/g)).toHaveLength(1)
    expect(outer).toContain("frame-src 'none'")
    expect(outer).toContain("default-src 'none'")
    expect(JSON.parse(/frame.srcdoc=(.*);/.exec(outer)![1])).toBe(payload)
  })
})
