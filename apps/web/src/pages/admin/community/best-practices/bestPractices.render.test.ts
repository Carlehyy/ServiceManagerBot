import { createElement as h, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CaseArticle, Materials } from './CaseArticle'
import { PracticeUploads } from './PracticeUploads'
import { blankExtras, type PostView } from './postsApi'
import { PostBody } from './PostBody'
import { CONFIRM_DELETE, CONFIRM_OFFLINE, PostConfirmDialog } from './PostConfirmDialog'
import { POST_CONTENT_CLASS, POST_EDITOR_CLASS, POST_MEDIA_CLASS } from './postContentStyle'
import { ownerNotice, PostDetail } from './PostDetail'
import { Creation, SavedCase } from './PersonalPractice'
import { PostListPanel } from './PostListPanel'

vi.mock('sonner', () => ({ toast: Object.assign(() => {}, { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }))

const ID = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'
const media = (ext: string) => `/api/community/media/3f/${ID}.${ext}`
const html = (element: ReactElement) => renderToStaticMarkup(element)
const body = (doc: unknown) => html(h(PostBody, { doc }))

describe('帖子正文的只读渲染', () => {
  it('每一种内容都渲染出来，结构与作者写的一致', () => {
    const t = (text: string, marks?: unknown) => ({ type: 'text', text, ...(marks ? { marks } : {}) })
    const para = (...content: unknown[]) => ({ type: 'paragraph', content })
    const item = (...blocks: unknown[]) => ({ type: 'listItem', content: blocks })
    const out = body({ type: 'doc', content: [
      { type: 'heading', attrs: { level: 2 }, content: [t('背景')] },
      { type: 'heading', attrs: { level: 3 }, content: [t('做法')] },
      para(
        t('普通', [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com/a' } }]),
        { type: 'hardBreak' },
        t('代码', [{ type: 'code' }]),
        t('删除', [{ type: 'strike' }]),
        t('斜', [{ type: 'italic' }]),
        t('线', [{ type: 'underline' }]),
      ),
      { type: 'blockquote', content: [para(t('引用'))] },
      { type: 'bulletList', content: [item(para(t('项')))] },
      { type: 'orderedList', attrs: { start: 3 }, content: [item(para(t('第三项')))] },
      { type: 'codeBlock', content: [t('const a = 1\nconst b = 2')] },
      { type: 'horizontalRule' },
      { type: 'image', attrs: { src: media('png'), alt: '拓扑图' } },
      { type: 'audio', attrs: { src: media('mp3') } },
      { type: 'video', attrs: { src: media('webm') } },
    ] })
    expect(out).toContain('<h2>背景</h2><h3>做法</h3>')
    // 样式数组里第一个是最外层（与编辑器一致）：这里加粗包着链接；链接一律在新标签页打开。
    expect(out).toContain('<strong><a href="https://example.com/a" target="_blank" rel="noopener noreferrer">普通</a></strong><br/>')
    expect(out).toContain('<code>代码</code><s>删除</s><em>斜</em><u>线</u>')
    expect(out).toContain('<blockquote><p>引用</p></blockquote>')
    expect(out).toContain('<ul><li><p>项</p></li></ul>')
    expect(out).toContain('<ol start="3">')
    expect(out).toContain('<pre><code>const a = 1\nconst b = 2</code></pre>')
    expect(out).toContain(`<img src="${media('png')}" alt="拓扑图" loading="lazy" decoding="async"/>`)
    expect(out).toContain(`aria-label="在新标签页查看拓扑图"`)
    expect(out).toContain(`<audio src="${media('mp3')}" controls="" preload="metadata"></audio>`)
    // 属性名在 HTML 里不分大小写。
    expect(out.toLowerCase()).toContain(`<video src="${media('webm')}" controls="" preload="metadata" playsinline=""></video>`)
  })

  it('正文里的文字不当 HTML 渲染：标签与实体原样显示成文字', () => {
    const out = body({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '<b>不是加粗</b>&amp;' }] }] })
    expect(out).toContain('&lt;b&gt;不是加粗&lt;/b&gt;&amp;amp;')
    expect(out).not.toContain('<b>不是加粗</b>')
  })

  it('不是 http / https 的地址不渲染成链接（文字与其它样式保留）；不是平台内媒体的地址不渲染', () => {
    const out = body({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: '脚本', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }, { type: 'bold' }] },
        { type: 'text', text: '数据', marks: [{ type: 'link', attrs: { href: 'data:text/html,<script>' } }] },
        { type: 'text', text: '带账号', marks: [{ type: 'link', attrs: { href: 'https://u:p@example.com/' } }] },
      ] },
      { type: 'image', attrs: { src: 'https://evil.example/track.png' } },
      { type: 'image', attrs: { src: 'data:image/svg+xml,<svg onload=alert(1)>' } },
      { type: 'video', attrs: { src: `/api/community/media/aa/${ID}.webm` } },
      { type: 'audio', attrs: { src: `/api/community/media/3f/${ID}.exe` } },
    ] })
    expect(out).not.toContain('<a ')
    expect(out).toContain('<strong>脚本</strong>数据带账号')
    expect(out).not.toContain('<img')
    expect(out).not.toContain('<video')
    expect(out).not.toContain('<audio')
    expect(out).not.toContain('evil.example')
    expect(out).not.toContain('<svg')
  })

  it('结构不对的数据直接跳过，不报错：节点不是对象、类型不认识、内容不是数组', () => {
    for (const bad of [undefined, null, 42, 'x', {}, { type: 'doc' }, { type: 'doc', content: 'x' }, { type: 'doc', content: [null, 7, { type: 'table' }] }]) {
      expect(() => body(bad)).not.toThrow()
    }
    // 段落的内容不是数组时渲染成空段落；不认识的节点整块跳过。
    const out = body({ type: 'doc', content: [null, { type: 'paragraph', content: 'x' }, { type: 'mention', attrs: { label: '@某人' } }] })
    expect(out).toContain('<p></p>')
    expect(out).not.toContain('@某人')
  })

  it('作者的工作副本里还带着上传占位时，阅读视图提示发布前要处理', () => {
    expect(body({ type: 'doc', content: [{ type: 'uploadPlaceholder', attrs: { kind: 'video', name: 'a.mp4' } }] })).toContain('这里有一项视频没有上传完成')
  })
})

