import { chartTable } from '@/components/ai-content/chartData'
import { plainRows, type Paragraph, type PrintBlock } from '@/pages/admin/digital-employee/employeePdfBlocks'
import { diagram } from '@/pages/admin/digital-employee/employeePdfFigures'
import { splitColumns } from '@/pages/admin/digital-employee/employeePdfTable'
import { chartImage, raster, type Picture } from './images'
import { officePackage, rel, xml } from './package'

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/'
const styles = '<w:styles xmlns:w="' + ns + '">' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>' +
  '<w:pPr><w:spacing w:after="120" w:line="320" w:lineRule="auto"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei" w:hAnsi="Calibri"/>' +
  '<w:color w:val="17293C"/><w:sz w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:style>' +
  [40, 31, 26, 24, 22, 22].map((size, i) =>
    '<w:style w:type="paragraph" w:styleId="Heading' + (i + 1) + '"><w:name w:val="heading ' + (i + 1) + '"/>' +
    '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/>' +
    '<w:spacing w:before="200" w:after="120"/><w:outlineLvl w:val="' + i + '"/></w:pPr>' +
    '<w:rPr><w:b/><w:color w:val="' + (i ? '125563' : '17293C') + '"/><w:sz w:val="' + size + '"/></w:rPr></w:style>').join('') +
  '</w:styles>'

function run(text: string, props = '') {
  const content = xml(text).replace(/\r\n?/g, '\n').split(/([\t\n])/).map(s => s === '\n' ? '<w:br/>' :
    s === '\t' ? '<w:tab/>' : '<w:t xml:space="preserve">' + s + '</w:t>').join('')
  return '<w:r>' + (props ? '<w:rPr>' + props + '</w:rPr>' : '') + content + '</w:r>'
}

// A distinct numbering instance per list preserves restarts across headings and messages.
function numbering() {
  const lists = new Map<NonNullable<Paragraph['list']>, number>()
  const definitions: string[] = []
  const instances: string[] = []
  return {
    id(list: NonNullable<Paragraph['list']>, depth: number) {
      if (!lists.has(list)) {
        const id = lists.size + 1
        lists.set(list, id)
        const indent = Math.min(depth, 8) * 420
        const start = Number.isInteger(list.start) && list.start >= 0 && list.start <= 2147483647 ? list.start : 1
        definitions.push('<w:abstractNum w:abstractNumId="' + id + '"><w:multiLevelType w:val="singleLevel"/>' +
          '<w:lvl w:ilvl="0"><w:start w:val="' + start + '"/><w:numFmt w:val="' + (list.ordered ? 'decimal' : 'bullet') + '"/>' +
          '<w:lvlText w:val="' + (list.ordered ? '%1.' : '•') + '"/><w:lvlJc w:val="left"/>' +
          '<w:pPr><w:ind w:left="' + indent + '" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>')
        instances.push('<w:num w:numId="' + id + '"><w:abstractNumId w:val="' + id + '"/></w:num>')
      }
      return lists.get(list)
    },
    content() {
      return lists.size ? '<w:numbering xmlns:w="' + ns + '">' + definitions.join('') + instances.join('') + '</w:numbering>' : ''
    },
  }
}

function paragraph(block: Paragraph, lists: ReturnType<typeof numbering>) {
  const { kind, list, text } = block
  let props = '', font = ''
  if (kind === 'heading' || kind === 'title') props = '<w:pStyle w:val="Heading' + (block.level ?? 1) + '"/>'
  if (kind === 'speaker') {
    props = '<w:keepNext/><w:spacing w:before="180"/>'
    font = '<w:b/><w:color w:val="125563"/>'
  }
  if (kind === 'quote' || kind === 'code') {
    props = '<w:shd w:fill="F1F6F7"/><w:ind w:left="160"/>'
    font = (kind === 'code' ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : '') + '<w:color w:val="405A68"/><w:sz w:val="20"/>'
  }
  if (list) props = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="' + lists.id(list, block.depth ?? 1) + '"/></w:numPr>'
  return '<w:p><w:pPr>' + props + '</w:pPr>' + run(list ? text.replace(/^(?:\d+\.|•) /, '') : text, font) + '</w:p>'
}

