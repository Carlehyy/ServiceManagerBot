import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { HotTopicsList } from './HotTopicsList'
import { HotTopicsEmpty, HotTopicsError, HotTopicsSkeleton } from './HotTopicsStates'
import type { HotTopicItem, HotTopicsResult } from './hotTopicsApi'
import { HOT_TOPICS_REVEAL } from './hotTopicsMotion'

const referenceNow = new Date()
const today = new Date(referenceNow.getFullYear(), referenceNow.getMonth(), referenceNow.getDate())
const yesterday = new Date(today)
yesterday.setDate(today.getDate() - 1)

function atLocalTime(day: Date, hour: number, minute: number): string {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).toISOString()
}

function localDay(day: Date): string {
  const month = String(day.getMonth() + 1).padStart(2, '0')
  const date = String(day.getDate()).padStart(2, '0')
  return `${String(day.getFullYear()).padStart(4, '0')}-${month}-${date}`
}

function localDayLabel(day: Date): string {
  const monthDay = `${day.getMonth() + 1}月${day.getDate()}日`
  return day.getFullYear() === referenceNow.getFullYear()
    ? monthDay
    : `${String(day.getFullYear()).padStart(4, '0')}年${monthDay}`
}

function openingTags(html: string, tag: string): string[] {
  return html.match(new RegExp(`<${tag}\\b[^>]*>`, 'g')) ?? []
}

function headings(html: string): string[] {
  return html.match(/<h2\b[^>]*>[\s\S]*?<\/h2>/g) ?? []
}

function timelineGroups(html: string): string[] {
  return html.match(/<div class="flex min-w-0 flex-col gap-3">[\s\S]*?<ol\b[^>]*>[\s\S]*?<\/ol><\/div>/g) ?? []
}

function listItems(html: string): string[] {
  return html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) ?? []
}

function textContent(html: string): string {
  return html.replace(/<[^>]*>/g, '')
}

function expectSmallCard(listItem: string): void {
  const cards = openingTags(listItem, 'div').filter(tag => tag.includes('data-slot="card"'))
  expect(cards).toHaveLength(1)
  expect(cards[0]).toContain('data-size="sm"')
}

const item: HotTopicItem = {
  id: 'topic-1',
  url: 'https://community.example.com/topics/topic-1',
  originalUrl: 'https://original.example.com/stories/story-1',
  sourceName: '社区日报',
  publishedAt: atLocalTime(yesterday, 16, 0),
  discoveredAt: atLocalTime(today, 9, 5),
  score: 92.5,
  title: '服务管理助手发布新版热点话题功能',
  summary: '摘要第一行介绍本次更新，摘要第二行补充适用范围',
  selected: true,
  category: '产品动态',
  attribution: {
    name: '原始作者',
    url: 'https://author.example.com/profile',
  },
}

function result(overrides: Partial<HotTopicsResult> = {}): HotTopicsResult {
  return {
    ok: true,
    page: 1,
    pageSize: 20,
    total: 2000,
    totalExact: true,
    pageCount: 100,
    stale: false,
    fetchedAt: atLocalTime(today, 9, 5),
    items: [item],
    ...overrides,
  }
}

function list(
  resultValue = result(),
  loading = false,
  refreshing = false,
  reveal = { key: 1, animate: true },
  requestedPage = resultValue.page,
) {
  return renderToStaticMarkup(createElement(HotTopicsList, {
    result: resultValue,
    page: requestedPage,
    pageSize: resultValue.pageSize,
    loading,
    refreshing,
    reveal,
    onPageChange: () => {},
    onPageSizeChange: () => {},
  }))
}

