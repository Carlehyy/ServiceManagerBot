import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { parseHashTab } from '@/hooks/use-hash-tabs'
import { SettingsNavigation, sectionIds } from './SettingsNavigation'
import { GeneralSettings } from './GeneralSettings'
import { ChatSettings } from './Preferences'
import { settingsFor } from './settings'

const settings = settingsFor({
  assistantName: '助理', model: '', memories: [], skill: '', indexing: false, chatSummaries: false, chatReplies: false,
}, false)
const props = { settings, readOnly: false, onConfigure: () => {}, busy: false, setSettings: () => {} }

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

  it('标记改过的分区，切换分区后标记仍然可见', () => {
    const nav = renderToStaticMarkup(createElement(SettingsNavigation, { section: 'skill', dirty: ['general', 'chat'] }))
    expect(nav.match(/aria-label="未保存"/g)).toHaveLength(2)
    expect(nav).toMatch(/常规设置<span [^>]*aria-label="未保存"/)
    expect(nav).not.toMatch(/个人技能<span/)
  })

  it('无模型时保留改名和临时只读预览，单模型时隐藏备用选择', () => {
    const options = { ...props, settings: { ...settings, assistantName: '  ', readOnly: true } }
    const empty = renderToStaticMarkup(createElement(GeneralSettings, { ...options, models: [] }))
    expect(empty).toContain('<bdi>超级助理</bdi>')
    expect(empty).toContain('保存后开启')
    expect(empty).toMatch(/<button(?=[^>]*disabled)[^>]*id="assistant-model"/)
    const model = { id: 'x', label: '模型', preferred: true }
    const render = (ids: string[]) => renderToStaticMarkup(createElement(GeneralSettings, {
      ...options, models: ids.map(id => ({ ...model, id })),
    }))
    expect(render(['x'])).not.toContain('assistant-fallback')
    expect(render(['x', 'y'])).toContain('请重新选择并保存')
    expect(render(['x', 'y'])).toMatch(/<button(?=[^>]*disabled)[^>]*id="assistant-fallback"/)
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
