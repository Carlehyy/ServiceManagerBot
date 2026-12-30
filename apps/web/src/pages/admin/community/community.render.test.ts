import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PostEditorPage } from './best-practices/PostEditorPage'
import { CommunityPage, TAB_PANEL_REVEAL } from './CommunityPage'

// 编辑器需要真实浏览器才建得起来，静态渲染里换成空壳；这里只核对地址与视图的对应关系。
vi.mock('@tiptap/react', () => ({
  useEditor: () => null,
  useEditorState: ({ selector }: { selector: (props: { editor: null }) => unknown }) => selector({ editor: null }),
  EditorContent: () => null,
}))
// sonner 与消息提示在静态渲染里用不到。
vi.mock('sonner', () => ({ toast: Object.assign(() => {}, { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }))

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
    const labels = [...out.matchAll(/<button[^>]*aria-label="(热点话题|优秀实践|意见反馈)"[^>]*>/g)]
    expect(labels.map(match => match[1])).toEqual(['热点话题', '优秀实践'])
  })

  it('两个标签的图标各用一种语义色（warning / success），按约定深浅色成对；未选中时略淡，选中后恢复', () => {
    const out = html()
    const tones: Record<string, string> = {
      热点话题: 'text-warning-foreground dark:text-warning',
      优秀实践: 'text-success-foreground dark:text-success',
    }
    for (const [label, tone] of Object.entries(tones)) {
      const pattern = new RegExp(`<svg[^>]*class="[^"]*opacity-70 group-data-\\[state=active\\]/trigger:opacity-100 ${tone.replaceAll('.', '\\.')}[^"]*"[\\s\\S]*?</svg><span[^>]*>${label}`)
      expect(out).toMatch(pattern)
    }
  })

  it('首次进入不播动画：面板不带任何动画类，内容随页面入场一起出现', () => {
    const out = html('#feedback')
    expect(out).not.toMatch(/animate-in|slide-in|fade-in/)
  })

  it('切换标签时只淡入，不移动内容；系统减少动效时缩短到 150ms', () => {
    // 动画类在第一次切换标签后才挂到面板上，静态渲染只渲染首次进入，所以这里直接核对类串本身。
    expect(TAB_PANEL_REVEAL).toBe(
      'data-active:animate-in data-active:fade-in-0 '
      + 'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] transition-none motion-reduce:[animation-duration:150ms]!',
    )
  })

  it('只有当前标签的内容会渲染：默认是热点话题的首载骨架屏，另一个面板隐藏且为空', () => {
    const out = html()
    // 面板容器两个都在，未激活的由组件库隐藏；里面的内容只渲染当前标签这一份。
    expect(out.match(/role="tabpanel"[^>]*id="[^"]*-content-(hot-topics|best-practices)"/g)).toHaveLength(2)
    expect(out.match(/data-state="inactive"[^>]*role="tabpanel"[^>]*hidden=""[^>]*><\/div>/g)).toHaveLength(1)
    expect(out.match(/data-state="active"[^>]*role="tabpanel"[^>]*id="[^"]*-content-hot-topics"[^>]*>/g)).toHaveLength(1)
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
    expect(best).toContain('正在加载帖子')
    expect(best.match(/<h1\b/g)).toHaveLength(1)
    expect(best).not.toContain('>优秀实践</h1>')
    expect(best).toContain('aria-label="帖子范围"')
    expect(best).toContain('href="#best-practices/saved"')
    expect(best).toContain('href="#best-practices/mine"')
    expect(best).toContain('href="#best-practices/new"')
    expect(best).toContain('分享案例')
    expect(best).toContain('搜索案例、作者或附件')
    expect(best).not.toContain('正在建设中')
    expect(best).not.toContain('data-slot="empty"')
    expect(best).toMatch(/data-state="active" id="[^"]*-trigger-best-practices" data-slot="tabs-trigger"/)

    // 意见反馈不再是页内标签：旧地址与未登记的锚点一样落到热点话题，页面不会渲染出第三个标签。
    const legacy = html('#feedback')
    expect(legacy).toContain('正在加载热点话题')
    expect(legacy).not.toContain('意见反馈')
    expect(legacy).not.toContain('data-slot="empty"')
    expect(legacy.match(/role="tab"/g)).toHaveLength(2)
  })

  it('优秀实践的页内子地址仍然选中这个标签，并显示对应的视图：可以刷新、分享、前进后退', () => {
    const POST = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'
    const selected = /data-state="active" id="[^"]*-trigger-best-practices" data-slot="tabs-trigger"/
    const mine = html('#best-practices/mine')
    expect(mine).toMatch(selected)
    expect(mine).toContain('data-slot="frame-panel-title">我的创作<')
    expect(mine).toContain('href="#best-practices"')
    const saved = html('#best-practices/saved')
    expect(saved).toContain('aria-label="收藏类型"')
    expect(saved).toContain('aria-label="收藏的案例"')
    const files = html('#best-practices/saved/materials')
    expect(files).toContain('aria-label="收藏的资料"')
    expect(files).toContain('搜索资料')
    expect(files).not.toContain('资料排序')
    expect(saved).toContain('href="#best-practices/mine"')

    const reader = html(`#best-practices/post/${POST}`)
    expect(reader).toMatch(selected)
    expect(reader).not.toContain('aria-label="帖子范围"')
    expect(reader).toContain('正在加载帖子')
    const tabs = reader.indexOf('aria-label="开放社区模块"')
    const actions = reader.indexOf('aria-label="案例操作"')
    expect(actions).toBeGreaterThan(tabs)
    expect(actions).toBeLessThan(reader.indexOf('正在加载帖子'))
    expect(reader).not.toContain('max-w-[68rem]')

    const editor = html(`#best-practices/post/${POST}/edit`)
    expect(editor).toMatch(selected)
    expect(editor).not.toContain('aria-label="帖子范围"')
    expect(editor).toContain('正在加载帖子')

    // 写错了的地址（不是帖子 ID、不认识的子路径）落到帖子列表，不是空白页。
    expect(html('#best-practices/post/not-an-id')).toContain('分享案例')
    expect(html('#best-practices/nonsense')).toContain('分享案例')
  })

  it('进入阅读、撰写、编辑及周话题分享时保持社区标签的宽度和外层对齐', () => {
    const header = (hash: string) => html(hash).split('aria-label="开放社区模块"')[0]
      .match(/class="[^"]*"/g)?.filter(c => c.includes('@container/community') || c.includes('group/tabs-list'))
    const home = header('#best-practices')
    expect(home).toHaveLength(2)
    for (const route of ['new', 'weekly', 'post/3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e', 'post/3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e/edit'])
      expect(header('#best-practices/' + route)).toEqual(home)
  })

  it('分享与周话题使用同一行操作，保存和预览都有独立可访问名称，发布靠右', () => {
    for (const suffix of ['new', 'weekly']) {
      const output = html('#best-practices/' + suffix)
      expect(output).toContain('aria-label="编辑操作"')
      expect(output).not.toContain('basis-full')
      const editor = renderToStaticMarkup(createElement(PostEditorPage, { postId: null, weekly: suffix === 'weekly' }))
      expect(editor).toContain('aria-label="保存草稿"')
      expect(editor).toContain('aria-label="预览"')
      expect(editor.indexOf('aria-label="发布"')).toBeGreaterThan(editor.indexOf('aria-label="预览"'))
    }
  })

  it('各列表固定三个导航入口与分享按钮，访问资料库时保留返回全部实践的入口', () => {
    for (const suffix of ['', '/saved', '/saved/materials', '/mine', '/materials']) {
      const out=html('#best-practices'+suffix)
      const nav=out.match(/<nav aria-label="帖子范围"[^>]*>(.*?)<\/nav>/)?.[1] ?? ''
      expect([...nav.matchAll(/aria-label="([^"]+)"/g)].map(m=>m[1])).toEqual(['全部实践','我的收藏','我的创作','分享案例'])
      if(suffix==='/materials')expect(out).toContain('搜索资料')
      else expect(nav.match(/aria-current="page"/g)).toHaveLength(1)
    }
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
