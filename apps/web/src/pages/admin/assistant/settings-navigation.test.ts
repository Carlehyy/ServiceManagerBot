import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { parseHashTab } from '@/hooks/use-hash-tabs'
import { SettingsNavigation, sectionIds } from './SettingsNavigation'
import { ChatSettings, GeneralSettings } from './Preferences'
import { settingsFor } from './settings'

const settings = settingsFor({
  assistantName: '助理', model: '', memories: [], skill: '', indexing: false, chatSummaries: false, chatReplies: false,
}, false)
const props = { settings, busy: false, setSettings: () => {} }

describe('超级助理分区设置', () => {
  it.each([['', '#general'], ['#unknown', '#general'], ['#memory', '#memory'], ['#results', '#results']])(
    '从 %s 进入时只选中对应的功能入口 %s', (hash, expected) => {
      const section = parseHashTab(hash, sectionIds, 'general')
      const html = renderToStaticMarkup(createElement(SettingsNavigation, { section }))
      const current = html.match(/<a [^>]*aria-current="location"[^>]*>/g)
      expect(current).toHaveLength(1)
      expect(current?.[0]).toContain('href="' + expected + '"')
    })

  it('没有模型时常规设置指向模型配置，私聊引导返回常规设置并禁用概括', () => {
    const general = renderToStaticMarkup(createElement(GeneralSettings, { ...props, models: [] }))
    expect(general).toContain('href="/models"')
    expect(general).not.toContain('chat-summaries')
    const chat = renderToStaticMarkup(createElement(ChatSettings, props))
    expect(chat).toContain('href="#general"')
    expect(chat).toMatch(/<button(?=[^>]*disabled)[^>]*id="chat-summaries"/)
    expect(chat).not.toContain('chat-replies')
  })

  it('即使还没保存，切换到私聊也按草稿中的模型和概括偏好显示拟回复开关', () => {
    const html = renderToStaticMarkup(createElement(ChatSettings, {
      ...props, settings: { ...settings, model: 'local', chatSummaries: true, chatReplies: true },
    }))
    expect(html).not.toContain('href="#general"')
    expect(html).toMatch(/<button(?=[^>]*aria-checked="true")[^>]*id="chat-replies"/)
    expect(html).not.toContain('assistant-name')
  })
})
