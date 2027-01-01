import { chartTable, type ChartSpec } from '@/components/ai-content/chartData'
import { plainRows, printBlocks } from '@/pages/admin/digital-employee/employeePdfBlocks'

export type Figure = {
  kind: '图表' | '表格'
  title: string
  section: string[]
  rows: string[][]
  chart?: ChartSpec
  source?: string
  diagram?: string
}

export function figures(text: string, question?: string) {
  // One malformed historical response must not hide the rest of the conversation.
  try { return extract(text, question) } catch { return [] }
}

function extract(text: string, question?: string) {
  const sections: string[] = []
  const figures: Figure[] = []
  if (!/smbot-chart|mermaid|\||<table\b/i.test(text)) return figures
  for (const block of printBlocks(text, question)) {
    if (block.kind === 'heading') {
      const index = (block.level ?? 1) - 1
      sections.length = index
      sections[index] = block.text
      continue
    }
    const section = sections.filter(Boolean)
    if (block.kind === 'table') {
      const rows = plainRows(block.rows)
      if (rows[0]?.length) figures.push({ kind: '表格', section, rows,
        title: section.at(-1) || rows[0].join(' · ').slice(0, 96) || '表格' })
    } else if (block.kind === 'chart') {
      figures.push({ kind: '图表', section, title: block.spec.title, chart: block.spec,
        rows: chartTable(block.spec), source: block.source })
    } else if (block.kind === 'mermaid') {
      figures.push({ kind: '图表', section, title: section.at(-1) || '流程图', diagram: block.text, rows: [] })
    }
  }
  return figures
}
