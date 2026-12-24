import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { sources } from './channelApi'

it('每种通道都有独立、可离线加载的本地标志', () => {
  const logos = Object.values(sources).map(source => source.logo)
  expect(new Set(logos).size).toBe(logos.length)
  for (const logo of logos) {
    expect(logo).toMatch(/^\/channel-logos\/[a-z]+\.(svg|png)$/)
    const data = readFileSync(new URL('../../../../public' + logo, import.meta.url))
    if (logo.endsWith('.png')) expect(data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    else expect(data.toString()).toMatch(/<svg\b[\s\S]+<\/svg>/)
  }
})