describe('正文排版', () => {
  it('阅读与编辑共用同一份正文排版；只用语义令牌，正文 16px，不写深色覆盖与调色板色号', () => {
    expect(POST_MEDIA_CLASS).toContain('text-base leading-7')
    expect(POST_EDITOR_CLASS).toContain('text-base leading-7')
    for (const classText of [POST_MEDIA_CLASS, POST_EDITOR_CLASS]) {
      expect(classText).not.toMatch(/dark:/)
      expect(classText).not.toMatch(/\b(?:bg|text|border|ring)-(?:red|zinc|gray|slate)-\d/)
      expect(classText).not.toMatch(/#[0-9a-f]{3,8}\b/)
      expect(classText).not.toContain('transition-all')
    }
    // 图片不撑破页面。
    expect(POST_MEDIA_CLASS).toContain('[&_img]:max-w-full')
    expect(POST_EDITOR_CLASS).toContain('[&_.post-media_img]:max-w-full')
    expect(POST_EDITOR_CLASS).toContain('[&_.post-upload-fill]:bg-primary')
    // 链接用正文色加下划线：品牌红当文字在深色下实测只有 3.7:1，正文要 4.5:1。
    expect(POST_CONTENT_CLASS).toContain('[&_a]:underline')
    expect(POST_CONTENT_CLASS).not.toContain('[&_a]:text-primary')
  })
})

describe('作者看自己的帖子时的说明', () => {
  it('按状态说明读者能不能看到', () => {
    expect(ownerNotice({ status: 'draft', hasUnpublishedChanges: false })).toContain('只有你自己能看到')
    expect(ownerNotice({ status: 'unpublished', hasUnpublishedChanges: false })).toContain('已下线')
    expect(ownerNotice({ status: 'published', hasUnpublishedChanges: true })).toContain('上一次发布的版本')
    expect(ownerNotice({ status: 'published', hasUnpublishedChanges: false })).toContain('所有同事都能看到')
  })
})

describe('阅读页与列表的首载', () => {
  it('阅读页先出骨架屏，带返回入口；数据到了再渲染', () => {
    const out = html(h(PostDetail, { id: ID }))
    expect(out).toContain('正在加载帖子')
    expect(out).toContain('href="#best-practices"')
    expect(out).toContain('返回列表')
    expect(out).toContain('data-slot="skeleton"')
    expect(out).not.toContain('data-slot="card"')
  })

  it.each([
    ['mine', '我的创作', 'mine'],
    ['saved', '我的收藏', 'saved'],
    ['savedFiles', '我的收藏', 'saved/materials'],
    ['materials', '实用资料', 'materials'],
  ] as const)('从 %s 进入详情，加载时只提供对应的返回入口', (source, text, path) => {
    const out = html(h(PostDetail, { id: ID, source }))
    expect(out).toContain('href="#best-practices/' + path + '"')
    expect(out).toContain('aria-label="返回' + text + '"')
    expect(out).not.toMatch(/复制链接|写评论|编辑|继续写/)
  })

  it('加载时保留排序、搜索、场景与视图切换，不重复社区标签和页面操作', () => {
    const all = html(h(PostListPanel, { scope: 'all' }))
    expect(all).not.toContain('<h1')
    expect(all).toContain('aria-label="双列图文"')
    expect(all).toContain('aria-label="实践排序"')
    expect(all).toContain('aria-label="业务场景"')
    expect(all).toContain('aria-label="搜索帖子"')
    expect(all).not.toContain('aria-label="帖子范围"')
    expect(all).toContain('href="#best-practices/weekly"')
    expect(all).toContain('正在加载帖子')
    expect(all).not.toContain('data-slot="empty"')

    const mine = html(h(PostListPanel, { scope: 'mine' }))
    expect(mine).toContain('data-slot="frame-panel-title">我的创作<')
    expect(mine).toContain('草稿只有你自己能看到')
  })
})

describe('确认弹窗', () => {
  it('没有请求时不渲染内容；下线与删除的文案只描述后果', () => {
    const closed = html(h(PostConfirmDialog, { request: null, busy: false, error: '', onOpenChange: () => {}, onConfirm: async () => {} }))
    expect(closed).not.toContain('下线这篇帖子')
    expect(CONFIRM_OFFLINE('我的做法')).toMatchObject({
      tone: 'default', icon: 'offline', title: '下线这篇帖子？', confirm: '下线',
      description: '下线后其他同事就看不到「我的做法」了，内容会保留在你的帖子里，随时可以重新发布。',
    })
    expect(CONFIRM_DELETE('我的做法')).toMatchObject({ tone: 'destructive', icon: 'delete', title: '删除这篇帖子？', confirm: '删除' })
    expect(CONFIRM_DELETE('我的做法').description).toContain('无法恢复')
  })
})

describe('阅读和预览共用案例内容', () => {
  it('摘要与标题按文本展示，正文保留富文本，空附件不占分区', () => {
    const extras = { ...blankExtras(true), topic: '项目协作', summary: '<b>先核对</b>', cover: 0 }
    const out = html(h(CaseArticle, {
      title: '<交接>', extras,
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '复查', marks: [{ type: 'bold' }] }] }] },
    }))
    expect(out).toContain('&lt;交接&gt;')
    expect(out).toContain('&lt;b&gt;先核对&lt;/b&gt;')
    expect(out).toContain('项目协作')
    expect(out).toContain('本周话题')
    expect(out).toContain('<strong>复查</strong>')
    expect(html(h(Materials, { files: [] }))).toBe('')
    expect(html(h(Materials, {}))).toBe('')
  })

  it('长文件名完整保留，阅读和预览可以下载，移除仅在编辑时可用', () => {
    const name = '值班交接记录与故障复查明细（项目协作组）.csv'
    const attachments = [{ id: ID, size: 310, name }]
    const reader = html(h(Materials, { files: attachments }))
    expect(reader).toContain(`href="${media('bin')}"`)
    expect(reader).toContain(`download="${name}"`)
    expect(reader).not.toContain('移除 ')
    const writer = html(h(PracticeUploads, {
      value: { ...blankExtras(), attachments }, disabled: false, onPending: vi.fn(), set: vi.fn(),
    }))
    expect(writer).toContain(`aria-label="移除 ${name}"`)
    expect(writer).not.toContain('download=')
  })
})

