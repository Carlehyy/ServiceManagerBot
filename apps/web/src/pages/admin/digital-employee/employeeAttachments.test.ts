import { expect, it } from 'vitest'
import { externalLocation, deliveredFiles, splitAttachments, withAttachments } from './employeeAttachments'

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

it('代码示例和提示词占位符不产生附件按钮', () => {
  expect(deliveredFiles('~~~md\n[示例](test.pdf)\n~~~\n[下载文件](相对路径) [下载](结果.pdf)')).toEqual(['结果.pdf'])
})

it('有卡片才缩短确认的绝对路径，保留目录外路径和正文示例', async () => {
  const { displayDeliveryText } = await import('./employeeAttachments')
  const paths = ['每周工作计划.docx']
  expect(displayDeliveryText('已制作。 C:\\项目\\每周工作计划.docx', 'C:\\项目', paths)).toBe('已制作。 每周工作计划.docx')
  expect(displayDeliveryText('已生成 /work/每周工作计划.docx。\n/else/report.docx', '/work', paths)).toBe('已生成 每周工作计划.docx。\n/else/report.docx')
  const example = '~~~\n/work/每周工作计划.docx\n~~~'
  expect(displayDeliveryText(example,'/work', paths)).toBe(example)
  expect(displayDeliveryText('/work/每周工作计划.docx','/work', [])).toBe('/work/每周工作计划.docx')
})

it('跨目录原件的下载和定位使用同一绝对目录，保留盘符根', () => {
  expect(externalLocation('/资料/每周 计划.docx')).toEqual({directory:'/资料',name:'每周 计划.docx'})
  expect(externalLocation('D:/计划.xlsx')).toEqual({directory:'D:\\',name:'计划.xlsx'})
  expect(externalLocation('D:/资料/日报.txt')).toEqual({directory:'D:\\资料',name:'日报.txt'})
  expect(externalLocation('资料/日报.txt')).toBeUndefined()
})
