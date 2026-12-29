import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { it, expect } from 'vitest'
import { DocumentText, formatJson } from './DocumentText'
import { ReplyArtifact } from '../assistant-artifacts'

const render = (name: string, text: string) => renderToStaticMarkup(createElement(DocumentText, { name, text }))

it('reads quoted fields, tabs and newlines without treating cells as HTML', () => {
  const html = render('sheet.csv', '名称,说明\r\n"<img>,一","多行\r\n""引号"""')
  expect(html).toContain('<table')
  expect(html).toContain('&lt;img&gt;,一')
  expect(html).toContain('&quot;引号&quot;')
  expect(render('表.tsv','a\tb\n1\t2')).toContain('<table')
  expect(render('invalid.csv','a,b\n"unterminated')).toContain('<pre')
  expect(render('long.csv','标题\n'+'行\n'.repeat(600))).toContain('下载可查看全部数据')
})

it('preserves large integers and escaped strings, falls back to raw malformed JSON', () => {
  const source = '{"id":9999999999999999999,"text":"  [a,b]  ","more":[]}'
  expect(formatJson(source)).toBe('{\n  "id": 9999999999999999999,\n  "text": "  [a,b]  ",\n  "more": []\n}')
  expect(formatJson('{"x":')).toBe('{"x":')
  expect(render('notes.md','## 交付说明')).toContain('<h2')
  expect(render('empty.txt','')).toContain('文件为空')
})

it('ignores unknown versions, user text and malformed blocks without producing a file link', () => {
  const items = [{id:'123',name:'工作.txt',version:1,series:'a',size:12}]
  const card = (version: number, role: 'user' | 'assistant', id: string) => renderToStaticMarkup(createElement(ReplyArtifact, {
    message:{ role, text:'工作.txt', content:{ version, blocks:[{type:'file',id}] } },items,show:()=>{},
  }))
  expect(card(2,'assistant','123')).toBe('')
  expect(card(1,'user','123')).toBe('')
  expect(card(1,'assistant','unknown')).toContain('不可用')
  expect(card(1,'assistant','123')).toContain('artifact=123')
})
