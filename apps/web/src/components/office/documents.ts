import { chartTable, unitOf } from '@/components/ai-content/chartData'
import { plainRows, printBlocks, transcriptBlocks, type PrintBlock } from '@/pages/admin/digital-employee/employeePdfBlocks'
import { workbook, type Sheet } from './workbook'

export type OfficeFormat = 'docx' | 'xlsx'

export function dataSheets(blocks: Iterable<PrintBlock>) {
  const sheets: Sheet[] = []
  let heading = ''
  for (const block of blocks) {
    if (block.kind === 'heading') heading = block.text
    if (block.kind === 'speaker') heading = ''
    if (block.kind === 'table') sheets.push({ name: heading || '表格 ' + (sheets.length + 1), rows: plainRows(block.rows) })
    if (block.kind === 'chart') sheets.push({
      name: block.spec.title, rows: chartTable(block.spec), chartUnit: unitOf(block.spec),
    })
  }
  return sheets
}

async function documentFile(format: OfficeFormat, blocks: Iterable<PrintBlock>) {
  if (format === 'xlsx') return workbook(dataSheets(blocks))
  return (await import('./word')).word(blocks)
}

export function reportOffice(format: OfficeFormat, title: string, text: string,
  evidence: { version?: number; summary: string; question?: string }) {
  const blocks = printBlocks(text, evidence.question)
  if (blocks[0]?.kind !== 'heading') blocks.unshift({ kind: 'title', text: title })
  if (evidence.version) blocks.splice(1, 0, { kind: 'quote', text: '第 ' + evidence.version + ' 版' })
  if (evidence.summary) blocks.push({ kind: 'quote', text: '报告来源 · ' + evidence.summary })
  return documentFile(format, blocks)
}

export function transcriptOffice(format: OfficeFormat, title: string, entries: { text: string; question?: string }[]) {
  return documentFile(format, transcriptBlocks(title, entries))
}
