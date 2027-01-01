import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { reportOffice, transcriptOffice } from './documents'
import { workbook } from './workbook'

async function files(blob: Blob) {
  const parts = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  return (name: string) => strFromU8(parts[name])
}

const sample = [
  '# 交付 <成果> & 统计', '', '3. 第三项', '   - 嵌套', '4. 第四项', '',
  '## 核对', '', '| 工号 | 数量（件） |', '|---|---|', '| 0007 | 15 |', '',
  '~~~smbot-chart', JSON.stringify({ version: 2, type: 'bar', title: '计划/实际', series: ['计划','实际'], unit: '件',
    points: [{ label: '一月', values: [12,10] }, { label: '二月', values: [18,19] }] }), '~~~', '',
  '~~~mermaid', 'invalid', '~~~', '结尾',
].join('\n')
const evidence = { version: 3, summary: '本轮用户输入', question: '保密原问题' }

describe('editable Office files', () => {
  it('writes a native DOCX with list restarts, editable tables, provenance and per-figure fallback', async () => {
    const parts = await files(await reportOffice('docx', '报告', sample, evidence))
    const main = parts('word/document.xml')
    expect(main).toContain('w:pStyle w:val="Heading1"')
    expect(main).toContain('第 3 版')
    expect(main).toContain('报告来源 · 本轮用户输入')
    expect(main).not.toMatch(/保密原问题|smbot-chart|<成果>|3\. 第三项/)
    expect(main.match(/<w:numPr>/g)).toHaveLength(3)
    expect(parts('word/numbering.xml')).toContain('<w:start w:val="3"')
    expect(main.match(/<w:tbl>/g)).toHaveLength(2)
    expect(main).toMatch(/0007.*计划（件）.*二月.*19.*流程图未能绘制.*invalid.*结尾/s)
    expect(parts('word/_rels/document.xml.rels')).not.toContain('External')
  })

  it('declares a grid column for every cell so readers can display the last column of two-column tables', async () => {
    const parts = await files(await reportOffice('docx', '报告', sample, evidence))
    const tables = Array.from(parts('word/document.xml').matchAll(/<w:tbl>(.*?)<\/w:tbl>/gs), m => m[1])
    expect(tables).toHaveLength(2)
    for (const table of tables) {
      const grid = table.match(/<w:tblGrid>(.*?)<\/w:tblGrid>/s)?.[1]
      const widths = Array.from(grid!.matchAll(/<w:gridCol w:w="(\d+)"\/>/g), m => m[1])
      for (const row of table.matchAll(/<w:tr>(.*?)<\/w:tr>/gs)) {
        expect(Array.from(row[1].matchAll(/<w:tcW w:w="(\d+)"/g), m => m[1])).toEqual(widths)
      }
    }
  })

  it('preserves wide tables including the key column, without treating chat text as package paths', async () => {
    const row = (prefix: string) => Array.from({ length: 15 }, (_, i) => prefix + i).join('|')
    const parts = await files(await transcriptOffice('docx', '会话', [{ text:'# 职员' },
      { text:['助手：', row('列'), Array(15).fill('---').join('|'), row('值'), '', '![图](https://invalid.test/remote)'].join('\n') }]))
    expect(parts('word/document.xml').match(/值0</g)).toHaveLength(2)
    expect(parts('word/document.xml')).toContain('值14')
    expect(parts('word/document.xml')).not.toContain('invalid.test')
  })

  it('splits raw data and complete chart matrices into sheets without prompts or formulas', async () => {
    const parts = await files(await reportOffice('xlsx', '报告', sample, evidence))
    expect(parts('xl/workbook.xml')).toMatch(/name="核对".*name="计划 实际"/)
    expect(parts('xl/worksheets/sheet1.xml')).toContain('0007')
    const chart = parts('xl/worksheets/sheet2.xml')
    expect(chart).toMatch(/计划（件）.*实际（件）.*一月.*<v>12<\/v>.*<v>10<\/v>.*二月.*<v>19<\/v>/)
    expect(chart).not.toContain(evidence.question)
    expect(parts('[Content_Types].xml')).toContain('spreadsheetml.sheet.main+xml')
  })

  it('distinguishes currency, percentages, calendar dates, invalid data and literal identifiers', async () => {
    const rows = [['工号','金额','占比','日期','备注','精度'],
      ['12345','¥1,234.50','12.50%','2024-02-29','=1+1','123456789.01234567'],
      ['00023','-2元','0%','1900-01-01','+cmd','1'], ['00005','—','待核','2026-02-29','@链接','-0.20']]
    const parts = await files(workbook([{ name:'核对',rows }]))
    const text = parts('xl/worksheets/sheet1.xml')
    expect(text).toMatch(/t="inlineStr".*>12345<.*<v>1234.5<\/v>.*<v>12.5E-2<\/v>.*<v>45351<\/v>/)
    expect(text).toMatch(/<v>-2<\/v>.*<v>0E-2<\/v>.*<v>1<\/v>/)
    expect(text).toContain('123456789.01234567')
    expect(text).toContain('2026-02-29')
    expect(text).toContain('=1+1')
    expect(text).not.toContain('<f>')
    expect(parts('xl/styles.xml')).toMatch(/元.*0.00%.*yyyy-mm-dd/)
  })

  it('retains chart categories as text and exports small measurements as numbers', async () => {
    const parts = await files(workbook([{ name:'测量', chartUnit:'秒', rows:[['类别','数值（秒）'], ['2026','1e-7']] }]))
    expect(parts('xl/worksheets/sheet1.xml')).toMatch(/t="inlineStr".*>2026<.*<v>1e-7<\/v>/)
  })

  it('handles repeated, forbidden and long sheet names, escaped text and non-ASCII symbols', async () => {
    const rows = [['说明'], ['\u0000<&>"😀_x0041_']]
    const parts = await files(workbook(['A?B','a*b', 'a'.repeat(30) + '😀', 'History'].map(name => ({ name, rows }))))
    expect(parts('xl/workbook.xml')).toMatch(/"A B".*"a b \(2\)".*"a{30}".*"History \(2\)"/)
    expect(parts('xl/worksheets/sheet1.xml')).toContain('�&lt;&amp;&gt;&quot;😀_x005F_x0041_')
  })

  it('rejects an empty report or oversized cell instead of issuing an incomplete workbook', async () => {
    await expect(reportOffice('xlsx','无表格','只有文字', evidence)).rejects.toThrow('没有可导出的')
    expect(() => workbook([{ name:'长单元格', rows:[['a'.repeat(32768)]] }])).toThrow('32767')
  })
})
