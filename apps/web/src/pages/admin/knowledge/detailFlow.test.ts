import { describe, expect, it } from 'vitest'
import { locateFigure, mergedText, parseHint, readableImages, browseFolder, expandedFolderPaths, folderTree, uploadRows, visibleDocs } from './detailFlow'
import type { KnowledgeDocument } from './memberApi'

const docs: KnowledgeDocument[] = [
  { id: 'a', name: '交接10.md', folder: '运营/交接', status: 'completed', size: 4 },
  { id: 'b', name: '交接2.md', folder: '运营', status: 'failed', size: 5 },
  { id: 'c', name: '交接3.md', folder: '运营部', status: 'completed', size: 2 },
  { id: 'd', name: '参考', web: true, status: 'processing' },
]
describe('知识库文档工作区', () => {
  it('按完整路径分组，根目录包含全部文件，父目录包含子级但不包含同名前缀', () => {
    const tree = folderTree(docs)
    expect(tree.get('')).toEqual({ name: '全部文档', count: 4, children: ['运营', '运营部'] })
    expect(tree.get('运营')).toEqual({ name: '运营', count: 2, children: ['运营/交接'] })
    expect(visibleDocs(docs, '运营', '交接', '', 'MD', '', 'name').map((d) => d.id)).toEqual(['b', 'a'])
    expect(visibleDocs(docs, '运营', '', '', '', 'failed', 'size')).toEqual([docs[1]])
    expect(visibleDocs(docs, '', '', '网页', '', '', 'new')).toEqual([docs[3]])
  })
  it('从列表进入同名的嵌套目录，展开当前目录与祖先，不展开同名兄弟分支', () => {
    expect(expandedFolderPaths('')).toEqual([''])
    expect(expandedFolderPaths('交接')).toEqual(['', '交接'])
    expect(expandedFolderPaths('资料/运营/交接')).toEqual(['', '资料', '资料/运营', '资料/运营/交接'])
    expect(expandedFolderPaths('资料/运营部/交接')).toEqual(['', '资料', '资料/运营部', '资料/运营部/交接'])
  })
  it('目录导入保留嵌套目录，跳过非法路径与不支持的文件，只占用有效文件的容量', () => {
    const files = ['指南/例子.csv', '指南/../表.md', '指南/交接/规范.txt', '指南/额外.md'].map((path) => {
      const file = new File(['x'], path.split('/').pop()!)
      Object.defineProperty(file, 'webkitRelativePath', { value: path })
      return file
    })
    const rows = uploadRows(files, '运营', 49)
    expect(rows.map((r) => !!r.problem)).toEqual([true, true, false, true])
    expect(rows[2]?.folder).toBe('运营/指南/交接')
    expect(rows[3]?.problem).toContain('50')
  })
})

it('普通浏览只展示当前层，筛选搜索包含子目录，路径失效后回根目录', () => {
  const browse = (path: string, query = '', status = '') => browseFolder(docs, path, query, '', '', status, 'name')
  expect(browse('运营').visible).toEqual([docs[1]])
  expect(browse('运营').children).toEqual(['运营/交接'])
  expect(browse('运营', '交接').visible).toEqual([docs[1], docs[0]])
  expect(browse('运营', '', 'completed').visible).toEqual([docs[0]])
  expect(browse('运营', '不存在').children).toEqual([])
  expect(browse('已删除').visible).toEqual([docs[3]])
})

it('多标签取并集，筛选包含当前路径的后代但排除同名前缀，未打标签单独可查', () => {
  const tagged = docs.map((d, i) => ({ ...d, tags: i < 3 ? [{ id: String(i), name: '标签' }] : [] }))
  const filter = (path: string, tags: string[]) => browseFolder(tagged, path, '', '', '', '', 'name', tags)
  expect(filter('运营', ['0', '1', '2']).visible.map(d => d.id)).toEqual(['b', 'a'])
  expect(filter('', ['untagged']).visible.map(d => d.id)).toEqual(['d'])
  expect(filter('运营', ['untagged']).children).toEqual([])
})

