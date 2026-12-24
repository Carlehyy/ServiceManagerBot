import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MapForm } from './TeamMapPage'
import type { TeamMap } from '../../../../../smbot/src/admin/team-contract'

const render = (map: TeamMap | null) => renderToStaticMarkup(createElement(MapForm, {
  saved: { name: '测试团队', revision: 1, map }, busy: false, conflict: false, save: vi.fn(), setError: vi.fn(),
}))

describe('管理员作战地图', () => {
  it('操作和搜索在前，当前发布的分区和可点击条目直接显示在页面内', () => {
    const html = render([{ id: 'area', label: '业务分区', modules: [{
      id: 'onboarding', label: '入职', note: '', tiles: [
        { id: 'manual', label: '操作手册', description: '查看手册', links: [], keepDetails: false },
      ],
    }] }])
    const section = html.indexOf('业务分区')
    for (const action of ['下载模板', '上传文件', '导出当前地图', '下载内置地图', '搜索条目或介绍']) {
      expect(html.indexOf(action)).toBeGreaterThan(-1)
      expect(html.indexOf(action)).toBeLessThan(section)
    }
    expect(html).toContain('aria-label="操作手册" aria-haspopup="dialog"')
    expect(html).not.toContain('查看地图')
    expect(html).not.toContain('岗位使命')
  })

  it('没有自定义版本时，直接展示所有内置条目', () => {
    const html = render(null)
    expect(html).toContain('岗位使命')
    expect(html.match(/<button [^>]*id="current:[^"]+"/g)).toHaveLength(66)
    expect(html).toContain('aria-labelledby="current:overview-title"')
    expect(html).toContain('id="current:overview-title"')
    expect(html).not.toContain('下载内置地图')
  })
})