describe('热点话题展示组件', () => {
  it('时间轴卡片展示字段、有效收录时间、中性徽章和唯一标题外链', () => {
    const html = list()
    const groups = timelineGroups(html)
    expect(groups).toHaveLength(1)
    const entries = listItems(groups[0])
    expect(entries).toHaveLength(1)
    const card = entries[0]
    expectSmallCard(card)

    for (const text of ['社区日报', 'AI 评分', '92.5', item.title, item.summary!, '精选', '产品动态']) {
      expect(card).toContain(text)
    }
    const heading = headings(groups[0])[0]
    expect(heading).toContain('tabindex="-1"')
    const headingTimes = openingTags(heading, 'time')
    expect(headingTimes).toHaveLength(1)
    expect(headingTimes[0]).toContain(`dateTime="${localDay(today)}"`)
    expect(textContent(heading)).toBe(localDayLabel(today))

    const cardTimes = openingTags(card, 'time')
    // 桌面端时间轴与窄屏卡片首行各有一份，CSS 响应式隐藏其中一份。
    expect(cardTimes).toHaveLength(2)
    for (const time of cardTimes) expect(time).toContain(`dateTime="${item.discoveredAt}"`)
    expect(card).toContain('>09:05</time>')
    expect(card).not.toContain(`dateTime="${item.publishedAt}"`)
    expect(card).not.toContain('>16:00</time>')

    const links = openingTags(card, 'a')
    expect(links).toHaveLength(1)
    const link = links[0]
    expect(link).toContain('href="https://community.example.com/topics/topic-1"')
    expect(link).toContain('target="_blank"')
    expect(link).toContain('rel="noopener noreferrer"')
    expect(link).toContain('line-clamp-2')
    expect(link).toContain('text-base')
    expect(link).toContain('font-medium')
    expect(link).toContain('after:absolute')
    expect(link).toContain('after:inset-0')
    expect(link).toContain('hover:text-primary')
    expect(link).toContain('hover:underline')
    expect(link).toContain('focus-visible:outline-ring')
    expect(card).toContain(`${item.title}<span class="sr-only">（在新标签页打开）</span>`)

    const paragraphs = openingTags(card, 'p')
    expect(paragraphs).toHaveLength(1)
    expect(paragraphs[0]).toContain('line-clamp-2')
    expect(paragraphs[0]).toContain('text-sm')
    expect(card).toContain(item.summary!)
    expect(card).not.toContain('line-clamp-3')

    const badges = card.match(/<span[^>]*data-slot="badge"[^>]*>/g) ?? []
    expect(badges).toHaveLength(2)
    for (const badge of badges) {
      expect(badge).toContain('border-border')
      expect(badge).toContain('bg-transparent')
    }
    expect(card.indexOf('精选')).toBeLessThan(card.indexOf('产品动态'))
    expect(card).not.toContain(item.originalUrl!)
    expect(card).not.toContain(item.attribution!.name)
    expect(card).not.toContain(item.attribution!.url)
    expect(html.match(/animate-in/g)).toHaveLength(1)
  })

  it('按本地日期跨天分组，保持上游顺序，并在每个日期标题后紧跟有序列表', () => {
    const previous: HotTopicItem = {
      ...item,
      id: 'topic-previous',
      url: 'https://community.example.com/topics/topic-previous',
      title: '前一天深夜的话题',
      publishedAt: null,
      discoveredAt: atLocalTime(yesterday, 23, 59),
    }
    const midnight: HotTopicItem = {
      ...item,
      id: 'topic-midnight',
      url: 'https://community.example.com/topics/topic-midnight',
      title: '当天零点的话题',
      publishedAt: null,
      discoveredAt: atLocalTime(today, 0, 0),
    }
    const html = list(result({ items: [item, previous, midnight] }))
    const groups = timelineGroups(html)
    expect(groups).toHaveLength(2)

    const groupHeadings = groups.map(group => headings(group)[0])
    expect(groupHeadings.map(textContent)).toEqual([localDayLabel(today), localDayLabel(yesterday)])
    for (const [index, day] of [today, yesterday].entries()) {
      const times = openingTags(groupHeadings[index], 'time')
      expect(times).toHaveLength(1)
      expect(times[0]).toContain(`dateTime="${localDay(day)}"`)
    }

    const todayEntries = listItems(groups[0])
    const yesterdayEntries = listItems(groups[1])
    expect(todayEntries).toHaveLength(2)
    expect(yesterdayEntries).toHaveLength(1)
    expect(todayEntries[0]).toContain(item.title)
    expect(todayEntries[0]).toContain('>09:05</time>')
    expect(todayEntries[1]).toContain(midnight.title)
    expect(todayEntries[1]).toContain('>00:00</time>')
    expect(yesterdayEntries[0]).toContain(previous.title)
    expect(yesterdayEntries[0]).toContain('>23:59</time>')
    for (const entry of [...todayEntries, ...yesterdayEntries]) expectSmallCard(entry)
  })

  it('无效或缺失的两项时间归入日期未知分组，卡片使用占位符且不生成时间日期属性', () => {
    const invalid: HotTopicItem = {
      ...item,
      id: 'topic-invalid',
      url: 'https://community.example.com/topics/topic-invalid',
      title: '无效时间的话题',
      discoveredAt: '无法解析',
      publishedAt: '仍然不是日期',
    }
    const missing: HotTopicItem = {
      ...item,
      id: 'topic-missing',
      url: 'https://community.example.com/topics/topic-missing',
      title: '缺失时间的话题',
      discoveredAt: null,
      publishedAt: null,
    }
    const html = list(result({ items: [invalid, item, missing] }))
    const groups = timelineGroups(html)
    expect(groups).toHaveLength(2)

    const unknownHeading = headings(groups[1])[0]
    expect(textContent(unknownHeading)).toBe('日期未知')
    expect(unknownHeading).not.toContain('dateTime=')
    const unknownEntries = listItems(groups[1])
    expect(unknownEntries).toHaveLength(2)
    expect(unknownEntries[0]).toContain(invalid.title)
    expect(unknownEntries[1]).toContain(missing.title)
    for (const entry of unknownEntries) {
      expectSmallCard(entry)
      expect(entry).toContain('>—<')
      expect(entry).not.toContain('dateTime=')
    }
    expect(unknownEntries[0]).not.toContain('无法解析')
    expect(unknownEntries[0]).not.toContain('仍然不是日期')
    expect(textContent(headings(groups[0])[0])).toBe(localDayLabel(today))
  })

  it('无摘要且不精选、无分类时不渲染摘要行和徽章行', () => {
    const html = list(result({ items: [{ ...item, summary: null, selected: false, category: null }] }))
    const card = listItems(html)[0]
    expect(card).toBeDefined()
    expectSmallCard(card)
    expect(card).toContain(item.title)
    expect(card).not.toContain('<p')
    expect(card).not.toContain('data-slot="badge"')
  })

  it('页脚提供准确分页信息、每页条数与另起一行的缓存数据说明', () => {
    const html = list(result({ stale: true }))
    expect(html).toContain('data-slot="data-grid-pagination"')
    expect(html).toContain('第 1 / 100 页，共 2000 条')
    expect(html).toContain('</p><p>显示的是上次取到的数据</p>')
    expect(html).toContain('每页条数')
    expect(html).toContain('上一页')
    expect(html).toContain('下一页')
    expect(html).toContain('aria-label="热点话题分页"')
  })

  it('总数为估算值时页脚不展示估计条数，分页只开放到下一页这一前沿', () => {
    const html = list(result({ totalExact: false }))
    expect(html).toContain('第 1 页，更早的内容翻页时加载')
    expect(html).not.toContain('共 2000 条')
    expect(html).not.toContain('aria-label="转到第 100 页"')
    expect(html).toContain('aria-label="转到第 2 页"')
    expect(html).toContain('第 1 条起')
  })

  it('空页保留分页与返回路径，文案区分整站无内容与本页无内容', () => {
    const emptySite = list(result({ items: [], total: 0, pageCount: 1 }))
    expect(emptySite).toContain('暂无热点话题')
    expect(emptySite).toContain('还没有可展示的社区动态，请稍后再来查看')
    const emptyPage = list(result({ items: [], total: 40, pageCount: 2, page: 2 }), false, false, { key: 2, animate: true }, 2)
    expect(emptyPage).toContain('本页暂无内容')
    expect(emptyPage).toContain('可以翻回上一页或稍后重试')
    expect(emptyPage).toContain('data-slot="data-grid-pagination"')
    expect(emptyPage).toContain('上一页')
  })

  it('翻页时保留旧时间轴与分页，标记忙碌并让旧内容变淡；分页高亮跟随请求页且不换成骨架', () => {
    const html = list(result(), true, true, { key: 1, animate: true }, 2)
    expect(html).toContain(item.title)
    expect(html).toContain('aria-busy="true"')
    const faded = html.match(/<[a-z][^>]*class="[^"]*\bopacity-60\b[^"]*"[^>]*>/i)?.[0]
    expect(faded).toBeDefined()
    expect(faded).toContain('transition-opacity')
    expect(faded).toContain('duration-150')
    expect(html).toContain('data-slot="data-grid-pagination"')
    expect(html).toContain('aria-label="转到第 2 页" aria-current="page"')
    expect(html).toContain('aria-label="转到第 100 页"')
    expect(html).not.toContain('data-slot="skeleton"')
  })

  it('画面已是新页时不因加载标志未复位而变淡', () => {
    expect(list(result(), true, false)).not.toContain('opacity-60')
  })

  it('第一次到达不重复淡入，交给标签面板的揭示动效；之后每次到达淡入一次', () => {
    const first = list(result(), false, false, { key: 1, animate: false })
    expect(first).not.toContain('animate-in')
    expect(first).toContain(item.title)
    const later = list(result(), false, false, { key: 2, animate: true })
    expect(later.match(/animate-in/g)).toHaveLength(1)
  })

  it('首次加载骨架只作装饰，包含五张与动态条目同款的小卡片', () => {
    const html = renderToStaticMarkup(createElement(HotTopicsSkeleton))
    expect(html).toContain('aria-hidden="true"')
    // 加载中的读屏播报由面板里常驻的状态文案负责，骨架自己不带状态角色。
    expect(html).not.toContain('role="status"')
    expect(html).not.toContain('正在加载热点话题')
    const cards = openingTags(html, 'div').filter(tag => tag.includes('data-slot="card"'))
    expect(cards).toHaveLength(5)
    for (const card of cards) expect(card).toContain('data-size="sm"')
    expect(html).toContain('data-slot="skeleton"')
  })

  it('错误态用固定短标题加说明行，长文案不会被标题的单行截断吃掉，并提供中文重试按钮', () => {
    const message = '热点话题暂时取不到，请稍后重试'
    const html = renderToStaticMarkup(createElement(HotTopicsError, { message, onRetry: () => {} }))
    expect(html).toContain('role="alert"')
    const title = openingTags(html, 'div').find(tag => tag.includes('data-slot="alert-title"'))
    expect(title).toBeDefined()
    expect(title).toContain('line-clamp-1')
    expect(html).toContain('热点话题加载失败')
    expect(openingTags(html, 'div').some(tag => tag.includes('data-slot="alert-description"'))).toBe(true)
    expect(html).toContain(message)
    expect(html).toContain('data-variant="outline"')
    expect(html).toContain('data-size="sm"')
    expect(html).toContain('type="button"')
    expect(html).toContain('重试')
    // 重试期间提示保持挂载：按钮禁用并带加载指示，焦点不丢。
    const pending = renderToStaticMarkup(createElement(HotTopicsError, { message, onRetry: () => {}, pending: true }))
    expect(pending).toMatch(/<button[^>]*\bdisabled\b/)
    expect(pending).toContain('重试')
  })

  it('空态只有一句标题和一行说明，不放多余操作', () => {
    const html = renderToStaticMarkup(createElement(HotTopicsEmpty))
    expect(html).toContain('data-slot="empty"')
    expect(html).toContain('暂无热点话题')
    expect(html).toContain('还没有可展示的社区动态，请稍后再来查看')
    expect(html).not.toContain('<button')
  })

  it('数据揭示只淡入 200ms，减少动效时为 150ms，不带逐项位移', () => {
    const classes = HOT_TOPICS_REVEAL.split(/\s+/)
    expect(classes).toHaveLength(6)
    expect(classes).toEqual(expect.arrayContaining([
      'animate-in',
      'fade-in-0',
      'duration-200',
      'ease-[cubic-bezier(0.22,1,0.36,1)]',
      'transition-none',
      'motion-reduce:[animation-duration:150ms]!',
    ]))
    expect(HOT_TOPICS_REVEAL).not.toContain('slide')
  })
})
