import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { isManagedPath, resolveAuthorizedLocation } from '@/lib/router'
import Home, { ProductGallery } from './Home'
import { EveningReport } from './HomeAgent'
import { Login } from './Login'

it('登录页从表单外进入宣传页，主页可返回登录入口', () => {
  const login = renderToStaticMarkup(createElement(Login, { onDone: () => {} }))
  expect(login).toMatch(/href="\/home"[^>]*>平台主页/)
  expect(login.match(/<form.*?<\/form>/s)?.[0]).not.toContain('平台主页')
  const home = renderToStaticMarkup(createElement(Home))
  expect(home).toMatch(/href="\/"[^>]*>进入平台/)
  expect(home).not.toContain('<form')
})

it('访客可从首屏认识个人助理，清楚区分模拟对话与未来构想', () => {
  const home = renderToStaticMarkup(createElement(Home))
  expect(home).toContain('platform-mark')
  expect(home).toContain('暂停背景动画')
  expect(home).not.toContain('<video')
  expect(home).toMatch(/href="#personal"[^>]*>认识超级助理/)
  const personal = home.match(/<section id="personal".*?<\/section>/s)?.[0] ?? ''
  for (const text of ['模拟对话', '委派任务', '个人记忆', '跟进项目', 'href="#future"']) expect(personal).toContain(text)
  const future = home.match(/<section id="future".*?<\/section>/s)?.[0] ?? ''
  expect(future).toContain('未来构想 · 尚未上线')
  expect(future).toContain('查看复测结果')
  expect(future).not.toContain('首批已签收')
  expect(home).not.toContain('/api/')
})

it.each([
  ['pending', '没有向客户承诺新的交付日期', '已签收'],
  ['split', '已签收 3 处门禁和 10 路视频', '整体验收已改约'],
  ['wait', '客户同意明天一次验收', '首批已签收'],
] as const)('晚报只展示与访客决定 %s 对应的验收结果', (choice, result, excluded) => {
  const html = renderToStaticMarkup(createElement(EveningReport, { choice }))
  expect(html).toContain(result)
  expect(html).not.toContain(excluded)
})

const gallery = (active: string | null) =>
  renderToStaticMarkup(createElement(ProductGallery, { active, setActive: () => {} }))

it.each([
  ['/digital-employee', '数字员工', 'agent.mp4'],
  ['/knowledge', '知识治理', 'wiki.mp4'],
  ['/todo', '日程管理', 'plan.mp4'],
  ['/apps', '轻量应用', 'apps.mp4'],
])('展开 %s 时只加载对应的静音循环录屏，保留四个工作区入口', (href, name, file) => {
  const html = gallery(href)
  const videos = html.match(/<video[^>]*>/g)
  expect(videos).toHaveLength(1)
  const video = videos![0]
  expect(video).toContain(file)
  for (const attr of ['muted', 'loop', 'playsInline']) expect(video).toContain(attr)
  const links = html.match(/<a href="[^"]+".*?<\/a>/gs)
  expect(links).toHaveLength(4)
  expect(links?.find(link => link.includes(video))).toContain(`href="${href}"`)
  expect(html.match(/aria-label="放大查看/g)).toHaveLength(1)
  expect(html).toContain(`aria-label="放大查看${name}录屏"`)
  expect(html).toContain(`aria-label="${name}演示" aria-pressed="true"`)
})

it('未展开或不认识的目标不会启动任何演示', () => {
  expect(gallery(null)).not.toContain('<video')
  expect(gallery(null)).not.toContain('放大查看')
  expect(gallery('/unknown')).toBe(gallery(null))
})

it('访客可在页内查看模拟告警，实际配置仍需进入工作区', () => {
  const home = renderToStaticMarkup(createElement(Home))
  expect(home).toMatch(/href="#examples"[^>]*>.*?事件中枢<\/a>/)
  const demo = home.match(/<section id="examples".*?<\/section>/s)?.[0] ?? ''
  expect(demo).toContain('模拟数据')
  expect(demo).toContain('查看分析')
  expect(demo).not.toContain('客户回复草稿')
  expect(demo).toContain('href="/smart-routing"')
  expect(demo).not.toContain('/api/')
})

it('主页中的链接只定位已有分区或进入受角色保护的工作区', () => {
  const html = renderToStaticMarkup(createElement(Home))
  const links = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map(match => match[1])
  expect(links).toEqual(expect.arrayContaining(['/digital-employee', '/knowledge', '/todo', '/apps', '/assistants#channels']))
  for (const href of links) {
    if (href.startsWith('#')) {
      expect(html).toContain(`id="${href.slice(1)}"`)
      continue
    }
    const target = new URL(href, 'https://example.test')
    expect(target.origin).toBe('https://example.test')
    expect(isManagedPath(target.pathname)).toBe(true)
    expect(resolveAuthorizedLocation(target, 'admin').url).toBe('/admin/users')
    if (href !== '/') expect(resolveAuthorizedLocation(target, 'user').url).toBe(href)
  }
})
