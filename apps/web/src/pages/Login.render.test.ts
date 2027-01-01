import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { LoginHeading } from '@/components/login-heading'
import { TeamName } from '@/lib/team-name'
import { Login } from './Login'
import { createMesh, rippleOffset } from './LoginMesh'

const render = (team: string) => renderToStaticMarkup(
  createElement(TeamName.Provider, { value: team }, createElement(Login, { onDone: vi.fn() })),
)

describe('团队登录入口', () => {
  it('切换团队只改变登录标题，平台介绍保持一致，名称按纯文本处理', () => {
    const html = render('研发 <A> & B')
    expect(html.match(/<aside.*?<\/aside>/s)?.[0]).toEqual(render('交付团队').match(/<aside.*?<\/aside>/s)?.[0])
    expect(html).toContain('企业智能协作平台')
    expect(html).toMatch(/<h1[^>]*>研发 &lt;A&gt; &amp; B<\/h1>/)
    expect(html).toContain('aria-label="展示数字员工" aria-pressed="true"')
    expect(html).toContain('aria-label="展示知识治理" aria-pressed="false"')
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1)
  })

  it('读取名称期间不显示其他团队，仍可填写账号和密码', () => {
    const html = render('')
    expect(html).not.toMatch(/<h1[^>]*>企业智能协作平台<\/h1>/)
    expect(html).toMatch(/autocomplete="username"/i)
    expect(html).toMatch(/autocomplete="current-password"/i)
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled/)
    expect(html.match(/<button[^>]*aria-label="显示密码"/g)).toHaveLength(1)
    expect(html).not.toContain('aria-label="隐藏密码"')
  })

  it('预览只显示草稿名，不会回退到当前团队', () => {
    const html = renderToStaticMarkup(createElement(TeamName.Provider, { value: '当前团队' },
      createElement(LoginHeading, { preview: '新团队' })))
    expect(html).toContain('新团队')
    expect(html).not.toContain('当前团队')
  })
})

describe('登录背景波纹', () => {
  it('静止时横竖线平直、等距，能铺满非整格宽高的区域', () => {
    const { lines } = createMesh(639, 721)
    for (const axis of ['x', 'y'] as const) {
      const positions = lines.filter(line => line.every(p => p[axis] === line[0][axis])).map(line => line[0][axis])
      expect(positions[0]).toBeLessThanOrEqual(0)
      expect(positions.at(-1)).toBeGreaterThanOrEqual((axis === 'x' ? 639 : 721) - 32)
      expect(new Set(positions.slice(1).map((v, i) => v - positions[i]))).toEqual(new Set([32]))
    }
  })

  it('先扰动鼠标附近的网线，再向外扩散，波峰逐渐减弱', () => {
    const near = rippleOffset(30, 200)
    expect(near).toBeGreaterThan(0)
    expect(rippleOffset(110, 200)).toBe(0)
    expect(rippleOffset(30, 450)).toBeLessThan(0)
    expect(rippleOffset(110, 450)).toBeGreaterThan(0)
    expect(rippleOffset(110, 450)).toBeLessThan(near)
  })

  it('鼠标停止后不留下偏移，远处的网线保持静止', () => {
    for (const distance of [0, 40, 150, 310, 500]) {
      expect(rippleOffset(distance, 1100)).toBe(0)
      expect(rippleOffset(distance, 3000)).toBe(0)
    }
    expect(rippleOffset(500, 600)).toBe(0)
  })
})
