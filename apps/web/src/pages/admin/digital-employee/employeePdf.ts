import { PDFDocument, PageSizes, type PDFPage } from 'pdf-lib'
import { chartTable, unitOf } from '@/components/ai-content/chartData'
import { printBlocks, type Paragraph, type PrintBlock } from './employeePdfBlocks'
import { plots } from './employeePdfChart'
import { figures } from './employeePdfFigures'
import { tableSections, type Section } from './employeePdfTable'
import { accent, hairline, ink, pale, secondary, typesetter, type Typesetter } from './employeePdfText'

type PdfEntry = { text: string; question?: string }
type Evidence = { version?: number; question?: string; summary: string }
type Chart = Extract<PrintBlock, { kind: 'chart' }>

const [paper, height] = PageSizes.A4
const left = 48, right = paper - left, width = right - left
const top = height - 65, bottom = 60

export function transcriptPdf(title: string, blocks: PdfEntry[]) {
  return createPdf(title, blocks, false)
}

export function reportPdf(title: string, markdown: string, evidence?: Evidence) {
  return createPdf(title, [{ text: markdown, question: evidence?.question }], true, evidence)
}

async function createPdf(title: string, blocks: PdfEntry[], report: boolean, evidence?: Evidence) {
  const pdf = await PDFDocument.create()
  pdf.setTitle(title)
  const picture = figures(pdf)
  const type = await typesetter(pdf, picture)
  const sections: Section[] = []
  const charts: Chart[] = []

  async function paragraph({ kind, text, runs, level, depth }: Paragraph, newPage = false) {
    const heading = kind === 'heading'
    const lead = heading || kind === 'title' || kind === 'speaker'
    const size = heading ? (level === 1 ? 21 : level === 2 ? 16 : 13)
      : kind === 'title' ? 21 : kind === 'text' ? 11 : 10
    const color = kind === 'quote' ? secondary : (heading && level !== 1 || kind === 'speaker') ? accent : ink
    const inset = Math.min(depth ?? 0, 6) * 13
    const pad = kind === 'code' || kind === 'quote' ? 9 : 0
    const lines = await type.wrap(runs ?? text, size, width - inset - pad * 2)
    for (const [i, line] of lines.entries()) {
      const before = !i && lead ? 10 : 0
      const after = i === lines.length - 1 ? 6 : 0
      sections.push({
        height: before + line.height + after, keepNext: lead, newPage: !i && newPage,
        heading: !i && (kind === 'title' || (heading && (level ?? 1) <= 3)) ? text : undefined,
        async draw(page, y) {
          if (kind === 'speaker' && !i) rule(page, y - 3)
          if (pad) page.drawRectangle({
            x: left + inset, y: y - line.height, width: kind === 'quote' ? 2 : width - inset,
            height: line.height, color: kind === 'quote' ? hairline : pale,
          })
          await type.write(page, line, left + inset + pad, y - before, size, color)
        },
      })
    }
  }

  const caption = (chart: Chart, index: number) => '图 ' + String(index + 1).padStart(2, '0') + '    ' + chart.spec.title
  async function render(block: PrintBlock) {
    if (block.kind === 'table') {
      for (const row of await tableSections(block.rows, left, width, type)) sections.push(row)
    } else if (block.kind === 'chart') {
      const index = charts.push(block) - 1
      const unit = unitOf(block.spec)
      const panels = plots(block.spec, left, width, type)
      for (const [i, panel] of panels.entries()) {
        const part = panels.length > 1 ? '    (' + (i + 1) + '/' + panels.length + ')' : ''
        const lines = await type.wrap(caption(block, index) + part, 13, width)
        const note = block.source + (unit ? '    ·    单位 ' + unit : '')
        sections.push({
          heading: i === 0 ? caption(block, index) : undefined,
          height: 45 + panel.height + lines.reduce((sum, l) => sum + l.height, 0),
          async draw(page, y) {
            y -= 8
            for (const line of lines) {
              await type.write(page, line, left, y, 13, accent)
              y -= line.height
            }
            await type.put(page, note, left, y - 12, 9, secondary)
            await panel.draw(page, y - 25)
          },
        })
      }
    } else if (block.kind === 'math' || block.kind === 'mermaid') {
      const result = await picture(block.kind, block.text, width)
      if (result) sections.push({
        height: result.height + 18,
        async draw(page, y) {
          page.drawImage(result.image, { x: left + (width - result.width) / 2,
            y: y - result.height - 7, width: result.width, height: result.height })
        },
      })
      else await paragraph({ kind: 'code', text: (block.kind === 'math' ? '公式' : '流程图') + '未能绘制，保留原文\n' + block.text })
    } else await paragraph(block)
  }

  if (report) {
    for (const block of printBlocks(blocks[0].text, blocks[0].question)) await render(block)
    if (evidence?.summary) await paragraph({ kind: 'quote', text: '报告来源 · ' + evidence.summary })
  } else {
    await paragraph({ kind: 'title', text: blocks[0]?.text.replace(/^# /, '') || title })
    for (const { text, question } of blocks.slice(1)) {
      const split = text.indexOf('\n')
      if (split >= 0) await paragraph({ kind: 'speaker', text: text.slice(0, split) })
      for (const block of printBlocks(text.slice(split + 1), question)) await render(block)
    }
  }
  if (charts.length) {
    const long = charts.length > 1 || sections.reduce((n, s) => n + s.height, 0) > top - bottom
    await paragraph({ kind: 'heading', level: 2, text: '数据附录' }, long)
    for (const [i, chart] of charts.entries()) {
      await paragraph({ kind: 'heading', level: 4, text: caption(chart, i) })
      sections.push(...await tableSections(chartTable(chart.spec), left, width, type))
    }
  }
  const label = report ? (evidence?.version ? '报告    /    第 ' + evidence.version + ' 版' : '报告') : '会话记录'
  await paginate(pdf, type, sections, title, label)
  return new Blob([new Uint8Array(await pdf.save())], { type: 'application/pdf' })
}

function rule(page: PDFPage, y: number) {
  page.drawLine({ start: { x: left, y }, end: { x: right, y }, color: hairline, thickness: 0.65 })
}

async function paginate(pdf: PDFDocument, type: Typesetter, sections: Section[], title: string, label: string) {
  const entries: { heading: string; page: PDFPage; number: number; y: number }[] = []
  let page = pdf.addPage(PageSizes.A4), y = top
  for (const [i, section] of sections.entries()) {
    // Measure through adjacent headings and table headers to the first content row.
    let need = section.height
    for (let k = i; sections[k].keepNext && sections[k + 1] && !sections[k + 1].newPage; k++) {
      if (need + sections[k + 1].height > top - bottom) break
      need += sections[k + 1].height
    }
    if (y < top && (section.newPage || y - need < bottom)) {
      page = pdf.addPage(PageSizes.A4)
      y = top
      if (section.repeat) {
        await section.repeat.draw(page, y)
        y -= section.repeat.height
      }
    }
    if (section.heading) entries.push({ heading: section.heading, page, number: pdf.getPageCount(), y })
    await section.draw(page, y)
    y -= section.height
  }
  if (pdf.getPageCount() > 1 && entries.length > 1) {
    const perPage = 24, count = Math.ceil(entries.length / perPage)
    for (let n = 0; n < count; n++) {
      const contents = pdf.insertPage(n, PageSizes.A4)
      await type.put(contents, n ? '目录（续）' : '目录', left, top - 30, 21)
      let baseline = top - 70
      for (const target of entries.slice(n * perPage, (n + 1) * perPage)) {
        const number = String(target.number + count)
        await type.put(contents, type.shorten(target.heading, 11, width - 48), left, baseline, 11)
        await type.put(contents, number, right - type.measure(number, 11), baseline, 11, accent)
        rule(contents, baseline - 9)
        contents.node.addAnnot(pdf.context.register(pdf.context.obj({
          Type: 'Annot', Subtype: 'Link', Rect: [left, baseline - 8, right, baseline + 16],
          Border: [0, 0, 0], Dest: [target.page.ref, 'XYZ', 0, target.y + 12, null],
        })))
        baseline -= 27
      }
    }
  }
  const pages = pdf.getPages()
  for (const [i, sheet] of pages.entries()) {
    const number = (i + 1) + ' / ' + pages.length
    await type.put(sheet, type.shorten(title, 9, width - 130), left, height - 37, 9, secondary)
    await type.put(sheet, label, right - type.measure(label, 9), height - 37, 9, accent)
    rule(sheet, height - 47)
    rule(sheet, 46)
    await type.put(sheet, number, right - type.measure(number, 9), 28, 9, secondary)
  }
}