function table(rows: string[][]) {
  const count = rows.reduce((n, row) => Math.max(row.length, n), 0)
  const width = Math.floor(9600 / count)
  const grid = '<w:gridCol w:w="' + width + '"/>'.repeat(count)
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(side =>
    '<w:' + side + ' w:val="single" w:sz="4" w:color="CFDFE3"/>').join('')
  return '<w:tbl><w:tblPr><w:tblW w:w="9600" w:type="dxa"/><w:tblBorders>' + borders +
    '</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>' + grid + '</w:tblGrid>' +
    rows.map((row, i) => '<w:tr>' + (i ? '' : '<w:trPr><w:tblHeader/></w:trPr>') +
      Array.from({ length: count }, (_, j) =>
        '<w:tc><w:tcPr><w:tcW w:w="' + width + '" w:type="dxa"/>' +
        (!i ? '<w:shd w:fill="125563"/>' : i % 2 ? '' : '<w:shd w:fill="F1F6F7"/>') +
        '</w:tcPr><w:p><w:pPr><w:spacing w:before="55" w:after="55" w:line="260" w:lineRule="auto"/></w:pPr>' +
        run(row[j] ?? '', (i ? '' : '<w:b/><w:color w:val="FFFFFF"/>') + '<w:sz w:val="' + (count > 5 ? 18 : 20) + '"/>') +
        '</w:p></w:tc>').join('') + '</w:tr>').join('') + '</w:tbl><w:p/>'
}

function drawingRun(id: number, ref: string, name: string, picture: Picture, math: boolean) {
  const scale = Math.min(6096000 / picture.width, 7750000 / picture.height, math ? 5000 : 12000)
  const extent = ' cx="' + Math.round(picture.width * scale) + '" cy="' + Math.round(picture.height * scale) + '"/>'
  return '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline><wp:extent' + extent +
    '<wp:docPr id="' + id + '" name="Figure ' + id + '" descr="' + xml(name) + '"/>' +
    '<a:graphic><a:graphicData uri="' + drawing + 'picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="' + id +
    '" name="image' + id + '.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="' + ref +
    '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext' + extent +
    '</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>' +
    '</wp:inline></w:drawing></w:r></w:p>'
}

async function pictureFor(block: PrintBlock) {
  if (block.kind === 'chart') return chartImage(block.spec, block.source)
  if (block.kind === 'mermaid') {
    const src = await diagram(block.text)
    if (src) return raster(src)
  }
  if (block.kind === 'math' && block.text.length <= 4096) {
    const { equation } = await import('@/pages/admin/digital-employee/employeePdfMath')
    return raster(await equation(block.text, true))
  }
}

export async function word(blocks: Iterable<PrintBlock>) {
  const pkg = officePackage('word')
  const lists = numbering()
  const body: string[] = []
  let id = 0
  pkg.add('styles.xml', 'styles', styles)
  for (const block of blocks) {
    if (block.kind === 'table') {
      for (const group of splitColumns(block.rows)) body.push(table(plainRows(group)))
    } else if (block.kind === 'chart' || block.kind === 'mermaid' || block.kind === 'math') {
      const chart = block.kind === 'chart'
      const label = chart ? block.spec.title : block.kind === 'math' ? '公式' : '流程图'
      const picture = await pictureFor(block).catch(() => undefined)
      if (picture) {
        const ref = pkg.add('media/image' + (++id) + '.png', 'image', new Uint8Array(await picture.blob.arrayBuffer()))
        body.push(drawingRun(id, ref, label, picture, block.kind === 'math'))
      } else {
        body.push(paragraph({ kind: 'code', text: chart ? label + ' · ' + block.source + '，图形不可用，见下表'
          : label + '未能绘制，保留原文\n' + block.text }, lists))
      }
      if (chart) body.push(table(chartTable(block.spec)))
    } else body.push(paragraph(block, lists))
  }
  const numbers = lists.content()
  if (numbers) pkg.add('numbering.xml', 'numbering', numbers)
  return pkg.finish('<w:document xmlns:w="' + ns + '" xmlns:r="' + rel + '" xmlns:wp="' + drawing +
    'wordprocessingDrawing" xmlns:a="' + drawing + 'main" xmlns:pic="' + drawing + 'picture"><w:body>' +
    body.join('') + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:bottom="1134" w:left="1153" w:right="1153" w:header="540" w:footer="540" w:gutter="0"/></w:sectPr></w:body></w:document>')
}
