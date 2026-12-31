import { expect, it } from 'vitest'
import { selectPages } from './documentSelection'

const pages = ['first', 'second', ' ', 'last']
it('selects just the requested, readable pages in document order', () => {
  expect(selectPages('4, 1–2，2', pages)).toEqual([
    { page: 1, text: 'first' }, { page: 2, text: 'second' }, { page: 4, text: 'last' },
  ])
})
it.each(['', '2,', '0', '2-1', '1-3', '5', '1.2', '2,3', '1-999999999999'])(
  'requires a complete, readable range for %s', input => expect(selectPages(input, pages)).toEqual([]),
)
