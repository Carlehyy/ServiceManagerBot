import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { QualityPanel, matchesQuality } from './Quality'
import type { SampleRow } from './shared'

it('separates diagnosis ratings from required indicator coverage and ignores unrated dimensions', () => {
  const sample: SampleRow = {
    key: 'seed',
    source: '数字员工',
    scene: '交付检查',
    at: 1,
    status: '已完成',
    checked: true,
    labelRevision: 'test',
    quality: {
      expected: '应告警',
      origin: '独立复核',
      at: 1,
      result: '一致',
      modelResult: '一致',
      judgment: '一致',
      missing: [],
      signals: ['耗时异常'],
    },
  }
  const second = {
    ...sample,
    key: 'different',
    quality: {
      ...sample.quality!,
      result: '漏报',
      missing: ['耗时异常'],
      audit: { cause: '有依据', advice: '需改进', test: '未评' } as const,
    },
  }
  const rows = [sample, second]
  expect(matchesQuality(second, '缺少必查线索')).toBe(true)
  expect(matchesQuality(second, '诊断需改进')).toBe(true)
  expect(matchesQuality(sample, '诊断需改进')).toBe(false)
  const html = renderToStaticMarkup(
    createElement(QualityPanel, { rows, filter: '全部案例', select: () => {} }),
  )
  expect(html).toContain('必查线索齐全 1 / 2')
  expect(html).toContain('原因依据通过 1 / 1')
  expect(html).toContain('建议可行性通过 0 / 1')
  expect(html).toContain('验证方法 · 未评')
})