describe('个人案例的状态与可用操作', () => {
  const post: PostView = {
    id: ID, title: '交接记录', author: { displayName: '同事' }, summary: '交接说明',
    mediaCounts: { image: 0, audio: 0, video: 0 }, createdAt: '', updatedAt: '', publishedAt: null,
    status: 'published', hasUnpublishedChanges: false,
  }
  const creation = (status: PostView['status'], dirty = false) => html(h(Creation, {
    post: { ...post, status, hasUnpublishedChanges: dirty },
    busy: false, locked: false, onAct: vi.fn(), returnFocusTo: () => null,
  }))

  it('草稿与下线案例进入编辑，发布版打开详情；未发布的修改需进编辑页核对', () => {
    const draft = creation('draft')
    expect(draft).toContain('继续写')
    expect(draft).toContain('发布</button>')
    expect(draft).not.toContain('下线</button>')
    expect(draft).not.toContain(`href="#best-practices/post/${ID}"`)
    const offline = creation('unpublished')
    expect(offline).toContain('重新发布</button>')
    expect(offline).toContain(`href="#best-practices/post/${ID}/edit"`)
    expect(offline).not.toContain('继续写')
    const live = creation('published')
    expect(live).toContain(`href="#best-practices/post/${ID}"`)
    expect(live).toContain('下线</button>')
    expect(live).not.toContain('有修改未发布')
    const changed = creation('published', true)
    expect(changed).toContain('已发布')
    expect(changed).toContain('有修改未发布')
    expect(changed).not.toContain('发布</button>')
  })

  it('收藏只提供公开版入口、附件与互动，不显示作者的编辑操作', () => {
    const saved = html(h(SavedCase, { post: {
      ...post, extras: { ...blankExtras(), attachments: [{ name: '复查.csv', id: ID, size: 100 }] },
      social: { likes: 0, comments: 0, saved: true, liked: false },
    }, onChange: vi.fn() }))
    expect(saved).toContain('取消收藏')
    expect(saved).toContain('1 份附件')
    expect(saved).toContain('阅读')
    expect(saved).not.toContain('/edit')
    expect(saved).not.toContain('下线')
  })
})
