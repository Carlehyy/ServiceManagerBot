import { expect, it } from 'vitest'
import { cellText, serializeTable } from './table'
import { highlightCode } from '@/components/reui/code-block/code-block-highlight'

it('表格导出区分中文 CSV、Excel 粘贴与 Markdown，并阻止公式执行', () => {
  const rows = [['任务', '进度'], ['=SUM(1,2)', '-1.5'], ['+cmd\t"备注"', '@测试'], ['甲|乙', '两\n行']]
  expect(serializeTable(rows, 'tsv')).toBe("任务\t进度\r\n'=SUM(1,2)\t-1.5\r\n'+cmd \"备注\"\t'@测试\r\n甲|乙\t两 行")
  expect(serializeTable(rows, 'csv')).toBe("\ufeff\"任务\",\"进度\"\r\n\"'=SUM(1,2)\",\"-1.5\"\r\n\"'+cmd \"\"备注\"\"\",\"'@测试\"\r\n\"甲|乙\",\"两 行\"")
  expect(serializeTable(rows, 'markdown')).toContain('| --- | --- |')
  expect(serializeTable(rows, 'markdown')).toContain('| 甲\\|乙 | 两<br>行 |')
})

it('链接导出保留目标，非法地址只保留文字', () => {
  const link = { type: 'element', tagName: 'a', properties: { href: 'https://example.org' },
    children: [{ type: 'text', value: '说明' }] } as const
  const node = { ...link, children: [...link.children] }
  expect(cellText(node)).toBe('说明 (https://example.org)')
  expect(cellText(node, true)).toBe('[说明](https://example.org)')
  expect(cellText({ ...node, properties: { href: 'file:///tmp/private' } })).toBe('说明')
})

it('异步高亮实际产出明暗主题颜色并保留原文', async () => {
  const code = 'const result = 42'
  const [line] = await highlightCode(code, { language: 'ts' })
  expect(line!.text).toBe(code)
  expect(line!.tokens?.some(token => token.color && token.colorDark)).toBe(true)
})
