import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { FeedbackAdminPage, FeedbackDetailBody } from './FeedbackAdminPage'
import type { AdminFeedbackView } from '@/lib/feedbackApi'

/**
 * 用户反馈管理员页的静态渲染回归：首屏骨架、筛选入口与详情正文。
 * Radix Dialog / Select 的内容在 Portal 里、只有打开时才挂载，静态渲染不输出，弹窗内的规则由 lib/feedback.test.ts 覆盖。
 */
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/feedbackApi', () => ({
  feedbackErrorMessage: (_error: unknown, fallback: string) => fallback,
  feedbackImageUrl: (id: string, index: number) => `/api/feedback/${id}/images/${index}`,
  listAdminFeedback: vi.fn(() => new Promise(() => {})),
  setFeedbackStatus: vi.fn(() => Promise.resolve({ ok: true })),
}))

const count = (html: string, text: string) => html.split(text).length - 1
const base: AdminFeedbackView = {
  id: '6f1d4c38-5c0e-4a4f-9a48-2f0b1f7c9a10',
  category: 'issue',
  description: '点击提交后页面白屏。\n刷新后恢复，截图见附件。',
  status: 'pending',
  createdAt: '2026-12-17T03:04:05.678Z',
  updatedAt: '2026-12-17T03:04:05.678Z',
  resolvedAt: null,
  images: [{ index: 0, mime: 'image/png', size: 2048 }],
  user: { username: 'wx100001', displayName: '张三' },
}

describe('用户反馈管理员页', () => {
  it('首屏给出页面标题、列表区块、筛选入口与加载态，弹窗内容不渲染', () => {
    const html = renderToStaticMarkup(createElement(FeedbackAdminPage))
    expect(html).toContain('用户反馈')
    expect(html).toContain('反馈列表')
    expect(html).toContain('按处理状态与类型筛选')
    expect(html).toContain('data-slot="frame"')
    expect(html).toContain('正在加载用户反馈')
    expect(count(html, 'data-slot="skeleton"')).toBe(5)
    // 两个筛选器与刷新按钮都在首屏；筛选项文案在 Portal 里，静态渲染只有触发器上的无障碍标签。
    expect(html).toContain('处理状态')
    expect(html).toContain('反馈类型')
    // 首屏就在请求中，刷新按钮跟着显示「刷新中」并禁用。
    expect(html).toContain('>刷新中</button>')
    expect(html).toContain('清除筛选')
    expect(html).not.toContain('反馈详情')
  })

  it('详情正文：提交人、类型与状态徽章、完整描述（保留换行）与可点击的截图', () => {
    const html = renderToStaticMarkup(createElement(FeedbackDetailBody, { item: base }))
    expect(html).toContain('张三')
    expect(html).toContain('wx100001')
    expect(html).toContain('问题')
    expect(html).toContain('待处理')
    expect(html).toContain('问题描述')
    expect(html).toContain('点击提交后页面白屏。\n刷新后恢复，截图见附件。')
    expect(html).toContain('whitespace-pre-wrap')
    expect(html).toContain('截图（1）')
    expect(html).toContain('aria-label="查看第 1 张截图"')
    expect(html).toContain('background-image:url(/api/feedback/6f1d4c38-5c0e-4a4f-9a48-2f0b1f7c9a10/images/0)')
    // 待处理没有处理时间。
    expect(html).not.toContain('处理时间')
  })

  it('已处理的反馈显示已处理徽章与处理时间；没有截图时给出一句说明', () => {
    const html = renderToStaticMarkup(createElement(FeedbackDetailBody, {
      item: { ...base, status: 'resolved', resolvedAt: '2026-12-18T06:00:00.000Z', images: [], user: { username: 'wx100002', displayName: null } },
    }))
    expect(html).toContain('已处理')
    expect(html).not.toContain('待处理')
    expect(html).toContain('处理时间')
    expect(html).toContain('这条反馈没有截图。')
    // 没有显示名时回退工号。
    expect(html).toContain('wx100002')
    expect(html).not.toContain('aria-label="查看第 1 张截图"')
  })
})