it('阅读提取文档时隐藏内部图片地址，普通标记保持不变', () => {
  expect(readableImages('文档\n![](resource://abc_123)\n![图例](resource://a-B)'))
    .toBe('文档\n[图片]\n[图片 · 图例]')
  expect(readableImages('![图](other)')).toBe('![图](other)')
})

it('合并相邻分块的重叠行，不把 OCR 文本错插到下一张图，也不删除其他位置的重复图片', () => {
  const picture = '![](figure:' + 'b'.repeat(64) + ')'
  const content = mergedText([
    { kind: 'text', text: '首段\n第9组\n' + picture },
    { kind: 'ocr', text: 'Batch 22' },
    { kind: 'text', text: '第9组\n' + picture + '\n第10组\n' + picture },
  ])
  expect(readableImages(content)).toBe('首段\n第9组\n[图片]\n第10组\n[图片]')
})

it('按正文可用性筛选，Wiki 处理状态只匹配已确认的任务', () => {
  const rows: KnowledgeDocument[] = [
    { ...docs[0]!, folder: '', status: 'finalizing', searchable: true, wikiProgress: 'running' },
    { ...docs[1]!, folder: '', status: 'completed', searchable: true },
    { ...docs[2]!, folder: '', status: 'finalizing', searchable: false },
  ]
  const filter = (status: string) => visibleDocs(rows, '', '', '', '', status, 'new').map(d => d.id)
  expect(filter('available')).toEqual(['a', 'b'])
  expect(filter('wiki')).toEqual(['a'])
  expect(parseHint(rows[0]!)).toContain('无需等待 Wiki')
  expect(parseHint(rows[2]!)).not.toContain('可检索')
})

it('从根目录查找失败和取消的任务，后台处理中的文档不要求重建', () => {
  const list = [...docs, { ...docs[0]!, id: 'e', status: 'cancelled' as const }]
  expect(browseFolder(list, '', '', '', '', 'interrupted', 'name').visible.map(d => d.id)).toEqual(['b', 'e'])
  expect(parseHint({ ...docs[1]!, issue: 'limit' })).toContain('额度')
  expect(parseHint({ ...docs[0]!, status: 'finalizing', searchable: true })).toContain('已可检索')
})

it('无内容的 PDF 提示提供可识别文字，网页提示检查访问权限', () => {
  const failed = { ...docs[1]!, name: '空白.pdf', issue: 'empty' as const }
  expect(parseHint(failed)).toContain('可选中文字')
  expect(parseHint({ ...failed, web: true })).toContain('公开')
})

it('列表跨目录汇总失败，区分摘要未生成与正文未完成，重试中不重复警告', () => {
  const items: KnowledgeDocument[] = [
    ...docs, { id: 'e', name: '合同', status: 'completed', folder: '财务', issue: 'summary' },
    { id: 'f', name: '重试', status: 'completed', issue: 'summary', summaryBusy: true },
  ]
  expect(visibleDocs(items, '', '', '', '', 'attention', 'name').map(d => d.id).sort()).toEqual(['b', 'e'])
  expect(visibleDocs(items, '', '', '', '', 'interrupted', 'name').map(d => d.id)).toEqual(['b'])
})

it('画廊定位只读到匹配分段，未命中时有上限，取消后不继续翻页', async () => {
  const anchor = 'a'.repeat(64)
  const pages: number[] = []
  const signal = new AbortController()
  const read = async (page: number) => {
    pages.push(page)
    return { content: page === 3 ? '![](figure:' + anchor + ')' : '正文', more: true }
  }
  expect((await locateFigure(read, anchor, signal.signal)).part).toBe(3)
  expect(pages).toEqual([1, 2, 3])
  pages.length = 0
  expect((await locateFigure(read, 'b'.repeat(64), signal.signal)).part).toBe(1)
  expect(pages.length).toBe(6)
  pages.length = 0
  await expect(locateFigure(async i => { signal.abort(); return read(i) }, anchor, signal.signal)).rejects.toThrow()
  expect(pages).toEqual([1])
})
