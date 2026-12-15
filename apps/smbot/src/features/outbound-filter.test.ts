import { describe, expect, it } from 'vitest'
import { PATH_PLACEHOLDER, sanitizeOutbound } from './outbound-filter.js'

describe('出站路径脱敏正则复用', () => {
  it('相同 roots 重复调用结果一致，并处理正则特殊字符', () => {
    const root = '/opt/[bot](v1)/project+src'
    const input = '文件位于 /opt/[bot](v1)/project+src/lib/a.ts'
    const first = sanitizeOutbound(input, { roots: [root] })
    const second = sanitizeOutbound(input, { roots: [root] })
    expect(first).toEqual(second)
    expect(first.text).toContain(PATH_PLACEHOLDER)
    expect(first.text).not.toContain('project+src/lib')
  })

  it('不同 roots 不串缓存，也不会误伤其他路径', () => {
    const rootA = '/srv/project.a/internal'
    const rootB = '/var/other[2]/internal'
    expect(sanitizeOutbound('路径 /srv/project.a/internal/a.txt', { roots: [rootA] }).text).toContain(PATH_PLACEHOLDER)
    const other = sanitizeOutbound('路径 /srv/project.a/internal/a.txt', { roots: [rootB] }).text
    expect(other).toContain('/srv/project.a/internal/a.txt')
    expect(sanitizeOutbound('路径 /var/other[2]/internal/b.txt', { roots: [rootB] }).text).toContain(PATH_PLACEHOLDER)
  })
})
