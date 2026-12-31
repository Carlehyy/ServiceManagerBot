import { createElement as el } from 'react'
import { renderToStaticMarkup as render } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { FolderOutputs } from './FolderOutputs'
import { FolderPanel, FolderRow } from './FolderPanel'
import { folderCommand, folderRequest, folderUrl, forTurn, type FolderEntry } from './folder'

const csv: FolderEntry = { path: '工单/部门 & 金额.csv', version: 'A+1', size: 12, directory: false, modified: 100 }
const directory = { ...csv, path: '工单', directory: true }
const empty = () => {}
const props = {
  session: { username: 'demo', readOnly: false }, busy: false,
  navigate: empty, select: empty, preview: empty, edit: empty, history: empty,
  location: { tab: 'folder' as const, path: '工单' },
}
const readOnly = { ...props, session: { ...props.session, readOnly: true } }

describe('工作文件中的个人目录', () => {
  it('仅发送相对路径和版本，只有文档可附本轮明确选择的页码', () => {
    const pages = [{ page: 2, text: '这是第二页' }]
    expect(forTurn({ entry: csv, pages })).toEqual({ folder: { path: csv.path, version: 'A+1' } })
    for (const path of ['工单/回复.pdf', '工单/明细.xlsx', '工单/纪要.docx']) {
      const entry = { ...csv, path }
      expect(forTurn({ entry })).toEqual({ folder: { path, version: 'A+1' } })
      expect(forTurn({ entry, pages })).toEqual({ folder: { path, version: 'A+1' }, folderPages: pages })
    }
    expect(forTurn({ entry: { ...directory, path: '' } })).toEqual({ folder: { path: '', version: 'A+1' } })
  })

  it('重命名保留上级目录，恢复和删除绑定当前版本，另存不重复提交加密原件', () => {
    expect(folderCommand({ op: 'rename', item: csv }, 'r', '汇总.csv', '')).toEqual({
      op: 'move', requestId: 'r', path: csv.path, version: 'A+1', destination: '工单/汇总.csv',
    })
    expect(folderCommand({ op: 'revert', item: csv, previous: { ...csv, version: 'old' } }, 'r', '', ''))
      .toEqual({ op: 'revert', requestId: 'r', version: 'A+1', previous: 'old', path: csv.path })
    const remove = folderCommand({ op: 'trash', item: directory }, 'r', '', '')
    expect(remove).toEqual({ op: 'trash', path: '工单', version: 'A+1', requestId: 'r' })
    expect(() => folderRequest(readOnly.session, remove)).toThrow('临时只读')
    expect(folderCommand({ op: 'saveAs', path: '工单', source: { source: 'artifact', id: 'v2', name: '旧成果.csv' } },
      'r', csv.path, '原件内容')).toEqual({ op: 'saveAs', requestId: 'r', source: 'artifact', id: 'v2', path: csv.path })
  })

  it('回收站仅可还原，临时只读中没有还原或修改操作', () => {
    const bin = { ...props, item: csv, location: { tab: 'bin' as const, path: '' } }
    const html = render(el(FolderRow, bin))
    expect(html).toContain('还原')
    expect(html).not.toMatch(/永久|清空|下载|更多操作/)
    expect(render(el(FolderRow, { ...bin, session: readOnly.session }))).not.toContain('还原')
    expect(render(el(FolderRow, { ...readOnly, item: directory }))).not.toContain('更多操作')
    expect(render(el(FolderRow, { ...readOnly, item: csv }))).toContain('选用')
  })

  it('从旧卡片定位时，同名的另一版本不能被当作原成果', () => {
    const location = { ...props.location, locate: csv.path, version: csv.version }
    const row = (item: FolderEntry) => render(el(FolderRow, { ...props, location, item }))
    expect(row(csv)).toContain('aria-current="true"')
    expect(row({ ...csv, version: 'other' })).not.toContain('aria-current')
  })

  it('目录和原附件分区互不加载，目录首屏等待实际授权结果', () => {
    const pane = (tab: 'folder' | 'files') => render(el(FolderPanel, {
      ...props, active: true, location: { tab, path: '' }, children: '加密附件原文',
    }))
    expect(pane('files')).toContain('加密附件原文')
    const listing = pane('folder')
    expect(listing).toContain('读取目录')
    expect(listing).not.toMatch(/加密附件原文|返回上级/)
    expect(listing).toMatch(/disabled=""[^>]*>选此目录/)
  })

  it('交付卡的下载地址固定到原版本，未启用和已停用时没有下载入口', () => {
    const itemUrl = folderUrl(csv)
    const params = new URL(itemUrl, 'https://example.invalid').searchParams
    expect(params.get('path')).toBe(csv.path)
    expect(params.get('version')).toBe(csv.version)
    const html = render(el(FolderOutputs, { items: [csv], tools: { preview: empty, locate: empty } }))
    expect(html).toContain(itemUrl.replaceAll('&', '&amp;') + '&amp;download=1')
    expect(html).toContain('定位到目录')
    expect(html).not.toContain('继续修订')
    expect(render(el(FolderOutputs, { items: [csv] }))).not.toMatch(/href=|下载|预览/)
  })
})
