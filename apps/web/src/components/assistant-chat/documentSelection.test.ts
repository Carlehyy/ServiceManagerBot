import { expect, it } from 'vitest'
import { selectPages, autoSelection, followImages, pictureCount } from './documentSelection'

const pages = ['first', 'second', ' ', 'last']
it('selects just the requested, readable pages in document order', () => {
  expect(selectPages('4, 1–2，2', pages)).toEqual([
    { page: 1, text: 'first' }, { page: 2, text: 'second' }, { page: 4, text: 'last' },
  ])
})
it.each(['', '2,', '0', '2-1', '1-3', '5', '1.2', '2,3', '1-999999999999'])(
  'requires a complete, readable range for %s', input => expect(selectPages(input, pages)).toEqual([]),
)

it('keeps scanned pages and diagrams, never silently dropping oversized ranges or failures', () => {
  const mixed = { texts: ['数字', '', '图例'], pictures: [2, 3], failed: [] }
  const selection = autoSelection('pdf', mixed)
  expect(selection.pages).toEqual([
    { page: 1, text: '数字' }, { page: 2, text: '', visual: true }, { page: 3, text: '图例', visual: true },
  ])
  expect(pictureCount([selection, { id: 'png', visual: true }])).toBe(3)
  expect(selectPages('2', mixed.texts, mixed.pictures)).toEqual([selection.pages![1]])
  expect(autoSelection('pdf', { ...mixed, failed: [3] }).problem).toBeTruthy()
  expect(autoSelection('pdf', { texts: ['图'.repeat(23000)], pictures: [], failed: [] }).problem).toBeTruthy()
  expect(autoSelection('pdf', { texts: Array(9).fill(''), pictures: [1,2,3,4,5,6,7,8,9], failed: [] }).problem).toBeTruthy()
})
it('reuses just the referenced visuals, gated by question and selected model', () => {
  const prior = { model: 'A', revision: 2, sources: [{ id: 'a' }, { id: 'b', page: 2 }, { id: 'b', page: 5 }] }
  expect(followImages('右下角写了什么？', prior, 'A', 2)).toEqual([
    { id: 'a', visual: true }, { id: 'b', pages: [{ page: 2, text: '', visual: true }, { page: 5, text: '', visual: true }] },
  ])
  for (const t of ['今天天气如何？', '创建项目：图片修订', '不用再看扫描件了', '']) expect(followImages(t, prior, 'A', 2)).toEqual([])
  expect(followImages('原图', prior, 'B', 2)).toEqual([])
  expect(followImages('原图', prior, 'A', 3)).toEqual([])
  expect(followImages('原图', undefined, 'A', 2)).toEqual([])
})
