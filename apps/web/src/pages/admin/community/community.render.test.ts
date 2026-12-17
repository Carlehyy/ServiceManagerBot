import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommunityPage, TAB_PANEL_REVEAL } from './CommunityPage'

/** 开放社区标签页的静态渲染回归：标签顺序、默认标签、锚点深链与首载状态在 node 环境即可锁定。 */
describe('开放社区标签页', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** 传入 hash 时模拟地址栏带着该锚点进入页面。 */
  const html = (hash?: string) => {
    if (hash !== undefined) vi.stubGlobal('window', { location: { hash } })
    return renderToStaticMarkup(createElement(CommunityPage))
  }

  it('页内不重复页头（页面名在顶栏面包屑）：只有读屏用的隐藏标题，下面是两个标签，顺序固定，默认选中热点话题', () => {
    const out = html()
    expect(out).toContain('<h1 class="sr-only">开放社区</h1>')
    expect(out).not.toContain('text-lg font-semibold tracking-tight')
    expect(out.match(/role="tablist"/g)).toHaveLength(1)
    expect(out.match(/role="tab"/g)).toHaveLength(2)
    expect(out.match(/aria-selected="true"/g)).toHaveLength(1)
    expect(out.match(/aria-selected="false"/g)).toHaveLength(1)
    const labels = [...out.matchAll(/role="tab"[^>]*>(?:<svg[\s\S]*?<\/svg>)?(热点话题|优秀实践|意见反馈)<\/button>/g)]
    expect(labels.map(match => match[1])).toEqual(['热点话题', '优秀实践'])
  })

  it('两个标签的图标各用一种语义色（warning / success），按约定深浅色成对；未选中时略淡，选中后恢复', () => {
    const out = html()
    const tones: Record<string, string> = {
      热点话题: 'text-warning-foreground dark:text-warning',
      优秀实践: 'text-success-foreground dark:text-success',
    }
    for (const [label, tone] of Object.entries(tones)) {
      const pattern = new RegExp(`<svg[^>]*class="[^"]*opacity-70 group-data-\\[state=active\\]/trigger:opacity-100 ${tone.replaceAll('.', '\\.')}[^"]*"[\\s\\S]*?</svg>${label}`)
      expect(out).toMatch(pattern)
    }
  })

  it('首次进入不播动画：面板不带任何动画类，内容随页面入场一起出现', () => {
    const out = html('#feedback')
    expect(out).not.toMatch(/animate-in|slide-in|fade-in/)
  })

  it('切换标签时新面板淡入上浮（200ms 指数减速）；系统减少动效时去掉位移，只留 150ms 淡入', () => {
    // 动画类在第一次切换标签后才挂到面板上，静态渲染只渲染首次进入，所以这里直接核对类串本身。
    expect(TAB_PANEL_REVEAL).toBe(
      'data-active:animate-in data-active:fade-in-0 motion-safe:data-active:slide-in-from-bottom-2 '
      + 'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] transition-none motion-reduce:[animation-duration:150ms]!',
    )
  })

  it('只有当前标签的内容会渲染：默认是热点话题的首载骨架屏，另一个面板隐藏且为空', () => {
    const out = html()
    // 面板容器两个都在，未激活的由组件库隐藏；里面的内容只渲染当前标签这一份。
    expect(out.match(/role="tabpanel"/g)).toHaveLength(2)
    expect(out.match(/data-state="inactive"[^>]*role="tabpanel"[^>]*hidden=""[^>]*><\/div>/g)).toHaveLength(1)
    expect(out.match(/data-state="active"[^>]*role="tabpanel"[^>]*>/g)).toHaveLength(1)
    expect(out).not.toMatch(/data-state="active"[^>]*hidden/)
    expect(out).toContain('role="status"')
    expect(out).toContain('正在加载热点话题')
    expect(out).not.toContain('data-slot="empty"')
    expect(out).not.toContain('新功能尚未开放')
    expect(out).not.toContain('热点话题正在建设中')
    expect(out).not.toContain('优秀实践正在建设中')
    expect(out).not.toContain('意见反馈正在建设中')
    expect(out).not.toContain('animate-in fade-in-0')
  })

  it('地址栏锚点指向某个标签时选中它；意见反馈已改为账户菜单里的弹窗，旧 #feedback 深链回落到默认标签', () => {
    const hotTopics = html('#hot-topics')
    expect(hotTopics).toContain('正在加载热点话题')
    expect(hotTopics).not.toContain('data-slot="empty"')
    expect(hotTopics).toMatch(/data-state="active" id="[^"]*-trigger-hot-topics" data-slot="tabs-trigger"/)

    const best = html('#best-practices')
    expect(best).toContain('优秀实践正在建设中，上线后将在此提供。')
    expect(best.match(/data-slot="empty"/g)).toHaveLength(1)
    expect(best).toMatch(/data-state="active" id="[^"]*-trigger-best-practices" data-slot="tabs-trigger"/)

    // 意见反馈不再是页内标签：旧地址与未登记的锚点一样落到热点话题，页面不会渲染出第三个标签。
    const legacy = html('#feedback')
    expect(legacy).toContain('正在加载热点话题')
    expect(legacy).not.toContain('意见反馈')
    expect(legacy).not.toContain('data-slot="empty"')
    expect(legacy.match(/role="tab"/g)).toHaveLength(2)
  })

  it('锚点为空或不是登记过的标签时回落到热点话题', () => {
    for (const hash of ['', '#nonsense', '#schedule', '#feedback']) {
      const out = html(hash)
      expect(out).toContain('正在加载热点话题')
      expect(out).not.toContain('data-slot="empty"')
      expect(out).not.toContain('热点话题正在建设中')
    }
  })
})
