import type { Element, RootContent } from 'hast'

export const safeUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^(https?:\/\/|mailto:)/i.test(value)

const elements = (node: Element) => node.children.filter((n): n is Element => n.type === 'element')

export function cellText(node: RootContent, markdown = false): string {
  if (node.type === 'text') return node.value
  if (node.type !== 'element') return ''
  if (node.tagName === 'br') return '\n'
  if (node.tagName === 'input') return node.properties.checked ? '☑' : '☐'
  const image = node.tagName === 'img'
  const text = image ? String(node.properties.alt || '图片') : node.children.map(n => cellText(n, markdown)).join('')
  const url = image ? node.properties.src : node.properties.href
  if (!safeUrl(url) || text === url) return text
  return markdown ? '[' + text + '](' + url + ')' : text + ' (' + url + ')'
}

export function tableRows(node: Element, markdown = false) {
  return elements(node).flatMap(group => group.tagName === 'tr' ? [group] : elements(group))
    .filter(row => row.tagName === 'tr')
    .map(row => elements(row).map(cell => cellText(cell, markdown).trim()))
}

function spreadsheetValue(cell: string) {
  const value = cell.replace(/[\t\r\n]+/g, ' ')
  // Keep signed numbers numeric. Other formula-like cells must stay literal on paste/import.
  return /^[\s\p{Cf}]*[=+\-@＝＋－＠]/u.test(value) && !/^[+-]?\d+(\.\d+)?%?$/.test(value) ? "'" + value : value
}

export function serializeTable(rows: string[][], format: 'tsv' | 'csv' | 'markdown') {
  if (!rows.length) return ''
  if (format === 'markdown') {
    const lines = rows.map(row => '| ' + row.map(value => value.replaceAll('\\', '\\\\')
      .replaceAll('|', '\\|').replace(/\r?\n/g, '<br>')).join(' | ') + ' |')
    lines.splice(1, 0, '| ' + rows[0]!.map(() => '---').join(' | ') + ' |')
    return lines.join('\n')
  }
  if (format === 'tsv') return rows.map(row => row.map(spreadsheetValue).join('\t')).join('\r\n')
  return '\ufeff' + rows.map(row => row.map(cell =>
    '"' + spreadsheetValue(cell).replaceAll('"', '""') + '"').join(',')).join('\r\n')
}
