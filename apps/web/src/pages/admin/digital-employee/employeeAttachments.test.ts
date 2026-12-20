import { expect, it } from 'vitest'
import { deliveredFiles, splitAttachments, withAttachments } from './employeeAttachments'

it('附件可独立发送、移除，普通正文不丢失', () => {
  const files = ['图片.png', '录音.wav', '录像.mp4'].map(name => '附件/11223344-abcd-abcd-abcd-123456789012/' + name)
  const text = '请总结\n附件（工作目录相对路径）：普通正文'
  expect(splitAttachments(withAttachments(text, files))).toEqual({ text, paths: files })
  expect(splitAttachments(withAttachments('', files).trim()).paths).toEqual(files)
  expect(withAttachments(text, [])).toBe(text)
})

it('文件交付只接受工作目录内的相对链接，拒绝越界和外链', () => {
  expect(deliveredFiles('[一](./资料/结果%20A.md) [二](资料/结果 A.md) [三](%2e%2e/x) [四](/etc/x) [五](https://example.org)')).toEqual(['资料/结果 A.md'])
})
