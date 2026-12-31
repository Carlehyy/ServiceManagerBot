import { expect, it } from 'vitest'
import { pastedFiles } from './AssistantFiles'

const office = 'application/vnd.openxmlformats-officedocument.'
it.each([
  ['wordprocessingml.document', 'docx'],
  ['spreadsheetml.sheet', 'xlsx'],
  ['presentationml.presentation', 'pptx'],
])('recovers the clipboard name for %s, retaining the payload and avoiding collisions', async (suffix, ext) => {
  const type = office + suffix
  const item = new File(['payload'], 'clipboard.' + type.split('/')[1], { type, lastModified: 12345 })
  const existing = [{ name: 'CLIPBOARD.' + ext, size: 1, id: 'existing' }]
  const files = pastedFiles([item, item], existing)
  expect(files.map(f => f.name)).toEqual(['clipboard-2.' + ext, 'clipboard-3.' + ext])
  expect(files[0]).toMatchObject({ type, lastModified: 12345 })
  expect(await files[0]!.text()).toBe('payload')
})

it('leaves real names and unexpected suffixes untouched and numbers repeat PDFs', () => {
  const type = office + 'wordprocessingml.document'
  const items = ['report.docx', 'report.exe', 'clipboard.vnd.openxmlformats-officedocument.spreadsheetml.sheet']
    .map(name => new File([], name, { type }))
  const pdf = new File([], 'clipboard.pdf', { type: 'application/pdf' })
  const files = pastedFiles([...items, pdf, pdf], [])
  items.forEach((file, i) => expect(files[i]).toBe(file))
  expect(files.slice(-2).map(f => f.name)).toEqual(['clipboard.pdf', 'clipboard-2.pdf'])
})
