import { describe, expect, it } from 'vitest'
import { folderTree, uploadRows, visibleDocs } from './detailFlow'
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
