import { analyze, decimal, missingUnitLabel, type Field } from '@/components/ai-content/tableAnalysis'
import { ExportError } from './exportError'
import { officePackage, rel, xml } from './package'

export type Sheet = { name: string; rows: string[][]; chartUnit?: string }
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

function column(index: number) {
  let name = ''
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + (n - 1) % 26) + name
  return name
}

function sheetName(input: string, used: Set<string>) {
  const base = input.replace(/[\x00-\x1f\\/:?*[\]]/g, ' ').trim().replace(/^'+|'+$/g, '') || '数据'
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? '' : ' (' + i + ')'
    const name = base.slice(0, 31 - suffix.length).replace(/[\ud800-\udbff]$/, '').replace(/'+$/, '') + suffix
    const key = name.toUpperCase()
    if (!used.has(key)) { used.add(key); return name }
  }
}

function formats() {
  const codes = new Map<string, number>()
  return {
    style(code: string) {
      if (!codes.has(code)) codes.set(code, codes.size + 2)
      return codes.get(code)!
    },
    stylesheet() {
      const definitions = Array.from(codes, ([code, index]) =>
        '<numFmt numFmtId="' + (index + 162) + '" formatCode="' + xml(code) + '"/>')
      const styles = Array.from(codes.values(), index =>
        '<xf numFmtId="' + (index + 162) + '" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>')
      return '<styleSheet xmlns="' + ns + '">' +
        (codes.size ? '<numFmts count="' + codes.size + '">' + definitions.join('') + '</numFmts>' : '') +
        '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FF125563"/><bgColor indexed="64"/></patternFill></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="' + (codes.size + 2) + '">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
        styles.join('') + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
    },
  }
}

function numberCell(field: Field, value: bigint | undefined, raw: string, chartUnit?: string) {
  // Validated chart data may use scientific notation outside the table parser's fixed-point range.
  if (chartUnit !== undefined && field.index > 0 && value === undefined && raw === String(Number(raw)) && Number.isFinite(Number(raw))) {
    const n = Number(raw) / (chartUnit === '%' ? 100 : 1)
    if (Math.abs(n) >= 2.2250738585072014e-308 && Number(n.toPrecision(15)) === n)
      return { text: String(n), code: chartUnit === '%' ? '0.00E+00%' : 'General' }
  }
  if (value === undefined) return
  if (field.kind === 'date') {
    // Excel's 1900 calendar includes a fictional 29 February at serial 60.
    const day = Number(value) / 86400000 + 25569
    if (day > 1) return { text: String(day < 61 ? day - 1 : day), code: 'yyyy-mm-dd' }
    return
  }
  const text = decimal(value)
  if (text.replace(/[-.]/g, '').replace(/^0+/, '').length > 15) return
  const percent = field.unit === '%'
  const precision = raw.match(/\.(\d+)/)?.[1].length ?? 0
  const suffix = missingUnitLabel(field)
  const code = '#,##0' + (precision ? '.' + '0'.repeat(precision) : '') +
    (percent ? '%' : suffix ? '"' + suffix + '"' : '')
  // Scale the decimal by moving the point, not by dividing a JS float.
  return { text: percent ? text + 'E-2' : text, code }
}

function sheetXml({ rows, chartUnit }: Sheet, styles: ReturnType<typeof formats>) {
  if (!rows.length || rows.length > 1048576 || rows.some(row => row.length > 16384))
    throw new ExportError('行列数超出 Excel 范围，请拆分数据后重试')
  const { fields, data } = analyze(rows, chartUnit)
  if (!fields.length) throw new ExportError('表格中没有可导出的列')
  const widths = fields.map(() => 14)
  const body = rows.map((row, i) => {
    const cells = row.map((raw, j) => {
      if (raw.length > 32767) throw new ExportError('单元格超过 Excel 的 32767 字符限制，请缩短后重试')
      widths[j] = Math.min(54, Math.max(widths[j], raw.replace(/[^\x00-\xff]/g, 'XX').length + 5))
      const ref = column(j) + (i + 1)
      const value = data[i - 1]?.values[j]
      const number = i > 0 && numberCell(fields[j], value, raw, chartUnit)
      if (number) return '<c r="' + ref + '" s="' + styles.style(number.code) + '"><v>' + number.text + '</v></c>'
      // Inline strings never execute as formulas. Escape literal OOXML escape sequences too.
      const text = xml(raw.replace(/_x[\da-f]{4}_/gi, m => '_x005F_' + m.slice(1)))
      return '<c r="' + ref + '" t="inlineStr" s="' + (i ? 0 : 1) + '"><is><t xml:space="preserve">' + text + '</t></is></c>'
    }).join('')
    return '<row r="' + (i + 1) + '"' + (i ? '' : ' ht="25" customHeight="1"') + '>' + cells + '</row>'
  }).join('')
  const range = 'A1:' + column(fields.length - 1) + rows.length
  const cols = widths.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>')
  return '<worksheet xmlns="' + ns + '"><dimension ref="' + range + '"/>' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="18"/><cols>' + cols.join('') + '</cols><sheetData>' + body + '</sheetData>' +
    '<autoFilter ref="' + range + '"/></worksheet>'
}

export function workbook(sheets: Sheet[]) {
  if (!sheets.length) throw new ExportError('没有可导出的表格或图表数据')
  const pkg = officePackage('xl')
  const used = new Set(['HISTORY'])
  const styles = formats()
  const entries = sheets.map((sheet, i) => {
    const id = pkg.add('worksheets/sheet' + (i + 1) + '.xml', 'worksheet', sheetXml(sheet, styles))
    const name = sheetName(sheet.name, used)
    return '<sheet name="' + xml(name) + '" sheetId="' + (i + 1) + '" r:id="' + id + '"/>'
  })
  pkg.add('styles.xml', 'styles', styles.stylesheet())
  return pkg.finish('<workbook xmlns="' + ns + '" xmlns:r="' + rel + '"><bookViews><workbookView/></bookViews><sheets>' +
    entries.join('') + '</sheets></workbook>')
}
