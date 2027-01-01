import { strToU8, zipSync } from 'fflate'

export const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const mime = 'application/vnd.openxmlformats-officedocument.'

export function xml(value: string) {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff\ud800-\udfff]/gu, '\ufffd')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

// Package parts and relationships are generated locally. Never use a heading,
// URL, filename or other document text as a path or a relationship target.
export function officePackage(kind: 'word' | 'xl') {
  const files: Record<string, Uint8Array> = {}
  const types: string[] = []
  const links: string[] = []
  const main = kind === 'word' ? 'document.xml' : 'workbook.xml'
  const content = kind === 'word' ? 'wordprocessingml.document' : 'spreadsheetml.sheet'
  function write(name: string, body: string) {
    files[name] = strToU8(declaration + body)
  }
  const relationships = (items: string) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + items + '</Relationships>'
  const relationship = (id: string, type: string, path: string) =>
    '<Relationship Id="' + id + '" Type="' + rel + '/' + type + '" Target="' + path + '"/>'
  function part(path: string, type: string, body: string) {
    write(kind + '/' + path, body)
    types.push('<Override PartName="/' + kind + '/' + path + '" ContentType="' + mime + type + '+xml"/>')
  }
  return {
    add(path: string, role: string, body: string | Uint8Array) {
      const id = 'rId' + (links.length + 1)
      links.push(relationship(id, role, path))
      if (typeof body === 'string') part(path, (kind === 'word' ? 'wordprocessingml.' : 'spreadsheetml.') + role, body)
      else files[kind + '/' + path] = body
      return id
    },
    finish(body: string) {
      part(main, content + '.main', body)
      write('_rels/.rels', relationships(relationship('rId1', 'officeDocument', kind + '/' + main)))
      write(kind + '/_rels/' + main + '.rels', relationships(links.join('')))
      write('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
        types.join('') + '</Types>')
      return new Blob([new Uint8Array(zipSync(files, { level: 4 }))], { type: mime + content })
    },
  }
}
